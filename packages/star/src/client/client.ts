import { createHash } from "node:crypto";
import path from "node:path";

import {
  agentSessionSummaryStatusSchema,
  daemonErrorBodySchema,
  isManagedSubagentEnv,
  sessionLedgerResponseSchema,
  sessionListResponseSchema,
  sessionStatusResponseSchema,
  sessionTranscriptResponseSchema,
  transcriptRecordSchema,
  turnStatusResponseSchema,
  urlSafeIdSchema,
  validationErrorBodySchema,
} from "@star/protocol";
import type { z } from "zod";

import { ensureDaemonClient } from "../rpc/ensure-daemon.ts";
import {
  AttachmentDeliveryError,
  deliverSingleAttachmentToFile,
  validateAttachmentOutputPath,
} from "../shared/atomic-file.ts";
import { isStarClientError, StarClientError } from "./errors.ts";
import type {
  AttachmentDeliveryResult,
  GetAttachmentInput,
  GetSessionLedgerInput,
  GetSessionStatusInput,
  GetSessionTranscriptInput,
  GetStatusInput,
  GetTranscriptEntryInput,
  GetTranscriptInput,
  GetTurnStatusInput,
  ListSessionsInput,
  ListSessionsResponse,
  RequestCallOptions,
  SessionLedgerResponse,
  SessionStatusResponse,
  SessionTranscriptIndexResponse,
  StarClient,
  StarClientOptions,
  StatusResult,
  TranscriptEntryDetailResponse,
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

function resolveListSessionsCwd(
  baseCwdOption: string | undefined,
  inputCwd: string | undefined,
): string {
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
        message:
          "Current working directory no longer exists; provide an explicit 'cwd' or set 'allRepos: true'.",
        cause: error,
        retryable: false,
      });
    }
    throw error;
  }
}

async function readHttpError(response: Response): Promise<StarClientError> {
  const rawText = await response.text();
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
    const {
      code,
      message,
      existingSessionId,
      existingTurnId,
      sessionId,
      turnId,
      reason,
      attachment,
    } = daemonErr.data;
    const rawDetails: Record<string, unknown> = {
      ...(existingSessionId !== undefined ? { existingSessionId } : {}),
      ...(existingTurnId !== undefined ? { existingTurnId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(attachment !== undefined ? { attachment } : {}),
    };
    const details = Object.keys(rawDetails).length > 0 ? rawDetails : undefined;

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
      (response.status === 422 && code === "INVALID_CWD")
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
): Promise<T> {
  if (response.status !== 200) {
    throw await readHttpError(response);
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

  const parsed = schema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new StarClientError({
      category: "invalid_response",
      code: "INVALID_RESPONSE_SCHEMA",
      status: response.status,
      message: "Daemon response did not match the expected contract schema.",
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
      if (isStarClientError(error)) {
        throw error;
      }
      if (isAbortError(error, signal)) {
        throw createAbortedError(signal?.reason ?? error);
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("STAR_SOCKET_PATH exceeds")) {
        throw new StarClientError({
          category: "invalid_argument",
          code: "INVALID_SOCKET_PATH",
          message,
          cause: error,
          retryable: false,
        });
      }
      throw new StarClientError({
        category: "transport_failed",
        code: "DAEMON_CONNECT_FAILED",
        message,
        cause: error,
        retryable: true,
      });
    }
  };

  const withRpcTransport = async <T>(
    signal: AbortSignal | undefined,
    fn: (daemon: Awaited<ReturnType<typeof connect>>) => Promise<Response>,
    schema: z.ZodType<T>,
  ): Promise<T> => {
    const daemon = await connect(signal);
    let response: Response;
    try {
      response = await fn(daemon);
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
    return await parseJsonContractResponse(response, schema, signal);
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

  const mapDeliveryError = (
    error: unknown,
    signal?: AbortSignal,
  ): StarClientError => {
    if (isStarClientError(error)) {
      return error;
    }
    if (error instanceof AttachmentDeliveryError) {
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
  };

  const getSessionTranscript = async (
    input: GetSessionTranscriptInput,
    callOptions?: RequestCallOptions,
  ): Promise<SessionTranscriptIndexResponse> => {
    assertNotManagedCaller(resolveEffectiveEnv());
    assertNotAborted(callOptions?.signal);
    validateUrlSafeIdentifier(input.sessionId, "Session ID");
    if (input.turnId !== undefined) {
      validateUrlSafeIdentifier(input.turnId, "Turn ID");
    }

    return await withRpcTransport(
      callOptions?.signal,
      (daemon) =>
        daemon.v1.sessions[":sessionId"].transcript.$get(
          {
            param: { sessionId: input.sessionId },
            query: input.turnId !== undefined ? { turnId: input.turnId } : {},
          },
          callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : undefined,
        ),
      sessionTranscriptResponseSchema,
    );
  };

  const getAttachment = (async (
    input: GetAttachmentInput,
    callOptions?: RequestCallOptions,
  ): Promise<AttachmentDeliveryResult> => {
    assertNotManagedCaller(resolveEffectiveEnv());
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

    const daemon = await connect(callOptions?.signal);
    let response: Response;
    try {
      response = await daemon.v1.attachments[":attachmentId"].$get(
        { param: { attachmentId: input.attachmentId } },
        {
          ...(input.sessionId !== undefined
            ? { headers: { "x-star-session-id": input.sessionId } }
            : {}),
          ...(callOptions?.signal !== undefined
            ? { init: { signal: callOptions.signal } }
            : {}),
        },
      );
    } catch (error) {
      if (isStarClientError(error)) {
        throw error;
      }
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

    if (response.status !== 200) {
      throw await readHttpError(response);
    }
    if (callOptions?.signal?.aborted) {
      await response.body?.cancel().catch(() => {});
      throw createAbortedError(callOptions.signal.reason);
    }

    const contentLengthRaw = response.headers.get("content-length")?.trim();
    let declaredByteSize: number | undefined;
    if (contentLengthRaw !== undefined && contentLengthRaw.length > 0) {
      if (!/^\d+$/u.test(contentLengthRaw)) {
        await response.body?.cancel().catch(() => {});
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

    const headerSha256 = response.headers
      .get("x-content-sha256")
      ?.trim()
      .toLowerCase();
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
        throw mapDeliveryError(error, callOptions?.signal);
      }
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const hash = createHash("sha256");

    if (response.body !== null) {
      const reader = response.body.getReader();
      try {
        while (true) {
          if (callOptions?.signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw createAbortedError(callOptions.signal.reason);
          }
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            await reader.cancel().catch(() => {});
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
            break;
          }
          if (chunk.value !== undefined && chunk.value.byteLength > 0) {
            hash.update(chunk.value);
            chunks.push(chunk.value);
            totalBytes += chunk.value.byteLength;
          }
        }
      } finally {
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
  }) as StarClient["getAttachment"];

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
        ? resolveListSessionsCwd(options?.cwd, input?.cwd)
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

    getSessionTranscript,

    async getTranscript(
      input: GetTranscriptInput,
      callOptions?: RequestCallOptions,
    ): Promise<SessionTranscriptIndexResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.id, "Target ID");
      if (input.turnId !== undefined) {
        validateUrlSafeIdentifier(input.turnId, "Turn ID");
      }

      if (input.id.startsWith("trn_")) {
        if (input.turnId !== undefined && input.turnId !== input.id) {
          throw new StarClientError({
            category: "invalid_argument",
            code: "TARGET_MISMATCH",
            message: `Positional turn '${input.id}' does not match turn '${input.turnId}'.`,
            retryable: false,
          });
        }
        const turnStatus = await getTurnStatus(
          { turnId: input.id },
          callOptions,
        );
        return await getSessionTranscript(
          {
            sessionId: turnStatus.session.sessionId,
            turnId: input.id,
          },
          callOptions,
        );
      }

      try {
        return await getSessionTranscript(
          {
            sessionId: input.id,
            ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
          },
          callOptions,
        );
      } catch (error) {
        if (
          !isStarClientError(error) ||
          error.category !== "not_found" ||
          error.code !== "SESSION_NOT_FOUND" ||
          input.id.startsWith("ses_")
        ) {
          throw error;
        }
      }

      try {
        const turnStatus = await getTurnStatus(
          { turnId: input.id },
          callOptions,
        );
        if (input.turnId !== undefined && input.turnId !== input.id) {
          throw new StarClientError({
            category: "invalid_argument",
            code: "TARGET_MISMATCH",
            message: `Positional turn '${input.id}' does not match turn '${input.turnId}'.`,
            retryable: false,
          });
        }
        return await getSessionTranscript(
          {
            sessionId: turnStatus.session.sessionId,
            turnId: input.id,
          },
          callOptions,
        );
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

    async getTranscriptEntry(
      input: GetTranscriptEntryInput,
      callOptions?: RequestCallOptions,
    ): Promise<TranscriptEntryDetailResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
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

    async getSessionLedger(
      input: GetSessionLedgerInput,
      callOptions?: RequestCallOptions,
    ): Promise<SessionLedgerResponse> {
      assertNotManagedCaller(resolveEffectiveEnv());
      assertNotAborted(callOptions?.signal);
      validateUrlSafeIdentifier(input.sessionId, "Session ID");

      return await withRpcTransport(
        callOptions?.signal,
        (daemon) =>
          daemon.v1.sessions[":sessionId"].ledger.$get(
            { param: { sessionId: input.sessionId } },
            callOptions?.signal !== undefined
              ? { init: { signal: callOptions.signal } }
              : undefined,
          ),
        sessionLedgerResponseSchema,
      );
    },
  };
}
