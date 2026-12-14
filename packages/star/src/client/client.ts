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

import { ensureDaemonClient } from "../rpc/ensure-daemon.ts";
import { isStarClientError, StarClientError } from "./errors.ts";
import type {
  CloseSessionInput,
  CloseSessionResponse,
  CreateSessionInput,
  CreateSessionResult,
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
  RequestCallOptions,
  SendTurnInput,
  SendTurnResult,
  SessionStatusResponse,
  StarClient,
  StarClientOptions,
  StatusResult,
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
    const { code, message, existingSessionId, existingTurnId } = daemonErr.data;
    const details =
      existingSessionId !== undefined || existingTurnId !== undefined
        ? {
            ...(existingSessionId !== undefined ? { existingSessionId } : {}),
            ...(existingTurnId !== undefined ? { existingTurnId } : {}),
          }
        : undefined;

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
    if (response.status === 422 && code === "INVALID_HUB_URL") {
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
      code === "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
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
    allowedStatuses: readonly number[] = [200],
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
  };
}
