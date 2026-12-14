import path from "node:path";

import {
  agentSessionSummaryStatusSchema,
  closeReceiptSchema,
  createSessionResponseSchema,
  daemonErrorBodySchema,
  effortSchema,
  gcResponseSchema,
  harnessSchema,
  interruptResponseSchema,
  invokeResponseSchema,
  isManagedSubagentEnv,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  milestoneControlEventSchema,
  milestoneEventSchema,
  milestonesListResponseSchema,
  modelSchema,
  requestIdSchema,
  sendTurnResponseSchema,
  sessionListResponseSchema,
  sessionStatusResponseSchema,
  turnStatusResponseSchema,
  urlSafeIdSchema,
  validationErrorBodySchema,
  workspaceModeSchema,
} from "@star/protocol";
import type { z } from "zod";

import {
  DaemonRpcError,
  ensureDaemonClient,
  fetchConnectedDaemonStatus,
  probeDaemonStatus,
} from "../rpc/ensure-daemon.ts";
import { parseSseStream } from "../rpc/sse.ts";
import { executeConfigureNode } from "./configure-node.ts";
import { isStarClientError, StarClientError } from "./errors.ts";
import type {
  CloseSessionInput,
  CloseSessionResponse,
  CreateSessionInput,
  CreateSessionResult,
  DaemonStatusResult,
  GcInput,
  GcResponse,
  GetSessionStatusInput,
  GetStatusInput,
  GetTurnStatusInput,
  InterruptInput,
  InterruptResponse,
  InvokeInput,
  InvokeResult,
  ListSessionsInput,
  ListSessionsResponse,
  MilestoneStreamFrame,
  NodeSetupInput,
  NodeSetupResult,
  RequestCallOptions,
  SendTurnInput,
  SendTurnResult,
  SessionStatusResponse,
  StarClient,
  StarClientOptions,
  StatusResult,
  SubscribeMilestonesInput,
  TurnStatusResponse,
} from "./types.ts";

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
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

function assertNotManagedCaller(
  env: Readonly<Record<string, string | undefined>>,
): void {
  if (isManagedSubagentEnv(env)) {
    throw new StarClientError({
      category: "managed_forbidden",
      code: "MANAGED_RECURSION_FORBIDDEN",
      message:
        "Managed sub-agents (STAR_MANAGED=1) are forbidden from invoking the star client.",
      retryable: false,
    });
  }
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

function extractDaemonErrorDetails(
  daemonErr: z.output<typeof daemonErrorBodySchema>,
): Readonly<Record<string, unknown>> | undefined {
  const { existingSessionId, existingTurnId } = daemonErr;
  if (existingSessionId === undefined && existingTurnId === undefined) {
    return undefined;
  }
  return {
    ...(existingSessionId !== undefined ? { existingSessionId } : {}),
    ...(existingTurnId !== undefined ? { existingTurnId } : {}),
  };
}

async function readHttpError(
  response: Response,
  signal?: AbortSignal,
): Promise<StarClientError> {
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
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
        code === "NODE_CONFIG_CORRUPT" ||
        code === "NODE_CONFIG_MISSING" ||
        code === "UNAPPLIED_NODE_CONFIG" ||
        code === "ARCHIVE_DESTINATION_CONFLICT" ||
        code === "INCOMPLETE_HUB_ENV_PAIR" ||
        code === "HUB_READ_TOKEN_CANNOT_ARCHIVE")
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
    if (
      options?.stateDir === undefined &&
      options?.worktreesDir === undefined &&
      options?.socketPath === undefined
    ) {
      return base;
    }
    return {
      ...base,
      ...(options.stateDir !== undefined
        ? { STAR_STATE_DIR: options.stateDir }
        : {}),
      ...(options.worktreesDir !== undefined
        ? { STAR_WORKTREES_DIR: options.worktreesDir }
        : {}),
      ...(options.socketPath !== undefined
        ? { STAR_SOCKET_PATH: options.socketPath }
        : {}),
    };
  };

  assertNotManagedCaller(resolveEffectiveEnv());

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
    assertNotManagedCaller(effectiveEnv);
    assertNotAborted(signal);
    try {
      const connection = await ensureDaemonClient({
        env: effectiveEnv,
        ...(signal !== undefined ? { signal } : {}),
      });
      return connection.client;
    } catch (error) {
      throw mapDaemonConnectError(error, signal);
    }
  };

  const fetchRaw = async (
    signal: AbortSignal | undefined,
    fn: (daemon: Awaited<ReturnType<typeof connect>>) => Promise<Response>,
  ): Promise<Response> => {
    const daemon = await connect(signal);
    try {
      return await fn(daemon);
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
        message: `Local daemon IPC request failed: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
        retryable: true,
      });
    }
  };

  const withRpcTransport = async <T>(
    signal: AbortSignal | undefined,
    fn: (daemon: Awaited<ReturnType<typeof connect>>) => Promise<Response>,
    schema: z.ZodType<T>,
    allowedStatuses: readonly number[] = [200],
  ): Promise<T> => {
    const response = await fetchRaw(signal, fn);
    return await parseJsonContractResponse(
      response,
      schema,
      signal,
      allowedStatuses,
    );
  };

  const getSessionStatus = async (
    input: GetSessionStatusInput,
    callOptions?: RequestCallOptions,
  ): Promise<SessionStatusResponse> => {
    assertNotManagedCaller(resolveEffectiveEnv());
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
    assertNotManagedCaller(resolveEffectiveEnv());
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

  return {
    async listSessions(
      input?: ListSessionsInput,
      callOptions?: RequestCallOptions,
    ): Promise<ListSessionsResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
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
      if (
        input?.limit !== undefined &&
        (!Number.isInteger(input.limit) ||
          input.limit < 1 ||
          input.limit > 1000)
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Option 'limit' must be an integer between 1 and 1000.",
          retryable: false,
        });
      }
      if (input?.cursor !== undefined && input.cursor.trim().length === 0) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: "Option 'cursor' must not be empty.",
          retryable: false,
        });
      }
      if (
        input?.status !== undefined &&
        !agentSessionSummaryStatusSchema.safeParse(input.status).success
      ) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_ARGUMENT",
          message: `Invalid session status filter '${String(input.status)}'.`,
          retryable: false,
        });
      }
      if (input?.harness !== undefined && input.harness.trim().length === 0) {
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
        ? resolveCallerCwd(
            options?.cwd,
            input?.cwd,
            "Current working directory no longer exists; provide an explicit 'cwd' or set 'allRepos: true'.",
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
                ...(input?.limit !== undefined
                  ? { limit: String(input.limit) }
                  : {}),
                ...(input?.cursor !== undefined
                  ? { cursor: input.cursor }
                  : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        sessionListResponseSchema,
      );
    },

    getSessionStatus,

    getTurnStatus,

    async getStatus(
      input: GetStatusInput,
      callOptions?: RequestCallOptions,
    ): Promise<StatusResult> {
      assertNotManagedCaller(resolveEffectiveEnv());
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

    async interrupt(
      input: InterruptInput,
      callOptions?: RequestCallOptions,
    ): Promise<InterruptResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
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
    },

    async closeSession(
      input: CloseSessionInput,
      callOptions?: RequestCallOptions,
    ): Promise<CloseSessionResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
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
      assertNotManagedCaller(resolveEffectiveEnv());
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

    async createSession(
      input: CreateSessionInput,
      callOptions?: RequestCallOptions,
    ): Promise<CreateSessionResult> {
      assertNotManagedCaller(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateDispatchTargetInput(input);
      const requestId = validateOptionalRequestId(input.requestId);
      const resolvedCwd = resolveCallerCwd(
        options?.cwd,
        input.cwd,
        "Current working directory no longer exists; provide an explicit 'cwd'.",
      );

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
                ...(requestId !== undefined ? { requestId } : {}),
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
      };
    },

    async sendTurn(
      input: SendTurnInput,
      callOptions?: RequestCallOptions,
    ): Promise<SendTurnResult> {
      assertNotManagedCaller(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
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
      validateUrlSafeIdentifier(input.sessionId, "Session ID");
      const prompt = validateNonEmptyPrompt(input.prompt);
      const requestId = validateOptionalRequestId(input.requestId);

      const data = await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions[":sessionId"].turns.$post(
            {
              param: { sessionId: input.sessionId },
              json: {
                prompt,
                ...(requestId !== undefined ? { requestId } : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        sendTurnResponseSchema,
        [200, 201],
      );
      return {
        session: data.session,
        turn: data.turn,
        reused: data.reused ?? data.idempotentReplay,
      };
    },

    async invoke(
      input: InvokeInput,
      callOptions?: RequestCallOptions,
    ): Promise<InvokeResult> {
      assertNotManagedCaller(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateDispatchTargetInput(input);
      const prompt = validateNonEmptyPrompt(input.prompt);
      const requestId = validateOptionalRequestId(input.requestId);
      const resolvedCwd = resolveCallerCwd(
        options?.cwd,
        input.cwd,
        "Current working directory no longer exists; provide an explicit 'cwd'.",
      );

      const data = await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions.invoke.$post(
            {
              json: {
                harness: input.harness,
                model: input.model,
                ...(input.effort !== undefined ? { effort: input.effort } : {}),
                workspace: input.workspace,
                cwd: resolvedCwd,
                prompt,
                ...(requestId !== undefined ? { requestId } : {}),
              },
            },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        invokeResponseSchema,
        [200, 201],
      );
      return {
        session: data.session,
        turn: data.turn,
        reused: data.reused ?? data.idempotentReplay,
      };
    },

    subscribeMilestones(
      input: SubscribeMilestonesInput,
      callOptions?: RequestCallOptions,
    ): AsyncIterable<MilestoneStreamFrame> {
      assertNotManagedCaller(resolveEffectiveEnv());
      validateMilestoneSubscriptionInput(input);

      const iterate = async function* (): AsyncGenerator<
        MilestoneStreamFrame,
        void,
        void
      > {
        const signal = callOptions?.signal;
        assertNotManagedCaller(resolveEffectiveEnv());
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
          if (targetId.startsWith("trn_")) {
            response = await fetchRaw(signal, (daemon) =>
              daemon.v1.turns[":turnId"].milestones.$get(
                { param: { turnId: targetId }, query: baseQuery },
                reqOptions,
              ),
            );
          } else {
            response = await fetchRaw(signal, (daemon) =>
              daemon.v1.sessions[":sessionId"].milestones.$get(
                { param: { sessionId: targetId }, query: baseQuery },
                reqOptions,
              ),
            );
            if (response.status === 404) {
              await response.body?.cancel().catch(() => {});
              response = await fetchRaw(signal, (daemon) =>
                daemon.v1.turns[":turnId"].milestones.$get(
                  { param: { turnId: targetId }, query: baseQuery },
                  reqOptions,
                ),
              );
              if (response.status === 404) {
                await response.body?.cancel().catch(() => {});
                throw new StarClientError({
                  category: "not_found",
                  code: "TARGET_NOT_FOUND",
                  status: 404,
                  message: `No session or turn found for '${targetId}'.`,
                  retryable: false,
                });
              }
            }
          }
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
