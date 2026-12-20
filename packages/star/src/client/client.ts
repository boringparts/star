import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import {
  agentSessionSummaryStatusSchema,
  closeReceiptSchema,
  createSessionResponseSchema,
  daemonErrorBodySchema,
  doctorResponseSchema,
  effortSchema,
  gcResponseSchema,
  harnessSchema,
  interruptResponseSchema,
  invokeResponseSchema,
  isTerminalTurnStatus,
  ledgerPageResponseSchema,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  MAX_PAGE_LIMIT,
  milestoneControlEventSchema,
  milestoneEventSchema,
  milestonesListResponseSchema,
  modelSchema,
  modelsResponseSchema,
  quotaResponseSchema,
  requestIdSchema,
  sendTurnResponseSchema,
  sessionListResponseSchema,
  sessionStatusResponseSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnStatusResponseSchema,
  turnsPageResponseSchema,
  urlSafeIdSchema,
  validationErrorBodySchema,
  waitResponseSchema,
  workspaceModeSchema,
} from "@star/protocol";
import {
  deliverExportBundleToDirectory,
  deliverSingleAttachmentToFile,
  ExportDeliveryError,
  validateAttachmentOutputPath,
  validateExportDirectoryDestination,
} from "@star/protocol/export-delivery";
import type { z } from "zod";

import {
  connectExistingDaemonClient,
  createConnectedDaemonClient,
  DaemonRpcError,
  ensureDaemonClient,
  fetchConnectedDaemonStatus,
  isDaemonShuttingDownAfterTransportError,
  probeDaemonStatus,
  restartDaemonRpc,
  stopRunningDaemon,
} from "../rpc/ensure-daemon.ts";
import { parseSseStream } from "../rpc/sse.ts";
import {
  buildCallerArchiveIntent,
  buildManagedCallerHeaders,
  inspectManagedCallerEnv,
  type ManagedCallerEnvInfo,
} from "../shared/env.ts";
import {
  buildDoctorConfigReport,
  fingerprintToken,
  inspectCallerArchiveEnv,
  readNodeConfig,
  readNodeIdentityAnchor,
  readPersistedDiagnosticsSnapshot,
} from "../shared/node-config.ts";
import {
  canonicalizePath,
  resolveExistingDirectory,
  resolveStarPaths,
} from "../shared/paths.ts";
import { inspectWorktreesDirOwnership } from "../shared/worktree-owner.ts";
import { executeConfigureNode } from "./configure-node.ts";
import { isStarClientError, StarClientError } from "./errors.ts";
import type {
  AgentSession,
  AttachmentDeliveryResult,
  CloseSessionInput,
  CloseSessionResponse,
  CreateSessionInput,
  CreateSessionResult,
  DaemonStatusResult,
  DaemonStopResult,
  DispatchAndWaitCallOptions,
  DoctorHarnessesSummary,
  DoctorInput,
  DoctorResponse,
  DoctorSnapshotStatus,
  DoctorStorageSummary,
  ExportSessionInput,
  ExportSessionResult,
  GcInput,
  GcResponse,
  GetAttachmentInput,
  GetQuotaInput,
  GetSessionStatusInput,
  GetStatusInput,
  GetToolCallInput,
  GetTranscriptEntryInput,
  GetTurnStatusInput,
  HubOutboxSyncStatus,
  InterruptInput,
  InterruptResponse,
  InvokeAndWaitInput,
  InvokeAndWaitResult,
  InvokeInput,
  InvokeResult,
  LedgerPageResponse,
  ListLedgerInput,
  ListModelsInput,
  ModelsResponse,
  QuotaResponse,
  ListSessionsInput,
  ListSessionsResponse,
  ListToolCallsInput,
  ListTranscriptInput,
  ListTurnsInput,
  MilestoneStreamFrame,
  NodeSetupInput,
  NodeSetupResult,
  RequestCallOptions,
  SendTurnAndWaitInput,
  SendTurnAndWaitResult,
  SendTurnInput,
  SendTurnResult,
  SessionArchiveSyncStatus,
  SessionStatusResponse,
  StarClient,
  StarClientOptions,
  StatusResult,
  SubscribeMilestonesInput,
  ToolCallDetailResponse,
  ToolsPageResponse,
  TranscriptEntryDetailResponse,
  TranscriptPageResponse,
  Turn,
  TurnsPageResponse,
  TurnStatusResponse,
  WaitForTurnsInput,
  WaitResponse,
} from "./types.ts";

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function combineSignals(
  ...signals: readonly (AbortSignal | undefined)[]
): AbortSignal | undefined {
  const active = signals.filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  if (active.length === 0) {
    return undefined;
  }
  if (active.length === 1) {
    return active[0];
  }
  return AbortSignal.any(active);
}

type RpcTransportSignals = {
  readonly connectSignal?: AbortSignal | undefined;
  readonly requestSignal?: AbortSignal | undefined;
};

type InternalRpcCallOptions = RequestCallOptions & RpcTransportSignals;

function resolveRpcSignals(
  signals: AbortSignal | RpcTransportSignals | undefined,
): RpcTransportSignals {
  if (signals === undefined || signals instanceof AbortSignal) {
    return { connectSignal: signals, requestSignal: signals };
  }
  return signals;
}

function createAbortedError(cause?: unknown): StarClientError {
  return new StarClientError({
    category: "aborted",
    code: "OPERATION_ABORTED",
    message: "The client operation was aborted by the caller.",
    retryable: false,
    ...(cause !== undefined ? { cause } : {}),
  });
}

function mapDeliveryError(
  error: unknown,
  signal?: AbortSignal,
): StarClientError {
  if (isStarClientError(error)) {
    return error;
  }
  if (error instanceof ExportDeliveryError) {
    return new StarClientError({
      category: error.category,
      code: error.code,
      message: error.message,
      cause: error.cause ?? error,
      retryable: error.category === "transport_failed",
    });
  }
  if (isAbortError(error, signal)) {
    return createAbortedError(signal?.reason ?? error);
  }
  return new StarClientError({
    category: "invalid_argument",
    code: "WRITE_FAILED",
    message: error instanceof Error ? error.message : String(error),
    cause: error,
    retryable: false,
  });
}

function assertNotManagedCaller(
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (inspectManagedCallerEnv(env).isManaged) {
    throw new StarClientError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed sub-agents (STAR_MANAGED=1) are forbidden from changing node configuration or controlling the daemon.",
      retryable: false,
    });
  }
}

function assertManagedCallerRoutable(
  env: Readonly<Record<string, string | undefined>>,
): ManagedCallerEnvInfo {
  const info = inspectManagedCallerEnv(env);
  if (info.isManaged && !info.hasDaemonCredentials) {
    throw new StarClientError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed sub-agents (STAR_MANAGED=1) without verifiable session credentials are forbidden from invoking the star client.",
      retryable: false,
    });
  }
  return info;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortedError(signal.reason);
  }
}

function validateUrlSafeIdentifier(id: string, label: string): void {
  const parsed = urlSafeIdSchema.safeParse(id);
  if (!parsed.success) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `${label} '${id}' is invalid: ${parsed.error.issues[0]?.message ?? "invalid identifier."}`,
      retryable: false,
    });
  }
}

function validateOptionalRequestId(
  requestId: string | undefined,
): string | undefined {
  if (requestId === undefined) {
    return undefined;
  }
  const parsed = requestIdSchema.safeParse(requestId);
  if (!parsed.success) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid requestId: ${parsed.error.issues[0]?.message ?? "must be a non-empty string up to 256 characters."}`,
      retryable: false,
    });
  }
  return parsed.data;
}

function validatePageQueryInput(input?: {
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}): {
  readonly limit?: string;
  readonly cursor?: string;
} {
  if (
    input?.limit !== undefined &&
    (typeof input.limit !== "number" ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > MAX_PAGE_LIMIT)
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Option 'limit' must be an integer between 1 and ${String(MAX_PAGE_LIMIT)}.`,
      retryable: false,
    });
  }
  if (
    input?.cursor !== undefined &&
    (typeof input.cursor !== "string" || input.cursor.trim().length === 0)
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'cursor' must be a non-empty string.",
      retryable: false,
    });
  }
  return {
    ...(input?.limit !== undefined ? { limit: String(input.limit) } : {}),
    ...(input?.cursor !== undefined ? { cursor: input.cursor } : {}),
  };
}

function validateExclusiveScopeTarget(input: {
  readonly id?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
}):
  | { readonly kind: "session"; readonly id: string }
  | { readonly kind: "turn"; readonly id: string }
  | { readonly kind: "auto"; readonly id: string } {
  const providedCount =
    (input.id !== undefined ? 1 : 0) +
    (input.sessionId !== undefined ? 1 : 0) +
    (input.turnId !== undefined ? 1 : 0);
  if (providedCount === 0) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Specify exactly one of 'id', 'sessionId', or 'turnId'.",
      retryable: false,
    });
  }
  if (providedCount > 1) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "CONFLICTING_OPTIONS",
      message: "Specify only one of 'id', 'sessionId', or 'turnId'.",
      retryable: false,
    });
  }
  if (input.sessionId !== undefined) {
    validateUrlSafeIdentifier(input.sessionId, "Session ID");
    return { kind: "session", id: input.sessionId };
  }
  if (input.turnId !== undefined) {
    validateUrlSafeIdentifier(input.turnId, "Turn ID");
    return { kind: "turn", id: input.turnId };
  }
  validateUrlSafeIdentifier(input.id!, "Target ID");
  return { kind: "auto", id: input.id! };
}

async function resolveScopedTargetWithPrefixHint<T>(options: {
  readonly scope:
    | { readonly kind: "session"; readonly id: string }
    | { readonly kind: "turn"; readonly id: string }
    | { readonly kind: "auto"; readonly id: string };
  readonly fetchBySession: (sessionId: string) => Promise<T>;
  readonly fetchByTurn: (turnId: string) => Promise<T>;
}): Promise<T> {
  const { scope, fetchBySession, fetchByTurn } = options;
  if (scope.kind === "session") {
    return await fetchBySession(scope.id);
  }
  if (scope.kind === "turn") {
    return await fetchByTurn(scope.id);
  }

  const targetId = scope.id;
  if (targetId.startsWith("trn_")) {
    try {
      return await fetchByTurn(targetId);
    } catch (error) {
      if (
        !isStarClientError(error) ||
        error.category !== "not_found" ||
        error.code !== "TURN_NOT_FOUND"
      ) {
        throw error;
      }
    }
    try {
      return await fetchBySession(targetId);
    } catch (error) {
      if (
        isStarClientError(error) &&
        error.category === "not_found" &&
        error.code === "SESSION_NOT_FOUND"
      ) {
        throw new StarClientError({
          category: "not_found",
          code: "TURN_NOT_FOUND",
          status: 404,
          message: `Turn '${targetId}' not found.`,
          retryable: false,
        });
      }
      throw error;
    }
  }

  try {
    return await fetchBySession(targetId);
  } catch (error) {
    if (
      !isStarClientError(error) ||
      error.category !== "not_found" ||
      error.code !== "SESSION_NOT_FOUND"
    ) {
      throw error;
    }
  }
  try {
    return await fetchByTurn(targetId);
  } catch (error) {
    if (
      isStarClientError(error) &&
      error.category === "not_found" &&
      error.code === "TURN_NOT_FOUND"
    ) {
      throw new StarClientError({
        category: "not_found",
        code: targetId.startsWith("ses_")
          ? "SESSION_NOT_FOUND"
          : "TARGET_NOT_FOUND",
        status: 404,
        message: targetId.startsWith("ses_")
          ? `Session '${targetId}' not found.`
          : `No session or turn found for '${targetId}'.`,
        retryable: false,
      });
    }
    throw error;
  }
}

function validateNonEmptyPrompt(prompt: string): string {
  if (typeof prompt !== "string" || prompt.length === 0) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'prompt' must be a non-empty string.",
      retryable: false,
    });
  }
  return prompt;
}

function validateArchiveDispatchOptions(
  input: Readonly<Record<string, unknown>>,
): void {
  if (
    input.archiveMode !== undefined ||
    input.archiveHubUrl !== undefined ||
    input.hubUrl !== undefined ||
    input.localOnly !== undefined
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "ARCHIVE_OVERRIDE_FORBIDDEN",
      message:
        "Per-session archive overrides (archiveMode, archiveHubUrl, hubUrl, localOnly) are not supported. Configure node reporting with `star setup`.",
      retryable: false,
    });
  }
}

function validateDispatchTargetInput(input: {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly workspace: string;
}): void {
  if (!harnessSchema.safeParse(input.harness).success) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'harness' must be a non-empty string.",
      retryable: false,
    });
  }
  if (!modelSchema.safeParse(input.model).success) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'model' must be a non-empty string.",
      retryable: false,
    });
  }
  if (
    input.effort !== undefined &&
    !effortSchema.safeParse(input.effort).success
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'effort' must be a non-empty string when provided.",
      retryable: false,
    });
  }
  if (!workspaceModeSchema.safeParse(input.workspace).success) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid workspace mode '${input.workspace}'; expected 'worktree' or 'inherit'.`,
      retryable: false,
    });
  }
}

function resolveCallerCwd(
  baseCwdOption: string | undefined,
  inputCwd: string | undefined,
  missingCwdHint: string,
): string {
  if (inputCwd !== undefined && inputCwd.trim().length === 0) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_CWD",
      message: "Working directory must not be empty.",
      retryable: false,
    });
  }
  if (inputCwd !== undefined && path.isAbsolute(inputCwd)) {
    return path.resolve(inputCwd);
  }
  try {
    const baseCwd = baseCwdOption ?? process.cwd();
    return path.resolve(baseCwd, inputCwd ?? ".");
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "INVALID_CWD",
        message: missingCwdHint,
        cause: error,
        retryable: false,
      });
    }
    throw error;
  }
}

function validateDirectoryCwd(
  baseCwdOption: string | undefined,
  inputCwd: string | undefined,
  missingCwdHint: string,
  canonicalize = true,
): string {
  const candidateCwd = resolveCallerCwd(
    baseCwdOption,
    inputCwd,
    missingCwdHint,
  );
  const existing = resolveExistingDirectory(candidateCwd);
  if (existing === undefined) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_CWD",
      status: 422,
      message: `Working directory does not exist or is not a directory: ${inputCwd ?? candidateCwd}`,
      retryable: false,
    });
  }
  return canonicalize ? canonicalizePath(existing) : existing;
}

function validateOptionalBoolean(
  value: unknown,
  fieldName: string,
): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Option '${fieldName}' must be a boolean.`,
      retryable: false,
    });
  }
  return value;
}

function extractDaemonErrorDetails(
  daemonErr: z.output<typeof daemonErrorBodySchema>,
): Readonly<Record<string, unknown>> | undefined {
  const {
    existingSessionId,
    existingTurnId,
    sessionId,
    turnId,
    toolCallId,
    reason,
    attachment,
    blockingTurns,
    ignoredLegacyUnknownTurnIds,
    ignoredLegacyUnknownTurns,
  } = daemonErr;
  const rawDetails: Record<string, unknown> = {
    ...(existingSessionId !== undefined ? { existingSessionId } : {}),
    ...(existingTurnId !== undefined ? { existingTurnId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(toolCallId !== undefined ? { toolCallId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(attachment !== undefined ? { attachment } : {}),
    ...(blockingTurns !== undefined ? { blockingTurns } : {}),
    ...(ignoredLegacyUnknownTurnIds !== undefined
      ? { ignoredLegacyUnknownTurnIds }
      : {}),
    ...(ignoredLegacyUnknownTurns !== undefined
      ? { ignoredLegacyUnknownTurns }
      : {}),
  };
  return Object.keys(rawDetails).length > 0 ? rawDetails : undefined;
}

async function cancelUnlockedBody(
  body: ReadableStream<Uint8Array> | null,
): Promise<void> {
  if (body !== null && !body.locked) {
    await body.cancel().catch(() => {});
  }
}

async function readHttpError(
  response: Response,
  signal?: AbortSignal,
): Promise<StarClientError> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    await cancelUnlockedBody(response.body);
    if (isAbortError(error, signal)) {
      return createAbortedError(signal?.reason ?? error);
    }
    return new StarClientError({
      category: "transport_failed",
      code: "DAEMON_TRANSPORT_FAILED",
      message: `Failed reading daemon error response: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
      retryable: true,
    });
  }
  let rawJson: unknown;
  try {
    rawJson = rawText.length > 0 ? JSON.parse(rawText) : undefined;
  } catch (error) {
    return new StarClientError({
      category: "invalid_response",
      code: "INVALID_ERROR_RESPONSE",
      status: response.status,
      message: `Daemon returned HTTP ${String(response.status)} with a non-JSON body.`,
      cause: error,
      retryable: false,
    });
  }

  const daemonErr = daemonErrorBodySchema.safeParse(rawJson);
  if (daemonErr.success) {
    const { code, message } = daemonErr.data;
    const details = extractDaemonErrorDetails(daemonErr.data);

    if (response.status === 403 && code === "MANAGED_RECURSION_FORBIDDEN") {
      return new StarClientError({
        category: "managed_forbidden",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (response.status === 404) {
      return new StarClientError({
        category: "not_found",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (
      response.status === 400 ||
      (response.status === 422 &&
        (code === "INVALID_CWD" ||
          code === "NOT_A_GIT_REPOSITORY" ||
          code === "NO_BASE_COMMIT"))
    ) {
      return new StarClientError({
        category: "invalid_argument",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (
      (response.status === 422 || response.status === 409) &&
      (code === "INVALID_HUB_URL" ||
        code === "INVALID_HUB_INGEST_TOKEN" ||
        code === "NODE_CONFIG_CORRUPT" ||
        code === "NODE_CONFIG_MISSING" ||
        code === "UNAPPLIED_NODE_CONFIG" ||
        code === "ARCHIVE_DESTINATION_CONFLICT" ||
        code === "INCOMPLETE_HUB_ENV_PAIR")
    ) {
      return new StarClientError({
        category: "config_conflict",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (
      response.status === 409 &&
      (code === "WORKTREES_DIR_OWNED_BY_OTHER_NODE" ||
        code === "LEGACY_STATE_DIR_UNSUPPORTED" ||
        code === "STATE_DIR_GENERATION_MISMATCH" ||
        code === "NODE_ALREADY_INITIALIZED" ||
        code === "NODE_IDENTITY_CONFLICT")
    ) {
      return new StarClientError({
        category: "node_conflict",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (response.status === 503) {
      return new StarClientError({
        category: "state_conflict",
        code,
        status: response.status,
        message,
        retryable: code === "DAEMON_SHUTTING_DOWN",
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (
      response.status === 409 ||
      response.status === 422 ||
      response.status === 507
    ) {
      return new StarClientError({
        category: "state_conflict",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    if (response.status >= 400 && response.status < 500) {
      return new StarClientError({
        category: "invalid_argument",
        code,
        status: response.status,
        message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    return new StarClientError({
      category: "invalid_response",
      code,
      status: response.status,
      message,
      retryable: false,
      ...(details !== undefined ? { details } : {}),
    });
  }

  const valErr = validationErrorBodySchema.safeParse(rawJson);
  if (valErr.success) {
    const issueSummary = valErr.data.issues
      ?.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`)
      .join("; ");
    const message =
      issueSummary !== undefined && issueSummary.length > 0
        ? `${valErr.data.message} (${issueSummary})`
        : valErr.data.message;
    return new StarClientError({
      category:
        response.status >= 500 ? "invalid_response" : "invalid_argument",
      code: valErr.data.code,
      status: response.status,
      message,
      retryable: false,
      ...(valErr.data.issues !== undefined
        ? { details: { issues: valErr.data.issues } }
        : {}),
    });
  }

  return new StarClientError({
    category: "invalid_response",
    code: "UNEXPECTED_ERROR_PAYLOAD",
    status: response.status,
    message: `Daemon returned HTTP ${String(response.status)} with an unexpected payload.`,
    retryable: false,
  });
}

async function parseJsonContractResponse<T>(
  response: Response,
  schema: z.ZodType<T>,
  signal?: AbortSignal,
  allowedStatuses: readonly number[] = [200],
): Promise<T> {
  if (!allowedStatuses.includes(response.status)) {
    throw await readHttpError(response, signal);
  }

  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    if (isAbortError(error, signal)) {
      throw createAbortedError(signal?.reason ?? error);
    }
    throw new StarClientError({
      category: "transport_failed",
      code: "DAEMON_TRANSPORT_FAILED",
      message: `Failed reading daemon response stream: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
      retryable: true,
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    throw new StarClientError({
      category: "invalid_response",
      code: "INVALID_RESPONSE_JSON",
      status: response.status,
      message: "Daemon returned malformed JSON payload.",
      cause: error,
      retryable: false,
    });
  }

  return parseContractSchema(
    schema,
    parsedJson,
    response.status,
    "Daemon response did not match the expected contract schema.",
  );
}

function parseContractSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  status: number,
  message: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new StarClientError({
      category: "invalid_response",
      code: "INVALID_RESPONSE_SCHEMA",
      status,
      message,
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map(String),
          message: issue.message,
        })),
      },
      retryable: false,
    });
  }
  return parsed.data;
}

function validateOptionalPositiveSafeInteger(
  value: number | undefined,
  label: string,
): void {
  if (
    value !== undefined &&
    (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Option '${label}' must be a positive safe integer.`,
      retryable: false,
    });
  }
}

function validateWaitInput(input: WaitForTurnsInput): void {
  if (!Array.isArray(input.ids) || input.ids.length === 0) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'ids' must be a non-empty array of session or turn IDs.",
      retryable: false,
    });
  }
  for (const id of input.ids) {
    if (typeof id !== "string") {
      throw new StarClientError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: "Every target ID in 'ids' must be a string.",
        retryable: false,
      });
    }
    validateUrlSafeIdentifier(id, "Target ID");
  }
  if (
    input.mode !== undefined &&
    input.mode !== "all" &&
    input.mode !== "any"
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid wait mode '${String(input.mode)}'; expected 'all' or 'any'.`,
      retryable: false,
    });
  }
  validateOptionalPositiveSafeInteger(input.timeoutMs, "timeoutMs");
  validateOptionalPositiveSafeInteger(input.pollSliceMs, "pollSliceMs");
}

function validateMilestoneSubscriptionInput(
  input: SubscribeMilestonesInput,
): void {
  const hasId = input.id !== undefined;
  const hasSessionId = input.sessionId !== undefined;
  const hasTurnId = input.turnId !== undefined;
  if (hasId && (hasSessionId || hasTurnId)) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "CONFLICTING_OPTIONS",
      message: "Cannot combine 'id' with 'sessionId' or 'turnId'.",
      retryable: false,
    });
  }
  if (!hasId && !hasSessionId && !hasTurnId) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Provide 'sessionId', 'turnId', or 'id' to subscribeMilestones.",
      retryable: false,
    });
  }
  if (input.id !== undefined) {
    validateUrlSafeIdentifier(input.id, "Target ID");
  }
  if (input.sessionId !== undefined) {
    validateUrlSafeIdentifier(input.sessionId, "Session ID");
  }
  if (input.turnId !== undefined) {
    validateUrlSafeIdentifier(input.turnId, "Turn ID");
  }

  if (
    input.tail !== undefined &&
    (typeof input.tail !== "number" ||
      !Number.isSafeInteger(input.tail) ||
      input.tail < 1 ||
      input.tail > MAX_MILESTONES_TAIL)
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Option 'tail' must be an integer between 1 and ${String(MAX_MILESTONES_TAIL)}.`,
      retryable: false,
    });
  }
  if (
    input.afterSeq !== undefined &&
    (typeof input.afterSeq !== "number" ||
      !Number.isSafeInteger(input.afterSeq) ||
      input.afterSeq < 0 ||
      input.afterSeq > MAX_MILESTONE_AFTER_SEQ)
  ) {
    throw new StarClientError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Option 'afterSeq' must be a non-negative safe integer.",
      retryable: false,
    });
  }
}

function parseMilestoneSseFrame(
  frame: { readonly event: string | undefined; readonly data: string },
  status: number,
): MilestoneStreamFrame | undefined {
  if (frame.event === "error") {
    let parsedJson: unknown;
    if (frame.data.length > 0) {
      try {
        parsedJson = JSON.parse(frame.data);
      } catch {
        parsedJson = undefined;
      }
    }
    const daemonErr = daemonErrorBodySchema.safeParse(parsedJson);
    if (daemonErr.success) {
      const details = extractDaemonErrorDetails(daemonErr.data);
      throw new StarClientError({
        category: "invalid_response",
        code: daemonErr.data.code,
        status,
        message: daemonErr.data.message,
        retryable: false,
        ...(details !== undefined ? { details } : {}),
      });
    }
    const sanitizedFallback =
      typeof parsedJson === "object" && parsedJson !== null
        ? ""
        : frame.data.replace(/\r?\n\s+at\s+[\s\S]*/u, "").trim();
    throw new StarClientError({
      category: "invalid_response",
      code: "STREAM_ERROR_FRAME",
      status,
      message:
        sanitizedFallback.length > 0
          ? sanitizedFallback
          : "Daemon emitted an SSE error frame.",
      retryable: false,
    });
  }
  if (frame.data.length === 0) {
    return undefined;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(frame.data);
  } catch (error) {
    throw new StarClientError({
      category: "invalid_response",
      code: "INVALID_RESPONSE_JSON",
      status,
      message: "Daemon emitted malformed JSON on milestone stream.",
      cause: error,
      retryable: false,
    });
  }

  if (frame.event === "control") {
    return {
      kind: "control",
      control: parseContractSchema(
        milestoneControlEventSchema,
        parsedJson,
        status,
        "Daemon milestone control frame did not match contract schema.",
      ),
    };
  }
  if (frame.event !== undefined && frame.event !== "milestone") {
    throw new StarClientError({
      category: "invalid_response",
      code: "UNEXPECTED_SSE_EVENT",
      status,
      message: `Unexpected SSE event '${frame.event}' on milestone stream.`,
      retryable: false,
    });
  }
  return {
    kind: "milestone",
    event: parseContractSchema(
      milestoneEventSchema,
      parsedJson,
      status,
      "Daemon milestone event did not match contract schema.",
    ),
  };
}

/**
 * Creates a typed client bound to the local `star` node daemon via IPC.
 *
 * Rejects synchronously if `STAR_MANAGED` identifies a managed sub-agent,
 * and re-checks the caller environment on every method invocation before
 * reading state directories, probing sockets, or spawning the daemon.
 */
export function createStarClient(options?: StarClientOptions): StarClient {
  const resolveEffectiveEnv = (): Readonly<
    Record<string, string | undefined>
  > => {
    const base = options?.env ?? process.env;
    const managed = inspectManagedCallerEnv(base);
    const defaultStateDir =
      options?.stateDir === undefined &&
      (base.STAR_STATE_DIR === undefined || base.STAR_STATE_DIR === "") &&
      managed.stateDir !== undefined
        ? managed.stateDir
        : undefined;
    if (
      options?.stateDir === undefined &&
      defaultStateDir === undefined &&
      options?.worktreesDir === undefined &&
      options?.socketPath === undefined
    ) {
      return base;
    }
    return {
      ...base,
      ...(options?.stateDir !== undefined
        ? { STAR_STATE_DIR: options.stateDir }
        : defaultStateDir !== undefined
          ? { STAR_STATE_DIR: defaultStateDir }
          : {}),
      ...(options?.worktreesDir !== undefined
        ? { STAR_WORKTREES_DIR: options.worktreesDir }
        : {}),
      ...(options?.socketPath !== undefined
        ? { STAR_SOCKET_PATH: options.socketPath }
        : {}),
    };
  };

  assertManagedCallerRoutable(resolveEffectiveEnv());

  const mapDaemonConnectError = (
    error: unknown,
    signal?: AbortSignal,
  ): StarClientError => {
    if (isStarClientError(error)) {
      return error;
    }
    if (error instanceof DaemonRpcError) {
      return new StarClientError({
        category: error.category,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
        retryable: error.retryable,
        cause: error,
      });
    }
    if (isAbortError(error, signal)) {
      return createAbortedError(signal?.reason ?? error);
    }
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("STAR_SOCKET_PATH exceeds")) {
      return new StarClientError({
        category: "invalid_argument",
        code: "INVALID_SOCKET_PATH",
        message,
        cause: error,
        retryable: false,
      });
    }
    return new StarClientError({
      category: "transport_failed",
      code: "DAEMON_CONNECT_FAILED",
      message,
      cause: error,
      retryable: true,
    });
  };

  const connect = async (signal?: AbortSignal) => {
    const effectiveEnv = resolveEffectiveEnv();
    const managed = assertManagedCallerRoutable(effectiveEnv);
    assertNotAborted(signal);
    try {
      if (managed.isManaged) {
        return await connectExistingDaemonClient({
          env: effectiveEnv,
          defaultHeaders: buildManagedCallerHeaders(managed),
          ...(signal !== undefined ? { signal } : {}),
        });
      }
      return await ensureDaemonClient({
        env: effectiveEnv,
        ...(signal !== undefined ? { signal } : {}),
      });
    } catch (error) {
      throw mapDaemonConnectError(error, signal);
    }
  };

  const reclassifyIfShuttingDown = async (options: {
    readonly error: unknown;
    readonly expectedDaemonInstanceId: string;
    readonly signal?: AbortSignal | undefined;
  }): Promise<never> => {
    if (
      await isDaemonShuttingDownAfterTransportError({
        env: resolveEffectiveEnv(),
        expectedDaemonInstanceId: options.expectedDaemonInstanceId,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      })
    ) {
      throw new StarClientError({
        category: "state_conflict",
        code: "DAEMON_SHUTTING_DOWN",
        status: 503,
        message: "Daemon is shutting down and not accepting new work.",
        cause: options.error,
        retryable: true,
      });
    }
    if (isStarClientError(options.error)) {
      throw options.error;
    }
    throw new StarClientError({
      category: "transport_failed",
      code: "DAEMON_TRANSPORT_FAILED",
      message: `Local daemon IPC request failed: ${options.error instanceof Error ? options.error.message : String(options.error)}`,
      cause: options.error,
      retryable: true,
    });
  };

  const fetchRawWithContext = async (
    signals: AbortSignal | RpcTransportSignals | undefined,
    fn: (
      daemon: Awaited<ReturnType<typeof connect>>["client"],
      requestSignal: AbortSignal | undefined,
    ) => Promise<Response>,
  ): Promise<{
    readonly response: Response;
    readonly daemonInstanceId: string;
  }> => {
    const { connectSignal, requestSignal } = resolveRpcSignals(signals);
    const connection = await connect(connectSignal);
    // Re-check signals after connection setup so a pre-POST abort never sends mutating requests.
    assertNotAborted(connectSignal);
    assertNotAborted(requestSignal);
    try {
      const response = await fn(connection.client, requestSignal);
      return {
        response,
        daemonInstanceId: connection.health.daemonInstanceId,
      };
    } catch (error) {
      if (isStarClientError(error)) {
        throw error;
      }
      if (isAbortError(error, requestSignal)) {
        throw createAbortedError(requestSignal?.reason ?? error);
      }
      return await reclassifyIfShuttingDown({
        error,
        expectedDaemonInstanceId: connection.health.daemonInstanceId,
        signal: requestSignal,
      });
    }
  };

  const fetchRaw = async (
    signals: AbortSignal | RpcTransportSignals | undefined,
    fn: (
      daemon: Awaited<ReturnType<typeof connect>>["client"],
      requestSignal: AbortSignal | undefined,
    ) => Promise<Response>,
  ): Promise<Response> => {
    const { response } = await fetchRawWithContext(signals, fn);
    return response;
  };

  const withRpcTransport = async <T>(
    signals: AbortSignal | RpcTransportSignals | undefined,
    fn: (
      daemon: Awaited<ReturnType<typeof connect>>["client"],
      requestSignal: AbortSignal | undefined,
    ) => Promise<Response>,
    schema: z.ZodType<T>,
    allowedStatuses: readonly number[] = [200],
  ): Promise<T> => {
    const { requestSignal } = resolveRpcSignals(signals);
    const { response, daemonInstanceId } = await fetchRawWithContext(
      signals,
      fn,
    );
    try {
      return await parseJsonContractResponse(
        response,
        schema,
        requestSignal,
        allowedStatuses,
      );
    } catch (error) {
      if (
        isStarClientError(error) &&
        error.code === "DAEMON_TRANSPORT_FAILED"
      ) {
        return await reclassifyIfShuttingDown({
          error,
          expectedDaemonInstanceId: daemonInstanceId,
          signal: requestSignal,
        });
      }
      throw error;
    }
  };

  const getSessionStatus = async (
    input: GetSessionStatusInput,
    callOptions?: RequestCallOptions,
  ): Promise<SessionStatusResponse> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    validateUrlSafeIdentifier(input.sessionId, "Session ID");

    return await withRpcTransport(
      callOptions?.signal,
      (daemon) =>
        daemon.v1.sessions[":sessionId"].status.$get(
          { param: { sessionId: input.sessionId } },
          callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : undefined,
        ),
      sessionStatusResponseSchema,
    );
  };

  const getTurnStatus = async (
    input: GetTurnStatusInput,
    callOptions?: RequestCallOptions,
  ): Promise<TurnStatusResponse> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    validateUrlSafeIdentifier(input.turnId, "Turn ID");

    return await withRpcTransport(
      callOptions?.signal,
      (daemon) =>
        daemon.v1.turns[":turnId"].status.$get(
          { param: { turnId: input.turnId } },
          callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : undefined,
        ),
      turnStatusResponseSchema,
    );
  };

  const interruptFn = async (
    input: InterruptInput,
    callOptions?: RequestCallOptions,
  ): Promise<InterruptResponse> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);

    if (input.id !== undefined) {
      validateUrlSafeIdentifier(input.id, "Target ID");
    }
    if (input.sessionId !== undefined) {
      validateUrlSafeIdentifier(input.sessionId, "Session ID");
    }
    if (input.turnId !== undefined) {
      validateUrlSafeIdentifier(input.turnId, "Turn ID");
    }
    if (
      input.id !== undefined &&
      input.sessionId !== undefined &&
      input.id !== input.sessionId
    ) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "CONFLICTING_OPTIONS",
        message: "Cannot combine differing 'id' and 'sessionId' values.",
        retryable: false,
      });
    }
    if (
      input.id === undefined &&
      input.sessionId === undefined &&
      input.turnId === undefined
    ) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: "Specify 'id', 'sessionId', or 'turnId'.",
        retryable: false,
      });
    }

    return await withRpcTransport(
      callOptions?.signal,
      (daemon) =>
        daemon.v1.interrupt.$post(
          {
            json: {
              ...(input.id !== undefined ? { id: input.id } : {}),
              ...(input.sessionId !== undefined
                ? { sessionId: input.sessionId }
                : {}),
              ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
            },
          },
          callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : undefined,
        ),
      interruptResponseSchema,
    );
  };

  const sendTurnFn = async (
    input: SendTurnInput,
    callOptions?: InternalRpcCallOptions,
  ): Promise<SendTurnResult> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    const signals: RpcTransportSignals = {
      connectSignal: callOptions?.connectSignal ?? callOptions?.signal,
      requestSignal: callOptions?.requestSignal ?? callOptions?.signal,
    };
    assertNotAborted(signals.connectSignal);
    assertNotAborted(signals.requestSignal);
    const rawExtra = input as Readonly<Record<string, unknown>>;
    if (
      rawExtra.harness !== undefined ||
      rawExtra.model !== undefined ||
      rawExtra.effort !== undefined ||
      rawExtra.workspace !== undefined
    ) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "TARGET_OVERRIDE_FORBIDDEN",
        message:
          "Cannot override harness, model, effort, or workspace on an existing session.",
        retryable: false,
      });
    }
    if (rawExtra.allowNestedDispatch !== undefined) {
      throw new StarClientError({
        category: "invalid_argument",
        code: "ALLOW_NESTED_DISPATCH_FORBIDDEN",
        message:
          "Cannot change allowNestedDispatch on an existing session; pass it only to createSession or invoke.",
        retryable: false,
      });
    }
    validateArchiveDispatchOptions(rawExtra);
    validateUrlSafeIdentifier(input.sessionId, "Session ID");
    const prompt = validateNonEmptyPrompt(input.prompt);
    const requestId = validateOptionalRequestId(input.requestId);

    const data = await withRpcTransport(
      signals,
      (daemon, requestSignal) =>
        daemon.v1.sessions[":sessionId"].turns.$post(
          {
            param: { sessionId: input.sessionId },
            json: {
              prompt,
              ...(requestId !== undefined ? { requestId } : {}),
            },
          },
          requestSignal !== undefined
            ? { init: { signal: requestSignal } }
            : undefined,
        ),
      sendTurnResponseSchema,
      [200, 201],
    );
    return {
      session: data.session,
      turn: data.turn,
      reused: data.reused ?? data.idempotentReplay,
      ...(data.archiveSync !== undefined
        ? { archiveSync: data.archiveSync }
        : {}),
    };
  };

  const invokeFn = async (
    input: InvokeInput,
    callOptions?: InternalRpcCallOptions,
  ): Promise<InvokeResult> => {
    const effectiveEnv = resolveEffectiveEnv();
    assertManagedCallerRoutable(effectiveEnv);
    const signals: RpcTransportSignals = {
      connectSignal: callOptions?.connectSignal ?? callOptions?.signal,
      requestSignal: callOptions?.requestSignal ?? callOptions?.signal,
    };
    assertNotAborted(signals.connectSignal);
    assertNotAborted(signals.requestSignal);
    validateDispatchTargetInput(input);
    validateArchiveDispatchOptions(input);
    const allowNestedDispatch = validateOptionalBoolean(
      input.allowNestedDispatch,
      "allowNestedDispatch",
    );
    const prompt = validateNonEmptyPrompt(input.prompt);
    const requestId = validateOptionalRequestId(input.requestId);
    const resolvedCwd = resolveCallerCwd(
      options?.cwd,
      input.cwd,
      "Current working directory no longer exists; provide an explicit 'cwd'.",
    );
    const callerArchiveIntent = buildCallerArchiveIntent(effectiveEnv);

    const data = await withRpcTransport(
      signals,
      (daemon, requestSignal) =>
        daemon.v1.sessions.invoke.$post(
          {
            json: {
              harness: input.harness,
              model: input.model,
              ...(input.effort !== undefined ? { effort: input.effort } : {}),
              workspace: input.workspace,
              cwd: resolvedCwd,
              prompt,
              ...(allowNestedDispatch !== undefined
                ? { allowNestedDispatch }
                : {}),
              ...(requestId !== undefined ? { requestId } : {}),
              callerArchiveIntent,
            },
          },
          requestSignal !== undefined
            ? { init: { signal: requestSignal } }
            : undefined,
        ),
      invokeResponseSchema,
      [200, 201],
    );
    return {
      session: data.session,
      turn: data.turn,
      reused: data.reused ?? data.idempotentReplay,
      ...(data.archiveSync !== undefined
        ? { archiveSync: data.archiveSync }
        : {}),
      ...(data.archiveNotice !== undefined
        ? { archiveNotice: data.archiveNotice }
        : {}),
    };
  };

  const waitForTurnsFn = async (
    input: WaitForTurnsInput,
    callOptions?: RequestCallOptions,
  ): Promise<WaitResponse> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    validateWaitInput(input);

    const mode = input.mode ?? "all";
    const maxSliceMs = Math.min(input.pollSliceMs ?? 30_000, 300_000);
    const overallDeadline =
      input.timeoutMs !== undefined ? Date.now() + input.timeoutMs : undefined;
    let currentTargets: readonly string[] = [...input.ids];
    let lastResult: WaitResponse | undefined;

    while (true) {
      assertNotAborted(callOptions?.signal);
      const remainingMs =
        overallDeadline !== undefined
          ? overallDeadline - Date.now()
          : undefined;
      if (
        remainingMs !== undefined &&
        remainingMs <= 0 &&
        lastResult !== undefined
      ) {
        return lastResult.timedOut
          ? lastResult
          : { ...lastResult, timedOut: true };
      }
      const sliceTimeoutMs =
        remainingMs !== undefined
          ? Math.max(1, Math.min(maxSliceMs, remainingMs))
          : maxSliceMs;

      const body = await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.turns.wait.$post(
            {
              json: {
                targets: [...currentTargets],
                mode,
                timeoutMs: sliceTimeoutMs,
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        waitResponseSchema,
      );
      lastResult = body;

      if (body.turns.length > 0) {
        // Pin resolved turnIds after the first response so follow-up turns never drift target identity.
        currentTargets = body.turns.map((turn) => turn.turnId);
      }

      if (
        body.satisfied ||
        body.blockedByUnknown ||
        body.pendingTurnIds.length === 0
      ) {
        return body;
      }

      if (overallDeadline !== undefined && Date.now() >= overallDeadline) {
        return body.timedOut ? body : { ...body, timedOut: true };
      }
    }
  };

  const refreshSessionAfterSettle = async (
    session: AgentSession,
    settleSignal?: AbortSignal,
  ): Promise<{
    readonly session: AgentSession;
    readonly archiveSync?: SessionArchiveSyncStatus;
  }> => {
    const refreshSignal = combineSignals(
      settleSignal,
      AbortSignal.timeout(1000),
    );
    if (refreshSignal !== undefined && refreshSignal.aborted) {
      return { session };
    }
    try {
      const status = await getSessionStatus(
        { sessionId: session.sessionId },
        refreshSignal !== undefined ? { signal: refreshSignal } : undefined,
      );
      return {
        session: status.session,
        ...(status.archiveSync !== undefined
          ? { archiveSync: status.archiveSync }
          : {}),
      };
    } catch (error) {
      if (isStarClientError(error) && error.category === "aborted") {
        return { session };
      }
      throw error;
    }
  };

  const dispatchAndWait = async (
    input: {
      readonly timeoutMs?: number | undefined;
      readonly pollSliceMs?: number | undefined;
      readonly interruptOnAbort?: boolean | undefined;
    },
    dispatch: (acceptOptions?: InternalRpcCallOptions) => Promise<{
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly reused: boolean;
      readonly archiveSync?: SessionArchiveSyncStatus;
      readonly archiveNotice?: import("@star/protocol").ArchiveNotice;
    }>,
    callOptions?: DispatchAndWaitCallOptions,
  ): Promise<{
    readonly session: AgentSession;
    readonly turn: Turn;
    readonly reused: boolean;
    readonly wait: WaitResponse;
    readonly archiveSync?: SessionArchiveSyncStatus;
    readonly archiveNotice?: import("@star/protocol").ArchiveNotice;
  }> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    assertNotAborted(callOptions?.settleSignal);
    validateOptionalPositiveSafeInteger(input.timeoutMs, "timeoutMs");
    validateOptionalPositiveSafeInteger(input.pollSliceMs, "pollSliceMs");

    // Separate connection/handshake cancellation from in-flight dispatch POST cancellation:
    // before the POST is sent, `signal` aborts cleanly with zero daemon side effects;
    // once the POST is in flight under `interruptOnAbort`, only `settleSignal` aborts it
    // so first `signal` can still collect the accepted `turnId` and interrupt it.
    const acceptOptions: InternalRpcCallOptions | undefined =
      input.interruptOnAbort === true
        ? {
            connectSignal: combineSignals(
              callOptions?.signal,
              callOptions?.settleSignal,
            ),
            requestSignal: callOptions?.settleSignal,
          }
        : callOptions?.signal !== undefined
          ? {
              connectSignal: callOptions.signal,
              requestSignal: callOptions.signal,
            }
          : undefined;
    const accepted = await dispatch(acceptOptions);

    const waitSignal =
      input.interruptOnAbort === true
        ? combineSignals(callOptions?.signal, callOptions?.settleSignal)
        : callOptions?.signal;

    let waitResult: WaitResponse;
    try {
      assertNotAborted(waitSignal);
      waitResult = await waitForTurnsFn(
        {
          ids: [accepted.turn.turnId],
          mode: "all",
          ...(input.timeoutMs !== undefined
            ? { timeoutMs: input.timeoutMs }
            : {}),
          ...(input.pollSliceMs !== undefined
            ? { pollSliceMs: input.pollSliceMs }
            : {}),
        },
        waitSignal !== undefined ? { signal: waitSignal } : undefined,
      );
    } catch (error) {
      if (isStarClientError(error) && error.category === "aborted") {
        // Only the original foreground initiator (reused === false) with explicit interruptOnAbort interrupts the accepted turn.
        if (input.interruptOnAbort === true && !accepted.reused) {
          let interruptReceipt: InterruptResponse;
          try {
            interruptReceipt = await interruptFn(
              { id: accepted.turn.turnId },
              callOptions?.settleSignal !== undefined
                ? { signal: callOptions.settleSignal }
                : undefined,
            );
          } catch (interruptError) {
            if (
              isStarClientError(interruptError) &&
              interruptError.category === "aborted"
            ) {
              throw new StarClientError({
                category: "aborted",
                code: interruptError.code,
                message: interruptError.message,
                details: {
                  existingSessionId: accepted.session.sessionId,
                  existingTurnId: accepted.turn.turnId,
                },
                retryable: false,
                cause: interruptError,
              });
            }
            throw interruptError;
          }

          let settleWait: WaitResponse;
          try {
            settleWait = await waitForTurnsFn(
              {
                ids: [accepted.turn.turnId],
                mode: "all",
                ...(input.timeoutMs !== undefined
                  ? { timeoutMs: input.timeoutMs }
                  : {}),
                pollSliceMs: input.pollSliceMs ?? 15_000,
              },
              callOptions?.settleSignal !== undefined
                ? { signal: callOptions.settleSignal }
                : undefined,
            );
          } catch (settleError) {
            if (
              isStarClientError(settleError) &&
              settleError.category === "aborted"
            ) {
              let latestTurn: Turn = {
                ...accepted.turn,
                status: interruptReceipt.status,
              };
              let latestSession = accepted.session;
              const statusSignal = combineSignals(
                callOptions?.settleSignal,
                AbortSignal.timeout(250),
              );
              if (statusSignal !== undefined && !statusSignal.aborted) {
                try {
                  latestTurn = (
                    await getTurnStatus(
                      { turnId: accepted.turn.turnId },
                      { signal: statusSignal },
                    )
                  ).turn;
                } catch {
                  // Gracefully degrade to the accepted + interrupt receipt snapshot.
                }
                if (!statusSignal.aborted) {
                  try {
                    latestSession = (
                      await getSessionStatus(
                        { sessionId: accepted.session.sessionId },
                        { signal: statusSignal },
                      )
                    ).session;
                  } catch {
                    // Gracefully degrade to the accepted session snapshot.
                  }
                }
              }
              const isUnknown = latestTurn.status === "unknown";
              const isPending =
                latestTurn.status === "running" ||
                latestTurn.status === "stopping";
              return {
                session: latestSession,
                turn: latestTurn,
                reused: accepted.reused,
                ...(accepted.archiveNotice !== undefined
                  ? { archiveNotice: accepted.archiveNotice }
                  : {}),
                wait: {
                  satisfied: isTerminalTurnStatus(latestTurn.status),
                  mode: "all",
                  turns: [latestTurn],
                  unknownTurnIds: isUnknown ? [latestTurn.turnId] : [],
                  pendingTurnIds: isPending ? [latestTurn.turnId] : [],
                  blockedByUnknown: isUnknown,
                  timedOut: false,
                },
              };
            }
            throw settleError;
          }

          const settledTurn = settleWait.turns[0] ?? {
            ...accepted.turn,
            status: interruptReceipt.status,
          };
          const refreshed = await refreshSessionAfterSettle(
            accepted.session,
            callOptions?.settleSignal,
          );
          const archiveSync = refreshed.archiveSync ?? accepted.archiveSync;
          return {
            session: refreshed.session,
            turn: settledTurn,
            reused: accepted.reused,
            ...(accepted.archiveNotice !== undefined
              ? { archiveNotice: accepted.archiveNotice }
              : {}),
            wait: settleWait,
            ...(archiveSync !== undefined ? { archiveSync } : {}),
          };
        }

        throw new StarClientError({
          category: "aborted",
          code: error.code,
          message: error.message,
          details: {
            existingSessionId: accepted.session.sessionId,
            existingTurnId: accepted.turn.turnId,
          },
          retryable: false,
          cause: error,
        });
      }
      throw error;
    }

    const finalTurn = waitResult.turns[0] ?? accepted.turn;
    const refreshed =
      input.interruptOnAbort === true
        ? await refreshSessionAfterSettle(
            accepted.session,
            callOptions?.settleSignal,
          )
        : await (async () => {
            const status = await getSessionStatus(
              { sessionId: accepted.session.sessionId },
              callOptions?.signal !== undefined
                ? { signal: callOptions.signal }
                : undefined,
            );
            return {
              session: status.session,
              ...(status.archiveSync !== undefined
                ? { archiveSync: status.archiveSync }
                : {}),
            };
          })();
    const archiveSync =
      refreshed.archiveSync ??
      waitResult.archiveSyncBySessionId?.[accepted.session.sessionId] ??
      accepted.archiveSync;
    return {
      session: refreshed.session,
      turn: finalTurn,
      reused: accepted.reused,
      ...(accepted.archiveNotice !== undefined
        ? { archiveNotice: accepted.archiveNotice }
        : {}),
      wait: waitResult,
      ...(archiveSync !== undefined ? { archiveSync } : {}),
    };
  };

  const openAttachmentStream = async (
    input: { readonly attachmentId: string; readonly sessionId?: string },
    signal?: AbortSignal,
  ): Promise<{
    readonly status: number;
    readonly body: ReadableStream<Uint8Array> | null;
    readonly declaredByteSize?: number;
    readonly headerSha256?: string;
    readonly mediaType?: string;
    readonly originalName?: string;
  }> => {
    const response = await fetchRaw(signal, (daemon) =>
      daemon.v1.attachments[":attachmentId"].$get(
        { param: { attachmentId: input.attachmentId } },
        {
          ...(input.sessionId !== undefined
            ? { headers: { "x-star-session-id": input.sessionId } }
            : {}),
          ...(signal !== undefined ? { init: { signal } } : {}),
        },
      ),
    );

    if (response.status !== 200) {
      throw await readHttpError(response, signal);
    }

    try {
      if (signal?.aborted) {
        await cancelUnlockedBody(response.body);
        throw createAbortedError(signal.reason);
      }

      const contentLengthRaw = response.headers.get("content-length")?.trim();
      let declaredByteSize: number | undefined;
      if (contentLengthRaw !== undefined && contentLengthRaw.length > 0) {
        if (!/^\d+$/u.test(contentLengthRaw)) {
          await cancelUnlockedBody(response.body);
          throw new StarClientError({
            category: "invalid_response",
            code: "INVALID_RESPONSE_HEADER",
            status: response.status,
            message: `Attachment '${input.attachmentId}' returned invalid Content-Length '${contentLengthRaw}'.`,
            retryable: false,
          });
        }
        declaredByteSize = Number(contentLengthRaw);
      }

      const headerSha256Raw = response.headers
        .get("x-content-sha256")
        ?.trim()
        .toLowerCase();
      const headerSha256 =
        headerSha256Raw !== undefined && headerSha256Raw.length > 0
          ? headerSha256Raw
          : undefined;
      const mediaType =
        response.headers.get("x-attachment-media-type")?.trim() || undefined;
      const rawOriginalName = response.headers
        .get("x-attachment-original-name")
        ?.trim();
      let originalName: string | undefined;
      if (rawOriginalName !== undefined && rawOriginalName.length > 0) {
        try {
          originalName = decodeURIComponent(rawOriginalName);
        } catch {
          originalName = rawOriginalName;
        }
      }

      if (response.body === null && declaredByteSize !== 0) {
        throw new StarClientError({
          category: "invalid_response",
          code: "EMPTY_ATTACHMENT_BODY",
          status: response.status,
          message: `Attachment '${input.attachmentId}' returned an empty response body.`,
          retryable: false,
        });
      }

      return {
        status: response.status,
        body: response.body,
        ...(declaredByteSize !== undefined ? { declaredByteSize } : {}),
        ...(headerSha256 !== undefined ? { headerSha256 } : {}),
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
      };
    } catch (error) {
      await cancelUnlockedBody(response.body);
      throw error;
    }
  };

  const getAttachment = (async (
    input: GetAttachmentInput,
    callOptions?: RequestCallOptions,
  ): Promise<AttachmentDeliveryResult> => {
    assertManagedCallerRoutable(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    validateUrlSafeIdentifier(input.attachmentId, "Attachment ID");
    if (input.sessionId !== undefined) {
      validateUrlSafeIdentifier(input.sessionId, "Session ID");
    }

    if (input.outputPath !== undefined) {
      try {
        validateAttachmentOutputPath(input.outputPath, options?.cwd);
      } catch (error) {
        throw mapDeliveryError(error, callOptions?.signal);
      }
    }

    const opened = await openAttachmentStream(
      {
        attachmentId: input.attachmentId,
        ...(input.sessionId !== undefined
          ? { sessionId: input.sessionId }
          : {}),
      },
      callOptions?.signal,
    );
    const {
      status,
      body,
      declaredByteSize,
      headerSha256,
      mediaType,
      originalName,
    } = opened;
    const response = { body, status };

    try {
      if (input.outputPath !== undefined) {
        try {
          const delivered = await deliverSingleAttachmentToFile({
            bytes: response.body ?? new Uint8Array(0),
            outputPath: input.outputPath,
            ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
            ...(headerSha256 !== undefined && headerSha256.length > 0
              ? { expectedSha256: headerSha256 }
              : {}),
            ...(declaredByteSize !== undefined
              ? { expectedByteSize: declaredByteSize }
              : {}),
            ...(callOptions?.signal !== undefined
              ? { signal: callOptions.signal }
              : {}),
          });
          return {
            attachmentId: input.attachmentId,
            outputPath: delivered.outputPath,
            byteLength: delivered.byteSize,
            sha256: delivered.sha256,
            ...(mediaType !== undefined ? { mediaType } : {}),
            ...(originalName !== undefined ? { originalName } : {}),
          };
        } catch (error) {
          await cancelUnlockedBody(response.body);
          throw mapDeliveryError(error, callOptions?.signal);
        }
      }

      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const hash = createHash("sha256");

      if (response.body !== null) {
        const reader = response.body.getReader();
        let bodyCompleted = false;
        let bodyCancelled = false;
        try {
          while (true) {
            if (callOptions?.signal?.aborted) {
              await reader.cancel().catch(() => {});
              bodyCancelled = true;
              throw createAbortedError(callOptions.signal.reason);
            }
            let chunk: Awaited<ReturnType<typeof reader.read>>;
            try {
              chunk = await reader.read();
            } catch (error) {
              await reader.cancel().catch(() => {});
              bodyCancelled = true;
              if (isAbortError(error, callOptions?.signal)) {
                throw createAbortedError(callOptions?.signal?.reason ?? error);
              }
              throw new StarClientError({
                category: "transport_failed",
                code: "DAEMON_TRANSPORT_FAILED",
                message: `Attachment '${input.attachmentId}' stream interrupted: ${error instanceof Error ? error.message : String(error)}`,
                cause: error,
                retryable: true,
              });
            }
            if (chunk.done) {
              bodyCompleted = true;
              break;
            }
            if (chunk.value !== undefined && chunk.value.byteLength > 0) {
              hash.update(chunk.value);
              chunks.push(chunk.value);
              totalBytes += chunk.value.byteLength;
            }
          }
        } finally {
          if (!bodyCompleted && !bodyCancelled) {
            await reader.cancel().catch(() => {});
          }
          reader.releaseLock();
        }
      }

      if (declaredByteSize !== undefined && totalBytes !== declaredByteSize) {
        throw new StarClientError({
          category: "invalid_response",
          code: "ATTACHMENT_SIZE_MISMATCH",
          status: response.status,
          message: `Attachment '${input.attachmentId}' size mismatch: received ${String(totalBytes)} of ${String(declaredByteSize)} bytes.`,
          retryable: false,
        });
      }

      const actualSha256 = hash.digest("hex");
      if (
        headerSha256 !== undefined &&
        headerSha256.length > 0 &&
        actualSha256 !== headerSha256
      ) {
        throw new StarClientError({
          category: "invalid_response",
          code: "ATTACHMENT_CHECKSUM_MISMATCH",
          status: response.status,
          message: `Attachment '${input.attachmentId}' SHA-256 mismatch.`,
          retryable: false,
        });
      }

      const bytes = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }

      return {
        attachmentId: input.attachmentId,
        byteLength: totalBytes,
        sha256: actualSha256,
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
        bytes,
      };
    } catch (error) {
      await cancelUnlockedBody(response.body);
      throw error;
    }
  }) as StarClient["getAttachment"];

  const buildStoppedPassiveDoctor = (
    status: DaemonStatusResult,
    observedCwd: string,
    effectiveEnv: Readonly<Record<string, string | undefined>>,
  ): DoctorResponse => {
    const paths = resolveStarPaths(effectiveEnv, homedir());
    const identityAnchor = readNodeIdentityAnchor(paths.stateDirRealpath);
    const expectedNodeId =
      status.nodeId ??
      (identityAnchor.kind === "ok"
        ? identityAnchor.identity.nodeId
        : undefined);
    const diskConfig = readNodeConfig(
      paths.stateDirRealpath,
      expectedNodeId !== undefined ? { expectedNodeId } : undefined,
    );
    const persistedSnapshot = readPersistedDiagnosticsSnapshot(
      paths.stateDirRealpath,
      observedCwd,
    );
    const hasCompatiblePersisted =
      persistedSnapshot.kind === "ok" &&
      (expectedNodeId === undefined ||
        persistedSnapshot.nodeId === expectedNodeId);
    const persistedEntry = hasCompatiblePersisted
      ? persistedSnapshot.entry
      : undefined;
    const persistedDiag = persistedEntry?.diagnostics;
    const persistedNodeReportedCwd = hasCompatiblePersisted
      ? persistedSnapshot.nodeReportedCwd
      : undefined;
    const persistedNodeReportedAt = hasCompatiblePersisted
      ? persistedSnapshot.nodeReportedAt
      : undefined;

    const dbPath = path.join(paths.stateDirRealpath, "star.sqlite");
    const dbExists = existsSync(dbPath);
    let dbBytes = persistedDiag?.storage.dbBytes ?? 0;
    if (dbExists) {
      try {
        dbBytes = statSync(dbPath).size;
      } catch {
        // Ignore stat failures in passive mode.
      }
    }

    const worktreeOwnership = inspectWorktreesDirOwnership({
      worktreesDir: paths.worktreesDir,
      ownership: {
        stateDir: paths.stateDirRealpath,
        nodeId: expectedNodeId ?? "uninitialized",
      },
    });
    const callerEnv = inspectCallerArchiveEnv(effectiveEnv);
    const effectiveDefaultHubUrl = status.config.archiveHubUrl;
    const rawEnvIngest = effectiveEnv.STAR_HUB_INGEST_TOKEN?.trim();
    const persistedPaused =
      diskConfig.kind === "ok" ? diskConfig.config.paused : false;
    const persistedTokenForEffective =
      diskConfig.kind === "ok" &&
      diskConfig.config.hub !== null &&
      diskConfig.config.hub.url === effectiveDefaultHubUrl
        ? diskConfig.config.hub.ingestToken
        : undefined;
    const effectiveToken =
      status.config.effectiveSource === "persisted"
        ? persistedTokenForEffective
        : rawEnvIngest;
    const effectiveIngestTokenFingerprint =
      effectiveToken !== undefined && effectiveToken.length > 0
        ? fingerprintToken(effectiveToken)
        : undefined;
    const configResult = buildDoctorConfigReport({
      diskConfig,
      identityAnchor,
      callerEnv,
      effective: {
        source: status.config.effectiveSource,
        archiveMode: status.config.archiveMode,
        ...(effectiveDefaultHubUrl !== undefined
          ? { archiveHubUrl: effectiveDefaultHubUrl }
          : {}),
        paused: persistedPaused,
        digest: null,
      },
      ...(expectedNodeId !== undefined
        ? { effectiveNodeId: expectedNodeId }
        : {}),
      ...(effectiveIngestTokenFingerprint !== undefined
        ? { effectiveIngestTokenFingerprint }
        : {}),
      hasPendingConfigChanges: status.config.hasPendingConfigChanges,
    });

    const snapshotAvailable = persistedDiag !== undefined;
    const snapshotStatus: DoctorSnapshotStatus = snapshotAvailable
      ? "persisted_stale"
      : "missing_daemon_stopped";
    const snapshotMessage = snapshotAvailable
      ? "Daemon is not running; showing persisted read-only snapshot from disk (no live probes executed)."
      : persistedSnapshot.kind === "corrupt"
        ? `Daemon is not running and persisted diagnostics snapshot is corrupt (${persistedSnapshot.error}); start daemon or run 'star doctor'.`
        : "Daemon is not running and no persisted diagnostics snapshot exists for this directory; start daemon or run 'star doctor' to probe harnesses.";

    const harnesses =
      persistedDiag !== undefined ? [...persistedDiag.harnesses] : [];
    const totalCount = harnesses.length;
    const readyCount = harnesses.filter((h) => h.status === "ready").length;
    const harnessesSummary: DoctorHarnessesSummary = {
      probeTriggered: false,
      snapshotAvailable,
      totalCount,
      readyCount,
      unavailableCount: totalCount - readyCount,
      allReady:
        snapshotAvailable && totalCount > 0 && readyCount === totalCount,
      anyReady: snapshotAvailable && readyCount > 0,
      canDispatch: false,
      harnesses,
    };

    const storageCheck: DoctorStorageSummary = {
      dbPath,
      dbExists,
      dbBytes,
      blobBytes: persistedDiag?.storage.blobBytes ?? 0,
      ...(persistedDiag?.storage.availableDiskBytes !== undefined
        ? { availableDiskBytes: persistedDiag.storage.availableDiskBytes }
        : {}),
      capacityBlocked: persistedDiag?.storage.capacityBlocked ?? false,
      worktreesDir: paths.worktreesDir,
      worktreeOwnershipStatus: worktreeOwnership.status,
      ...(worktreeOwnership.status === "conflict"
        ? { worktreeOwnershipError: worktreeOwnership.message }
        : {}),
      configPermissionsTooBroad: configResult.configPermissionsTooBroad,
      ...(configResult.configPermissionsMode !== undefined
        ? { configPermissionsMode: configResult.configPermissionsMode }
        : {}),
      identityPermissionsTooBroad: configResult.identityPermissionsTooBroad,
      ...(configResult.identityPermissionsMode !== undefined
        ? { identityPermissionsMode: configResult.identityPermissionsMode }
        : {}),
      warnings: configResult.warnings,
    };

    let sync: HubOutboxSyncStatus | undefined;
    if (persistedDiag?.outbox.sync !== undefined) {
      sync = persistedDiag.outbox.sync;
    } else if (diskConfig.kind === "ok" && diskConfig.config.hub !== null) {
      const hasToken = diskConfig.config.hub.ingestToken.trim().length > 0;
      sync = {
        hubUrl: diskConfig.config.hub.url,
        authState: hasToken ? "ok" : "missing_token",
        authAvailable: hasToken,
        authSource: hasToken ? "persisted" : "none",
        pendingCount: 0,
        pendingBytes: 0,
        ackedCount: 0,
      };
    }

    return {
      ok: false,
      overallStatus: "unhealthy",
      daemonRunning: false,
      snapshotAvailable,
      snapshotStatus,
      snapshotMessage,
      observedCwd,
      observedAt: persistedEntry?.observedAt ?? new Date().toISOString(),
      ...(persistedNodeReportedCwd !== undefined
        ? { nodeReportedCwd: persistedNodeReportedCwd }
        : {}),
      ...(persistedNodeReportedAt !== undefined
        ? { nodeReportedAt: persistedNodeReportedAt }
        : {}),
      node: {
        ...(expectedNodeId !== undefined ? { nodeId: expectedNodeId } : {}),
        daemonRunning: false,
        stateDirRealpath: paths.stateDirRealpath,
        worktreesDir: paths.worktreesDir,
      },
      harnessesSummary,
      storageCheck,
      configReport: configResult.configReport,
      archiveSummary: {
        ...(effectiveDefaultHubUrl !== undefined
          ? { hubUrl: effectiveDefaultHubUrl }
          : sync !== undefined
            ? { hubUrl: sync.hubUrl }
            : {}),
        paused: persistedPaused,
        ...(sync !== undefined ? { sync } : {}),
        scopeNote:
          "daemon is stopped; no live hub contact performed in passive mode.",
      },
      ...(persistedDiag !== undefined ? { diagnostics: persistedDiag } : {}),
    };
  };

  return {
    async listModels(
      input?: ListModelsInput,
      callOptions?: RequestCallOptions,
    ): Promise<ModelsResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      const refresh =
        validateOptionalBoolean(input?.refresh, "refresh") ?? false;
      let validatedHarness: string | undefined;
      if (input?.harness !== undefined) {
        const parsedHarness = harnessSchema.safeParse(input.harness);
        if (!parsedHarness.success) {
          throw new StarClientError({
            category: "invalid_argument",
            code: "INVALID_ARGUMENT",
            message: `Invalid harness filter '${String(input.harness)}'.`,
            retryable: false,
          });
        }
        validatedHarness = parsedHarness.data;
      }
      const resolvedCwd = validateDirectoryCwd(
        options?.cwd,
        input?.cwd,
        "Current working directory no longer exists; provide an explicit 'cwd'.",
      );

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.models.$get(
            {
              query: {
                cwd: resolvedCwd,
                refresh: refresh ? "true" : "false",
                ...(validatedHarness !== undefined
                  ? { harness: validatedHarness }
                  : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        modelsResponseSchema,
      );
    },

    async doctor(
      input?: DoctorInput,
      callOptions?: RequestCallOptions,
    ): Promise<DoctorResponse> {
      const effectiveEnv = resolveEffectiveEnv();
      const managed = assertManagedCallerRoutable(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      const refresh =
        validateOptionalBoolean(input?.refresh, "refresh") ?? true;
      const observedCwd = validateDirectoryCwd(
        options?.cwd,
        input?.cwd,
        "Current working directory no longer exists; provide an explicit 'cwd'.",
      );
      const callerEnv = inspectCallerArchiveEnv(effectiveEnv);

      if (!refresh && !managed.isManaged) {
        let daemonStatus: DaemonStatusResult;
        try {
          daemonStatus = await probeDaemonStatus({
            env: effectiveEnv,
            ...(callOptions?.signal !== undefined
              ? { signal: callOptions.signal }
              : {}),
          });
        } catch (error) {
          throw mapDaemonConnectError(error, callOptions?.signal);
        }
        assertNotAborted(callOptions?.signal);
        if (!daemonStatus.running) {
          return buildStoppedPassiveDoctor(
            daemonStatus,
            observedCwd,
            effectiveEnv,
          );
        }
        const existingDaemon = createConnectedDaemonClient(
          daemonStatus.ipcEndpoint,
        );
        let response: Response;
        try {
          response = await existingDaemon.v1.doctor.$post(
            {
              json: {
                cwd: observedCwd,
                refresh: false,
                callerEnv,
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          );
        } catch (error) {
          if (isAbortError(error, callOptions?.signal)) {
            throw createAbortedError(callOptions?.signal?.reason ?? error);
          }
          throw new StarClientError({
            category: "transport_failed",
            code: "DAEMON_TRANSPORT_FAILED",
            message: `Local daemon IPC request failed: ${error instanceof Error ? error.message : String(error)}`,
            cause: error,
            retryable: true,
          });
        }
        return await parseJsonContractResponse(
          response,
          doctorResponseSchema,
          callOptions?.signal,
        );
      }

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.doctor.$post(
            {
              json: {
                cwd: observedCwd,
                refresh: true,
                callerEnv,
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        doctorResponseSchema,
      );
    },

    async getQuota(
      input?: GetQuotaInput,
      callOptions?: RequestCallOptions,
    ): Promise<QuotaResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      const refresh =
        validateOptionalBoolean(input?.refresh, "refresh") ?? false;
      let validatedHarness: string | undefined;
      if (input?.harness !== undefined) {
        const parsedHarness = harnessSchema.safeParse(input.harness);
        if (!parsedHarness.success) {
          throw new StarClientError({
            category: "invalid_argument",
            code: "INVALID_ARGUMENT",
            message: `Invalid harness filter '${String(input.harness)}'.`,
            retryable: false,
          });
        }
        validatedHarness = parsedHarness.data;
      }

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.quota.$get(
            {
              query: {
                refresh: refresh ? "true" : "false",
                ...(validatedHarness !== undefined
                  ? { harness: validatedHarness }
                  : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        quotaResponseSchema,
      );
    },

    async listSessions(
      input?: ListSessionsInput,
      callOptions?: RequestCallOptions,
    ): Promise<ListSessionsResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      if (input?.allRepos === true && input.cwd !== undefined) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "CONFLICTING_OPTIONS",
          message: "Cannot combine 'allRepos' with an explicit 'cwd'.",
          retryable: false,
        });
      }
      if (input?.cwd !== undefined && input.cwd.trim().length === 0) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_CWD",
          message: "Working directory must not be empty.",
          retryable: false,
        });
      }
      const paginationQuery = validatePageQueryInput(input);
      if (
        input?.status !== undefined &&
        (typeof input.status !== "string" ||
          !agentSessionSummaryStatusSchema.safeParse(input.status).success)
      ) {
        const statusLabel =
          typeof input.status === "string" ? input.status : typeof input.status;
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: `Invalid session status filter '${statusLabel}'.`,
          retryable: false,
        });
      }
      if (
        input?.harness !== undefined &&
        (typeof input.harness !== "string" ||
          !harnessSchema.safeParse(input.harness).success ||
          input.harness.trim().length === 0)
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Option 'harness' must not be empty.",
          retryable: false,
        });
      }

      const allRepos = input?.allRepos === true;
      const includeClosed = input?.includeClosed === true;
      const resolvedCwd = !allRepos
        ? validateDirectoryCwd(
            options?.cwd,
            input?.cwd,
            "Current working directory no longer exists; provide an explicit 'cwd' or set 'allRepos: true'.",
            false,
          )
        : undefined;

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions.$get(
            {
              query: {
                ...(resolvedCwd !== undefined ? { cwd: resolvedCwd } : {}),
                allRepos: allRepos ? "true" : "false",
                includeClosed: includeClosed ? "true" : "false",
                ...(input?.status !== undefined
                  ? { status: input.status }
                  : {}),
                ...(input?.harness !== undefined
                  ? { harness: input.harness }
                  : {}),
                ...paginationQuery,
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        sessionListResponseSchema,
      );
    },

    async listTurns(
      input: ListTurnsInput,
      callOptions?: RequestCallOptions,
    ): Promise<TurnsPageResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.sessionId, "Session ID");
      const paginationQuery = validatePageQueryInput(input);

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions[":sessionId"].turns.$get(
            {
              param: { sessionId: input.sessionId },
              query: paginationQuery,
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        turnsPageResponseSchema,
      );
    },

    getSessionStatus,

    getTurnStatus,

    async getStatus(
      input: GetStatusInput,
      callOptions?: RequestCallOptions,
    ): Promise<StatusResult> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.id, "Target ID");

      if (input.id.startsWith("trn_")) {
        return await getTurnStatus({ turnId: input.id }, callOptions);
      }

      try {
        return await getSessionStatus({ sessionId: input.id }, callOptions);
      } catch (error) {
        if (!isStarClientError(error) || error.category !== "not_found") {
          throw error;
        }
      }

      try {
        return await getTurnStatus({ turnId: input.id }, callOptions);
      } catch (error) {
        if (isStarClientError(error) && error.category === "not_found") {
          throw new StarClientError({
            category: "not_found",
            code: "TARGET_NOT_FOUND",
            status: 404,
            message: `No session or turn found for '${input.id}'.`,
            retryable: false,
          });
        }
        throw error;
      }
    },

    async getDaemonStatus(
      callOptions?: RequestCallOptions,
    ): Promise<DaemonStatusResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertNotManagedCaller(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      try {
        return await probeDaemonStatus({
          env: effectiveEnv,
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
        });
      } catch (error) {
        throw mapDaemonConnectError(error, callOptions?.signal);
      }
    },

    async startDaemon(
      callOptions?: RequestCallOptions,
    ): Promise<DaemonStatusResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertNotManagedCaller(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      try {
        const connection = await ensureDaemonClient({
          env: effectiveEnv,
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
        });
        return await fetchConnectedDaemonStatus({
          connection,
          env: effectiveEnv,
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
        });
      } catch (error) {
        throw mapDaemonConnectError(error, callOptions?.signal);
      }
    },

    async stopDaemon(
      callOptions?: RequestCallOptions,
    ): Promise<DaemonStopResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertNotManagedCaller(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      try {
        return await stopRunningDaemon({
          env: effectiveEnv,
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
        });
      } catch (error) {
        throw mapDaemonConnectError(error, callOptions?.signal);
      }
    },

    async restartDaemon(
      callOptions?: RequestCallOptions,
    ): Promise<DaemonStatusResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertNotManagedCaller(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      try {
        return await restartDaemonRpc({
          env: effectiveEnv,
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
        });
      } catch (error) {
        throw mapDaemonConnectError(error, callOptions?.signal);
      }
    },

    async configureNode(
      input: NodeSetupInput,
      callOptions?: RequestCallOptions,
    ): Promise<NodeSetupResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertNotManagedCaller(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      return await executeConfigureNode({
        input,
        env: effectiveEnv,
        callOptions,
        mapRpcError: mapDaemonConnectError,
      });
    },

    interrupt: interruptFn,

    async closeSession(
      input: CloseSessionInput,
      callOptions?: RequestCallOptions,
    ): Promise<CloseSessionResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.sessionId, "Session ID");

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions[":sessionId"].close.$post(
            {
              param: { sessionId: input.sessionId },
              json: {
                ...(input.force !== undefined ? { force: input.force } : {}),
                ...(input.keepWorktree !== undefined
                  ? { keepWorktree: input.keepWorktree }
                  : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        closeReceiptSchema,
      );
    },

    async gc(
      input?: GcInput,
      callOptions?: RequestCallOptions,
    ): Promise<GcResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      if (
        input?.idleMs !== undefined &&
        (!Number.isSafeInteger(input.idleMs) || input.idleMs < 0)
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Option 'idleMs' must be a non-negative safe integer.",
          retryable: false,
        });
      }

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.gc.$post(
            {
              json:
                input?.idleMs !== undefined
                  ? { idleWorkerMaxAgeMs: input.idleMs }
                  : {},
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        gcResponseSchema,
      );
    },

    async listToolCalls(
      input: ListToolCallsInput,
      callOptions?: RequestCallOptions,
    ): Promise<ToolsPageResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      const scope = validateExclusiveScopeTarget(input);
      const query = validatePageQueryInput(input);
      const reqOptions =
        callOptions?.signal !== undefined
          ? { init: { signal: callOptions.signal } }
          : undefined;

      return await resolveScopedTargetWithPrefixHint({
        scope,
        fetchBySession: (sessionId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.sessions[":sessionId"].tools.$get(
                { param: { sessionId }, query },
                reqOptions,
              ),
            toolsPageResponseSchema,
          ),
        fetchByTurn: (turnId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.turns[":turnId"].tools.$get(
                { param: { turnId }, query },
                reqOptions,
              ),
            toolsPageResponseSchema,
          ),
      });
    },

    async getToolCall(
      input: GetToolCallInput,
      callOptions?: RequestCallOptions,
    ): Promise<ToolCallDetailResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      const scope = validateExclusiveScopeTarget(input);
      if (
        typeof input.toolCallId !== "string" ||
        input.toolCallId.length === 0
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Tool call ID must be a non-empty string.",
          retryable: false,
        });
      }

      const query = { toolCallId: input.toolCallId };
      const reqOptions =
        callOptions?.signal !== undefined
          ? { init: { signal: callOptions.signal } }
          : undefined;

      // Never fall back to session on TOOL_CALL_NOT_FOUND or TOOL_CALL_TURN_MISMATCH.
      return await resolveScopedTargetWithPrefixHint({
        scope,
        fetchBySession: (sessionId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.sessions[":sessionId"].tool.$get(
                { param: { sessionId }, query },
                reqOptions,
              ),
            toolCallDetailResponseSchema,
          ),
        fetchByTurn: (turnId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.turns[":turnId"].tool.$get(
                { param: { turnId }, query },
                reqOptions,
              ),
            toolCallDetailResponseSchema,
          ),
      });
    },

    async listTranscript(
      input: ListTranscriptInput,
      callOptions?: RequestCallOptions,
    ): Promise<TranscriptPageResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      if (input.id !== undefined && input.sessionId !== undefined) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "CONFLICTING_OPTIONS",
          message: "Cannot combine 'id' and 'sessionId'.",
          retryable: false,
        });
      }
      if (
        input.id === undefined &&
        input.sessionId === undefined &&
        input.turnId === undefined
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Specify 'id', 'sessionId', or 'turnId'.",
          retryable: false,
        });
      }

      const paginationQuery = validatePageQueryInput(input);
      const reqOptions =
        callOptions?.signal !== undefined
          ? { init: { signal: callOptions.signal } }
          : undefined;

      const fetchBySession = (sessionId: string, turnId?: string) =>
        withRpcTransport(
          callOptions?.signal,
          (daemon) =>
            daemon.v1.sessions[":sessionId"].transcript.$get(
              {
                param: { sessionId },
                query: {
                  ...paginationQuery,
                  ...(turnId !== undefined ? { turnId } : {}),
                },
              },
              reqOptions,
            ),
          transcriptPageResponseSchema,
        );
      const fetchByTurn = (turnId: string) =>
        withRpcTransport(
          callOptions?.signal,
          (daemon) =>
            daemon.v1.turns[":turnId"].transcript.$get(
              { param: { turnId }, query: paginationQuery },
              reqOptions,
            ),
          transcriptPageResponseSchema,
        );

      if (input.sessionId !== undefined) {
        validateUrlSafeIdentifier(input.sessionId, "Session ID");
        if (input.turnId !== undefined) {
          validateUrlSafeIdentifier(input.turnId, "Turn ID");
        }
        return await fetchBySession(input.sessionId, input.turnId);
      }

      if (input.id === undefined) {
        validateUrlSafeIdentifier(input.turnId!, "Turn ID");
        return await fetchByTurn(input.turnId!);
      }

      const targetId = input.id;
      validateUrlSafeIdentifier(targetId, "Target ID");
      if (input.turnId === undefined) {
        return await resolveScopedTargetWithPrefixHint({
          scope: { kind: "auto", id: targetId },
          fetchBySession: (sid) => fetchBySession(sid),
          fetchByTurn,
        });
      }

      validateUrlSafeIdentifier(input.turnId, "Turn ID");
      if (targetId.startsWith("trn_")) {
        if (input.turnId !== targetId) {
          throw new StarClientError({
            category: "invalid_argument",
            code: "TARGET_MISMATCH",
            message: `Positional turn '${targetId}' does not match turn '${input.turnId}'.`,
            retryable: false,
          });
        }
        try {
          return await fetchByTurn(targetId);
        } catch (error) {
          if (
            !isStarClientError(error) ||
            error.category !== "not_found" ||
            error.code !== "TURN_NOT_FOUND"
          ) {
            throw error;
          }
        }
        try {
          return await fetchBySession(targetId, input.turnId);
        } catch (error) {
          if (
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "SESSION_NOT_FOUND"
          ) {
            throw new StarClientError({
              category: "not_found",
              code: "TURN_NOT_FOUND",
              status: 404,
              message: `Turn '${targetId}' not found.`,
              retryable: false,
            });
          }
          throw error;
        }
      }

      try {
        return await fetchBySession(targetId, input.turnId);
      } catch (error) {
        if (
          !isStarClientError(error) ||
          error.category !== "not_found" ||
          error.code !== "SESSION_NOT_FOUND" ||
          targetId.startsWith("ses_")
        ) {
          throw error;
        }
      }

      try {
        if (input.turnId === targetId) {
          return await fetchByTurn(targetId);
        }
        await getTurnStatus({ turnId: targetId }, callOptions);
        throw new StarClientError({
          category: "invalid_argument",
          code: "TARGET_MISMATCH",
          message: `Positional turn '${targetId}' does not match turn '${input.turnId}'.`,
          retryable: false,
        });
      } catch (error) {
        if (isStarClientError(error) && error.category === "not_found") {
          throw new StarClientError({
            category: "not_found",
            code: "TARGET_NOT_FOUND",
            status: 404,
            message: `No session or turn found for '${targetId}'.`,
            retryable: false,
          });
        }
        throw error;
      }
    },

    async getTranscriptEntry(
      input: GetTranscriptEntryInput,
      callOptions?: RequestCallOptions,
    ): Promise<TranscriptEntryDetailResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.entryId, "Transcript entry ID");
      if (input.sessionId !== undefined) {
        validateUrlSafeIdentifier(input.sessionId, "Session ID");
      }

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1["transcript-entries"][":entryId"].$get(
            { param: { entryId: input.entryId } },
            {
              ...(input.sessionId !== undefined
                ? { headers: { "x-star-session-id": input.sessionId } }
                : {}),
              ...(callOptions?.signal !== undefined
                ? { init: { signal: callOptions.signal } }
                : {}),
            },
          ),
        transcriptRecordSchema,
      );
    },

    getAttachment,

    async listLedger(
      input: ListLedgerInput,
      callOptions?: RequestCallOptions,
    ): Promise<LedgerPageResponse> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);

      const scope = validateExclusiveScopeTarget(input);
      const query = validatePageQueryInput(input);
      const reqOptions =
        callOptions?.signal !== undefined
          ? { init: { signal: callOptions.signal } }
          : undefined;

      return await resolveScopedTargetWithPrefixHint({
        scope,
        fetchBySession: (sessionId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.sessions[":sessionId"].ledger.$get(
                { param: { sessionId }, query },
                reqOptions,
              ),
            ledgerPageResponseSchema,
          ),
        fetchByTurn: (turnId) =>
          withRpcTransport(
            callOptions?.signal,
            (daemon) =>
              daemon.v1.turns[":turnId"].ledger.$get(
                { param: { turnId }, query },
                reqOptions,
              ),
            ledgerPageResponseSchema,
          ),
      });
    },

    async exportSession(
      input: ExportSessionInput,
      callOptions?: RequestCallOptions,
    ): Promise<ExportSessionResult> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.sessionId, "Session ID");

      try {
        validateExportDirectoryDestination(input.outputDir, options?.cwd);
      } catch (error) {
        throw mapDeliveryError(error, callOptions?.signal);
      }

      const response = await fetchRaw(callOptions?.signal, (daemon) =>
        daemon.v1.sessions[":sessionId"].export.jsonl.$get(
          { param: { sessionId: input.sessionId } },
          callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : undefined,
        ),
      );

      if (response.status !== 200) {
        throw await readHttpError(response, callOptions?.signal);
      }

      if (callOptions?.signal?.aborted) {
        await cancelUnlockedBody(response.body);
        throw createAbortedError(callOptions.signal.reason);
      }

      const mediaType = response.headers
        .get("content-type")
        ?.split(";")[0]
        ?.trim()
        .toLowerCase();
      if (
        mediaType !== "application/x-ndjson" &&
        mediaType !== "application/ndjson" &&
        mediaType !== "application/jsonl"
      ) {
        await cancelUnlockedBody(response.body);
        const contentTypeDetail =
          mediaType !== undefined && mediaType.length > 0
            ? `unexpected Content-Type '${mediaType}'`
            : "missing Content-Type";
        throw new StarClientError({
          category: "invalid_response",
          code: "INVALID_RESPONSE",
          status: response.status,
          message: `Local daemon returned ${contentTypeDetail} for NDJSON session export.`,
          retryable: false,
        });
      }

      if (response.body === null) {
        throw new StarClientError({
          category: "invalid_response",
          code: "INVALID_RESPONSE",
          status: response.status,
          message:
            "Local daemon export endpoint returned an empty response body.",
          retryable: false,
        });
      }

      try {
        const delivered = await deliverExportBundleToDirectory({
          stream: response.body,
          outputDir: input.outputDir,
          ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
          ...(input.strict !== undefined ? { strict: input.strict } : {}),
          ...(callOptions?.signal !== undefined
            ? { signal: callOptions.signal }
            : {}),
          fetchAttachment: async (att, signal) => {
            const opened = await openAttachmentStream(
              { attachmentId: att.attachmentId, sessionId: att.sessionId },
              signal,
            );
            return {
              bytes: opened.body ?? new Uint8Array(0),
              ...(opened.declaredByteSize !== undefined
                ? { byteLength: opened.declaredByteSize }
                : {}),
              ...(opened.headerSha256 !== undefined
                ? { sha256: opened.headerSha256 }
                : {}),
            };
          },
        });

        return {
          sessionId: input.sessionId,
          ...delivered,
        };
      } catch (error) {
        throw mapDeliveryError(error, callOptions?.signal);
      }
    },

    async createSession(
      input: CreateSessionInput,
      callOptions?: RequestCallOptions,
    ): Promise<CreateSessionResult> {
      const effectiveEnv = resolveEffectiveEnv();
      assertManagedCallerRoutable(effectiveEnv);
      assertNotAborted(callOptions?.signal);
      validateDispatchTargetInput(input);
      validateArchiveDispatchOptions(input);
      const allowNestedDispatch = validateOptionalBoolean(
        input.allowNestedDispatch,
        "allowNestedDispatch",
      );
      const requestId = validateOptionalRequestId(input.requestId);
      const resolvedCwd = resolveCallerCwd(
        options?.cwd,
        input.cwd,
        "Current working directory no longer exists; provide an explicit 'cwd'.",
      );
      const callerArchiveIntent = buildCallerArchiveIntent(effectiveEnv);

      const data = await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions.$post(
            {
              json: {
                harness: input.harness,
                model: input.model,
                ...(input.effort !== undefined ? { effort: input.effort } : {}),
                workspace: input.workspace,
                cwd: resolvedCwd,
                ...(allowNestedDispatch !== undefined
                  ? { allowNestedDispatch }
                  : {}),
                ...(requestId !== undefined ? { requestId } : {}),
                callerArchiveIntent,
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        createSessionResponseSchema,
        [200, 201],
      );
      return {
        session: data.session,
        reused: data.reused ?? data.idempotentReplay,
        ...(data.archiveNotice !== undefined
          ? { archiveNotice: data.archiveNotice }
          : {}),
      };
    },

    sendTurn: sendTurnFn,

    async sendTurnAndWait(
      input: SendTurnAndWaitInput,
      callOptions?: DispatchAndWaitCallOptions,
    ): Promise<SendTurnAndWaitResult> {
      return await dispatchAndWait(
        input,
        (acceptOptions) => sendTurnFn(input, acceptOptions),
        callOptions,
      );
    },

    invoke: invokeFn,

    async invokeAndWait(
      input: InvokeAndWaitInput,
      callOptions?: DispatchAndWaitCallOptions,
    ): Promise<InvokeAndWaitResult> {
      return await dispatchAndWait(
        input,
        (acceptOptions) => invokeFn(input, acceptOptions),
        callOptions,
      );
    },

    waitForTurns: waitForTurnsFn,

    subscribeMilestones(
      input: SubscribeMilestonesInput,
      callOptions?: RequestCallOptions,
    ): AsyncIterable<MilestoneStreamFrame> {
      assertManagedCallerRoutable(resolveEffectiveEnv());
      validateMilestoneSubscriptionInput(input);

      const iterate = async function* (): AsyncGenerator<
        MilestoneStreamFrame,
        void,
        void
      > {
        const signal = callOptions?.signal;
        assertManagedCallerRoutable(resolveEffectiveEnv());
        assertNotAborted(signal);

        const follow = input.follow === true;
        const baseQuery = {
          ...(input.tail !== undefined ? { tail: String(input.tail) } : {}),
          ...(input.afterSeq !== undefined
            ? { afterSeq: String(input.afterSeq) }
            : {}),
          follow: follow ? ("true" as const) : ("false" as const),
        };
        const reqOptions =
          signal !== undefined ? { init: { signal } } : undefined;

        let response: Response;
        if (input.sessionId !== undefined) {
          const sessionId = input.sessionId;
          const turnId = input.turnId;
          response = await fetchRaw(signal, (daemon) =>
            daemon.v1.sessions[":sessionId"].milestones.$get(
              {
                param: { sessionId },
                query: {
                  ...baseQuery,
                  ...(turnId !== undefined ? { turnId } : {}),
                },
              },
              reqOptions,
            ),
          );
        } else if (input.turnId !== undefined) {
          const turnId = input.turnId;
          response = await fetchRaw(signal, (daemon) =>
            daemon.v1.turns[":turnId"].milestones.$get(
              { param: { turnId }, query: baseQuery },
              reqOptions,
            ),
          );
        } else {
          const targetId = input.id;
          const fetchTurnMilestones = () =>
            fetchRaw(signal, (daemon) =>
              daemon.v1.turns[":turnId"].milestones.$get(
                { param: { turnId: targetId }, query: baseQuery },
                reqOptions,
              ),
            );
          const fetchSessionMilestones = () =>
            fetchRaw(signal, (daemon) =>
              daemon.v1.sessions[":sessionId"].milestones.$get(
                { param: { sessionId: targetId }, query: baseQuery },
                reqOptions,
              ),
            );
          const queryWithFallback = async (queryOpts: {
            readonly primary: () => Promise<Response>;
            readonly fallback: () => Promise<Response>;
            readonly fallbackOnCode: "TURN_NOT_FOUND" | "SESSION_NOT_FOUND";
          }): Promise<Response> => {
            const firstResponse = await queryOpts.primary();
            if (firstResponse.status !== 404) {
              return firstResponse;
            }
            const firstErr = await readHttpError(firstResponse, signal);
            if (firstErr.code !== queryOpts.fallbackOnCode) {
              throw firstErr;
            }
            const secondResponse = await queryOpts.fallback();
            if (secondResponse.status !== 404) {
              return secondResponse;
            }
            const secondErr = await readHttpError(secondResponse, signal);
            if (
              secondErr.code === "TURN_NOT_FOUND" ||
              secondErr.code === "SESSION_NOT_FOUND"
            ) {
              throw new StarClientError({
                category: "not_found",
                code: "TARGET_NOT_FOUND",
                status: 404,
                message: `No session or turn found for '${targetId}'.`,
                retryable: false,
              });
            }
            throw secondErr;
          };

          response = targetId.startsWith("trn_")
            ? await queryWithFallback({
                primary: fetchTurnMilestones,
                fallback: fetchSessionMilestones,
                fallbackOnCode: "TURN_NOT_FOUND",
              })
            : await queryWithFallback({
                primary: fetchSessionMilestones,
                fallback: fetchTurnMilestones,
                fallbackOnCode: "SESSION_NOT_FOUND",
              });
        }

        if (response.status !== 200) {
          throw await readHttpError(response, signal);
        }

        if (!follow) {
          const data = await parseJsonContractResponse(
            response,
            milestonesListResponseSchema,
            signal,
          );
          for (const event of data.items) {
            assertNotAborted(signal);
            yield { kind: "milestone", event };
          }
          return;
        }

        const contentType =
          response.headers.get("content-type")?.toLowerCase() ?? "";
        if (
          response.body === null ||
          !contentType.includes("text/event-stream")
        ) {
          await response.body?.cancel().catch(() => {});
          throw new StarClientError({
            category: "invalid_response",
            code: "INVALID_STREAM_RESPONSE",
            status: response.status,
            message:
              "Daemon returned a non-SSE response for live milestone subscription.",
            retryable: false,
          });
        }

        try {
          for await (const rawFrame of parseSseStream(response.body, signal)) {
            const parsed = parseMilestoneSseFrame(rawFrame, response.status);
            if (parsed !== undefined) {
              yield parsed;
            }
          }
          assertNotAborted(signal);
        } catch (error) {
          if (isStarClientError(error)) {
            throw error;
          }
          if (isAbortError(error, signal)) {
            throw createAbortedError(signal?.reason ?? error);
          }
          throw new StarClientError({
            category: "transport_failed",
            code: "DAEMON_TRANSPORT_FAILED",
            message: `Milestone stream connection failed: ${error instanceof Error ? error.message : String(error)}`,
            cause: error,
            retryable: true,
          });
        }
      };

      return iterate();
    },
  };
}
