import path from "node:path";

import {
  transcriptAttachmentRefSchema,
  type AgentSession,
  type ArchiveMode,
  type DaemonDiagnostics,
  type DaemonStatusResult,
  type GcResponse,
  type InterruptResponse,
  type QuotaResponse,
  type RawCatalog,
  type SessionArchiveSyncStatus,
  type SessionLedgerResponse,
  type SessionStatusResponse,
  type SessionTranscriptResponse,
  type TranscriptAttachmentRef,
  type TranscriptRecord,
  type Turn,
  type TurnStatusResponse,
  type WaitResponse,
  type WorktreeRetentionReason,
} from "@star/protocol";

import {
  createStarClient,
  isStarClientError,
  StarClientError,
  type MilestoneStreamFrame,
  type NodeSetupResult,
  type StarClientErrorCategory,
} from "../client/index.ts";
import { ensureDaemonClient, type DaemonClient } from "../rpc/ensure-daemon.ts";
import { parseIngestTokenFromStdin } from "../shared/node-config.ts";

export type StarCliDependencies = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | AsyncIterable<string | Uint8Array>;
  readonly signal?: AbortSignal;
  readonly settleSignal?: AbortSignal;
  readonly waitTimeoutMs?: number;
};

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return false;
}

async function fetchLatestSession(
  client: DaemonClient,
  sessionId: string,
  fallbackSession: AgentSession,
): Promise<AgentSession> {
  const res = await client.v1.sessions[":sessionId"].$get({
    param: { sessionId },
  });
  return res.status === 200 ? (await res.json()).session : fallbackSession;
}

async function waitForTurnSettlement(options: {
  readonly client: DaemonClient;
  readonly turnId: string;
  readonly fallbackTurn: Turn;
  readonly pollTimeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<
  | { readonly kind: "settled"; readonly turn: Turn }
  | { readonly kind: "aborted" }
> {
  const timeoutMs = Math.min(
    Math.max(Math.trunc(options.pollTimeoutMs), 1),
    300_000,
  );
  while (true) {
    if (options.signal?.aborted) {
      return { kind: "aborted" };
    }
    try {
      const waitRes = await options.client.v1.turns.wait.$post(
        {
          json: {
            targets: [options.turnId],
            mode: "all",
            timeoutMs,
          },
        },
        options.signal !== undefined
          ? { init: { signal: options.signal } }
          : undefined,
      );
      if (waitRes.status !== 200) {
        const turnRes = await options.client.v1.turns[":turnId"].$get({
          param: { turnId: options.turnId },
        });
        if (turnRes.status === 200) {
          return { kind: "settled", turn: (await turnRes.json()).turn };
        }
        return { kind: "settled", turn: options.fallbackTurn };
      }

      const waited = await waitRes.json();
      const latestTurn = waited.turns[0] ?? options.fallbackTurn;
      if (waited.satisfied || waited.unknownTurnIds.length > 0) {
        return { kind: "settled", turn: latestTurn };
      }
      if (latestTurn.status !== "running" && latestTurn.status !== "stopping") {
        return { kind: "settled", turn: latestTurn };
      }
    } catch (error) {
      if (isAbortError(error) || options.signal?.aborted) {
        return { kind: "aborted" };
      }
      throw error;
    }
  }
}

export async function connectDaemon(
  deps: StarCliDependencies,
): Promise<DaemonClient> {
  const { client } = await ensureDaemonClient({ env: deps.env });
  return client;
}

export async function fetchModelsCatalog(
  deps: StarCliDependencies,
  input: { readonly cwd?: string | undefined; readonly refresh: boolean },
): Promise<
  RawCatalog & {
    readonly archiveMode: ArchiveMode;
    readonly archiveHubUrl?: string;
    readonly archiveConfigError?: string;
  }
> {
  const client = await connectDaemon(deps);
  const resolvedCwd = path.resolve(deps.cwd, input.cwd ?? ".");
  const res = await client.v1.models.$get({
    query: {
      cwd: resolvedCwd,
      refresh: input.refresh ? "true" : "false",
    },
  });
  return await res.json();
}

export type RejectionResult = {
  readonly kind: "rejected";
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly existingSessionId?: string;
  readonly existingTurnId?: string;
};

function mapClientErrorToRejection(error: StarClientError): RejectionResult {
  const statusCode =
    error.status ??
    (error.category === "managed_forbidden"
      ? 403
      : error.category === "not_found"
        ? 404
        : error.category === "state_conflict" ||
            error.category === "node_conflict"
          ? 409
          : 422);
  const existingSessionId =
    typeof error.details?.existingSessionId === "string"
      ? error.details.existingSessionId
      : undefined;
  const existingTurnId =
    typeof error.details?.existingTurnId === "string"
      ? error.details.existingTurnId
      : undefined;
  return {
    kind: "rejected",
    statusCode,
    code: error.code,
    message: error.message,
    ...(existingSessionId !== undefined ? { existingSessionId } : {}),
    ...(existingTurnId !== undefined ? { existingTurnId } : {}),
  };
}

async function awaitDispatchedTurn(options: {
  readonly deps: StarCliDependencies;
  readonly client: DaemonClient;
  readonly session: AgentSession;
  readonly turn: Turn;
  readonly idempotentReplay: boolean;
  readonly detach: boolean;
}): Promise<InvokeCommandResult> {
  const { deps, client, session, turn, idempotentReplay, detach } = options;
  if (detach) {
    return {
      kind: "accepted_detached",
      session,
      turn,
      idempotentReplay,
    };
  }

  const firstWait = await waitForTurnSettlement({
    client,
    turnId: turn.turnId,
    fallbackTurn: turn,
    pollTimeoutMs: deps.waitTimeoutMs ?? 120_000,
    signal: deps.signal,
  });

  if (firstWait.kind === "settled") {
    const latestSession = await fetchLatestSession(
      client,
      session.sessionId,
      session,
    );
    if (firstWait.turn.status === "completed") {
      return {
        kind: "completed",
        session: latestSession,
        turn: firstWait.turn,
        idempotentReplay,
      };
    }
    return {
      kind: "turn_not_completed",
      session: latestSession,
      turn: firstWait.turn,
    };
  }

  // Only explicit AbortSignal (SIGINT/SIGTERM) interrupts this exact turnId.
  await client.v1.turns[":turnId"].interrupt.$post({
    param: { turnId: turn.turnId },
  });
  const settleWait = await waitForTurnSettlement({
    client,
    turnId: turn.turnId,
    fallbackTurn: turn,
    pollTimeoutMs: deps.waitTimeoutMs ?? 15_000,
    signal: deps.settleSignal,
  });

  let settledTurn: Turn;
  if (settleWait.kind === "settled") {
    settledTurn = settleWait.turn;
  } else {
    const turnRes = await client.v1.turns[":turnId"].$get({
      param: { turnId: turn.turnId },
    });
    settledTurn = turnRes.status === 200 ? (await turnRes.json()).turn : turn;
  }
  const latestSession = await fetchLatestSession(
    client,
    session.sessionId,
    session,
  );

  if (settledTurn.status === "completed") {
    return {
      kind: "completed",
      session: latestSession,
      turn: settledTurn,
      idempotentReplay,
    };
  }
  return {
    kind: "turn_not_completed",
    session: latestSession,
    turn: settledTurn,
  };
}

export type CreateCommandResult =
  | {
      readonly kind: "created";
      readonly session: AgentSession;
      readonly idempotentReplay: boolean;
    }
  | RejectionResult;

export async function executeCreateCommand(
  deps: StarCliDependencies,
  input: {
    readonly harness: string;
    readonly model: string;
    readonly effort?: string | undefined;
    readonly workspace: "worktree" | "inherit";
    readonly cwd?: string | undefined;
    readonly requestId?: string | undefined;
  },
): Promise<CreateCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const created = await client.createSession(
      {
        harness: input.harness,
        model: input.model,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        workspace: input.workspace,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return {
      kind: "created",
      session: created.session,
      idempotentReplay: created.reused,
    };
  } catch (error) {
    if (isStarClientError(error)) {
      return mapClientErrorToRejection(error);
    }
    throw error;
  }
}

export type InvokeCommandResult =
  | {
      readonly kind: "accepted_detached";
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly idempotentReplay: boolean;
    }
  | {
      readonly kind: "completed";
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly idempotentReplay: boolean;
    }
  | RejectionResult
  | {
      readonly kind: "turn_not_completed";
      readonly session: AgentSession;
      readonly turn: Turn;
    };

export async function executeSendCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly prompt: string;
    readonly detach: boolean;
    readonly requestId?: string | undefined;
  },
): Promise<InvokeCommandResult> {
  let accepted: {
    readonly session: AgentSession;
    readonly turn: Turn;
    readonly reused: boolean;
  };
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const acceptOptions =
      input.detach && deps.signal !== undefined
        ? { signal: deps.signal }
        : undefined;
    accepted = await client.sendTurn(
      {
        sessionId: input.id,
        prompt: input.prompt,
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
      },
      acceptOptions,
    );
  } catch (error) {
    if (isStarClientError(error)) {
      return mapClientErrorToRejection(error);
    }
    throw error;
  }

  if (input.detach) {
    return {
      kind: "accepted_detached",
      session: accepted.session,
      turn: accepted.turn,
      idempotentReplay: accepted.reused,
    };
  }

  const daemonClient = await connectDaemon(deps);
  return awaitDispatchedTurn({
    deps,
    client: daemonClient,
    session: accepted.session,
    turn: accepted.turn,
    idempotentReplay: accepted.reused,
    detach: false,
  });
}

export async function executeInvokeCommand(
  deps: StarCliDependencies,
  input: {
    readonly harness: string;
    readonly model: string;
    readonly effort?: string | undefined;
    readonly workspace: "worktree" | "inherit";
    readonly cwd?: string | undefined;
    readonly prompt: string;
    readonly detach: boolean;
    readonly requestId?: string | undefined;
  },
): Promise<InvokeCommandResult> {
  let accepted: {
    readonly session: AgentSession;
    readonly turn: Turn;
    readonly reused: boolean;
  };
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const acceptOptions =
      input.detach && deps.signal !== undefined
        ? { signal: deps.signal }
        : undefined;
    accepted = await client.invoke(
      {
        harness: input.harness,
        model: input.model,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        workspace: input.workspace,
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        prompt: input.prompt,
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
      },
      acceptOptions,
    );
  } catch (error) {
    if (isStarClientError(error)) {
      return mapClientErrorToRejection(error);
    }
    throw error;
  }

  if (input.detach) {
    return {
      kind: "accepted_detached",
      session: accepted.session,
      turn: accepted.turn,
      idempotentReplay: accepted.reused,
    };
  }

  const daemonClient = await connectDaemon(deps);
  return awaitDispatchedTurn({
    deps,
    client: daemonClient,
    session: accepted.session,
    turn: accepted.turn,
    idempotentReplay: accepted.reused,
    detach: false,
  });
}

export type ArchiveSyncSummary = SessionArchiveSyncStatus;

export type StatusCommandResult =
  | SessionStatusResponse
  | TurnStatusResponse
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export async function executeStatusCommand(
  deps: StarCliDependencies,
  id: string,
): Promise<StatusCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    return await client.getStatus(
      { id },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return {
          kind: "not_found",
          message: `No session or turn found for '${id}'.`,
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    throw error;
  }
}

export type ListCommandResult =
  | {
      readonly kind: "sessions";
      readonly items: readonly AgentSession[];
      readonly nextCursor?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export async function executeListCommand(
  deps: StarCliDependencies,
  input: {
    readonly cwd?: string | undefined;
    readonly allRepos: boolean;
    readonly includeClosed: boolean;
    readonly all: boolean;
  },
): Promise<ListCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const res = await client.listSessions(
      {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.allRepos || input.all ? { allRepos: true } : {}),
        ...(input.includeClosed || input.all ? { includeClosed: true } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return {
      kind: "sessions",
      items: res.items,
      ...(res.nextCursor !== undefined ? { nextCursor: res.nextCursor } : {}),
    };
  } catch (error) {
    if (isStarClientError(error)) {
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    throw error;
  }
}

export type MilestoneStreamItem =
  | MilestoneStreamFrame
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function* streamSessionMilestones(
  deps: StarCliDependencies,
  options: {
    readonly id: string;
    readonly tail?: number | undefined;
    readonly afterSeq?: number | undefined;
    readonly follow: boolean;
  },
): AsyncGenerator<MilestoneStreamItem, void, void> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    for await (const frame of client.subscribeMilestones(
      {
        id: options.id,
        ...(options.tail !== undefined ? { tail: options.tail } : {}),
        ...(options.afterSeq !== undefined
          ? { afterSeq: options.afterSeq }
          : {}),
        follow: options.follow,
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    )) {
      yield frame;
    }
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        yield {
          kind: "not_found",
          message: error.message,
        };
        return;
      }
      yield {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
      return;
    }
    throw error;
  }
}

export type InterruptCommandResult =
  | { readonly kind: "interrupted"; readonly result: InterruptResponse }
  | {
      readonly kind: "not_found";
      readonly id: string;
      readonly message: string;
    }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeInterruptCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly turn?: string | undefined;
  },
): Promise<InterruptCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const result = await client.interrupt(
      input.turn !== undefined
        ? { id: input.id, turnId: input.turn }
        : { id: input.id },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "interrupted", result };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return {
          kind: "not_found",
          id:
            error.code === "TURN_NOT_FOUND"
              ? (input.turn ?? input.id)
              : input.id,
          message: error.message,
        };
      }
      if (error.category === "state_conflict") {
        const existingSessionId = error.details?.["existingSessionId"];
        const existingTurnId = error.details?.["existingTurnId"];
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(typeof existingSessionId === "string"
            ? { sessionId: existingSessionId }
            : {}),
          ...(typeof existingTurnId === "string"
            ? { turnId: existingTurnId }
            : {}),
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export async function executeWaitCommand(
  deps: StarCliDependencies,
  input: {
    readonly all: boolean;
    readonly any: boolean;
    readonly targets: readonly string[];
  },
): Promise<
  | { readonly kind: "satisfied"; readonly result: WaitResponse }
  | { readonly kind: "unsettled"; readonly result: WaitResponse }
  | { readonly kind: "not_found"; readonly message: string }
> {
  const client = await connectDaemon(deps);
  const mode = input.any ? ("any" as const) : ("all" as const);
  const overallDeadline =
    deps.waitTimeoutMs !== undefined
      ? Date.now() + deps.waitTimeoutMs
      : undefined;
  let currentTargets: readonly string[] = input.targets;
  let lastResult: WaitResponse | undefined;

  while (true) {
    if (deps.signal?.aborted) {
      return lastResult !== undefined
        ? { kind: "unsettled", result: lastResult }
        : {
            kind: "unsettled",
            result: {
              satisfied: false,
              mode,
              turns: [],
              unknownTurnIds: [],
              pendingTurnIds: [],
            },
          };
    }

    const sliceTimeoutMs =
      overallDeadline !== undefined
        ? Math.max(1, Math.min(30_000, overallDeadline - Date.now()))
        : 30_000;

    try {
      const res = await client.v1.turns.wait.$post(
        {
          json: {
            targets: [...currentTargets],
            mode,
            timeoutMs: sliceTimeoutMs,
          },
        },
        deps.signal !== undefined
          ? { init: { signal: deps.signal } }
          : undefined,
      );
      if (res.status === 404) {
        const err = await res.json();
        return { kind: "not_found", message: err.message };
      }

      const body = await res.json();
      lastResult = body;
      if (body.turns.length > 0) {
        // Pin resolved turnIds after the first response so follow-up sends never alter waited targets.
        currentTargets = body.turns.map((turn) => turn.turnId);
      }

      if (body.satisfied) {
        return { kind: "satisfied", result: body };
      }
      if (body.unknownTurnIds.length > 0 || body.pendingTurnIds.length === 0) {
        return { kind: "unsettled", result: body };
      }
      if (overallDeadline !== undefined && Date.now() >= overallDeadline) {
        return { kind: "unsettled", result: body };
      }
    } catch (error) {
      if (isAbortError(error) || deps.signal?.aborted) {
        return lastResult !== undefined
          ? { kind: "unsettled", result: lastResult }
          : {
              kind: "unsettled",
              result: {
                satisfied: false,
                mode,
                turns: [],
                unknownTurnIds: [],
                pendingTurnIds: [],
              },
            };
      }
      throw error;
    }
  }
}

export type CloseCommandResult =
  | {
      readonly kind: "closed";
      readonly session: AgentSession;
      readonly worktreeRetained: boolean;
      readonly worktreePath?: string;
      readonly worktreeRetainedReason?: WorktreeRetentionReason;
      readonly worktreeRetainedDetail?: string;
      readonly preservedGitRef?: string;
    }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeCloseCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly force?: boolean | undefined;
    readonly keepWorktree?: boolean | undefined;
  },
): Promise<CloseCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const receipt = await client.closeSession(
      {
        sessionId: input.id,
        ...(input.force !== undefined ? { force: input.force } : {}),
        ...(input.keepWorktree !== undefined
          ? { keepWorktree: input.keepWorktree }
          : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return {
      kind: "closed",
      session: receipt.session,
      worktreeRetained: receipt.worktreeRetained,
      ...(receipt.worktreePath !== undefined
        ? { worktreePath: receipt.worktreePath }
        : {}),
      ...(receipt.worktreeRetainedReason !== undefined
        ? { worktreeRetainedReason: receipt.worktreeRetainedReason }
        : {}),
      ...(receipt.worktreeRetainedDetail !== undefined
        ? { worktreeRetainedDetail: receipt.worktreeRetainedDetail }
        : {}),
      ...(receipt.preservedGitRef !== undefined
        ? { preservedGitRef: receipt.preservedGitRef }
        : {}),
    };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", message: error.message };
      }
      if (error.category === "state_conflict") {
        const existingTurnId = error.details?.["existingTurnId"];
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(typeof existingTurnId === "string"
            ? { turnId: existingTurnId }
            : {}),
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export type GcCommandResult =
  | ({ readonly kind: "cleaned" } & GcResponse)
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeGcCommand(
  deps: StarCliDependencies,
  input: { readonly idleMs?: string | undefined },
): Promise<GcCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const idleMs =
      input.idleMs !== undefined ? Number(input.idleMs) : undefined;
    const result = await client.gc(
      idleMs !== undefined ? { idleMs } : undefined,
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "cleaned", ...result };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "state_conflict") {
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export async function executeDoctorCommand(
  deps: StarCliDependencies,
  input: {
    readonly cwd?: string | undefined;
    readonly refresh?: boolean | undefined;
  },
): Promise<{ readonly ok: boolean; readonly diagnostics: DaemonDiagnostics }> {
  const client = await connectDaemon(deps);
  const resolvedCwd = path.resolve(deps.cwd, input.cwd ?? ".");
  const res = await client.v1.doctor.$post({
    json: {
      cwd: resolvedCwd,
      refresh: input.refresh ?? true,
    },
  });
  return await res.json();
}

export async function executeQuotaCommand(
  deps: StarCliDependencies,
  input: { readonly refresh?: boolean | undefined },
): Promise<QuotaResponse> {
  const client = await connectDaemon(deps);
  const res = await client.v1.quota.$get({
    query: {
      refresh: input.refresh === true ? "true" : "false",
    },
  });
  return await res.json();
}

export type DaemonCommandResult =
  | { readonly kind: "ok"; readonly status: DaemonStatusResult }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

async function runDaemonLifecycleSdkCall(
  deps: StarCliDependencies,
  fn: (
    client: ReturnType<typeof createStarClient>,
  ) => Promise<DaemonStatusResult>,
): Promise<DaemonCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const status = await fn(client);
    return { kind: "ok", status };
  } catch (error) {
    if (isStarClientError(error)) {
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    throw error;
  }
}

export async function executeDaemonStatusCommand(
  deps: StarCliDependencies,
): Promise<DaemonCommandResult> {
  return await runDaemonLifecycleSdkCall(deps, (client) =>
    client.getDaemonStatus(
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    ),
  );
}

export async function executeDaemonStartCommand(
  deps: StarCliDependencies,
): Promise<DaemonCommandResult> {
  return await runDaemonLifecycleSdkCall(deps, (client) =>
    client.startDaemon(
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    ),
  );
}

const MAX_STDIN_TOKEN_BYTES = 16 * 1024;

function stopStdinStream(
  stdin: AsyncIterable<string | Uint8Array>,
  iterator: AsyncIterator<string | Uint8Array>,
): void {
  if ("pause" in stdin && typeof stdin.pause === "function") {
    (stdin as { readonly pause: () => void }).pause();
  }
  if ("destroy" in stdin && typeof stdin.destroy === "function") {
    (stdin as { readonly destroy: () => void }).destroy();
  }
  if ("unref" in stdin && typeof stdin.unref === "function") {
    (stdin as { readonly unref: () => void }).unref();
  }
  void iterator.return?.().catch(() => {});
}

export async function readTokenFromStdin(
  stdin: string | AsyncIterable<string | Uint8Array> | undefined,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly token: string }
  | {
      readonly ok: false;
      readonly category?: "invalid_argument" | "aborted";
      readonly code: "INVALID_INGEST_TOKEN" | "OPERATION_ABORTED";
      readonly message: string;
    }
> {
  if (signal?.aborted) {
    return {
      ok: false,
      category: "aborted",
      code: "OPERATION_ABORTED",
      message: "Reading ingest token from stdin was aborted.",
    };
  }
  if (stdin === undefined) {
    return {
      ok: false,
      category: "invalid_argument",
      code: "INVALID_INGEST_TOKEN",
      message: "No stdin stream available to read ingest token.",
    };
  }
  if (typeof stdin === "string") {
    if (Buffer.byteLength(stdin, "utf8") > MAX_STDIN_TOKEN_BYTES) {
      return {
        ok: false,
        category: "invalid_argument",
        code: "INVALID_INGEST_TOKEN",
        message: "Ingest token read from stdin exceeds maximum length.",
      };
    }
    return parseIngestTokenFromStdin(stdin);
  }
  if (
    "isTTY" in stdin &&
    (stdin as { readonly isTTY?: unknown }).isTTY === true
  ) {
    return {
      ok: false,
      category: "invalid_argument",
      code: "INVALID_INGEST_TOKEN",
      message:
        "Ingest token must be piped via stdin when --token-stdin is specified; interactive prompting is not supported.",
    };
  }

  const decoder = new TextDecoder();
  let totalBytes = 0;
  let raw = "";
  const iterator = stdin[Symbol.asyncIterator]();
  const nextOrAbort = async (): Promise<
    | { readonly aborted: true }
    | {
        readonly aborted: false;
        readonly result: IteratorResult<string | Uint8Array>;
      }
  > => {
    if (signal === undefined) {
      return { aborted: false, result: await iterator.next() };
    }
    if (signal.aborted) {
      return { aborted: true };
    }
    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<{ readonly aborted: true }>((resolve) => {
      onAbort = () => resolve({ aborted: true });
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const nextPromise = iterator.next().then(
      (result) => ({ aborted: false as const, result }),
      (error: unknown) => {
        if (signal.aborted) {
          return { aborted: true as const };
        }
        throw error;
      },
    );
    try {
      return await Promise.race([nextPromise, abortPromise]);
    } finally {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  while (true) {
    const step = await nextOrAbort();
    if (step.aborted) {
      stopStdinStream(stdin, iterator);
      return {
        ok: false,
        category: "aborted",
        code: "OPERATION_ABORTED",
        message: "Reading ingest token from stdin was aborted.",
      };
    }
    if (step.result.done) {
      break;
    }
    const chunk = step.result.value;
    if (typeof chunk === "string") {
      totalBytes += Buffer.byteLength(chunk, "utf8");
      if (totalBytes > MAX_STDIN_TOKEN_BYTES) {
        stopStdinStream(stdin, iterator);
        return {
          ok: false,
          category: "invalid_argument",
          code: "INVALID_INGEST_TOKEN",
          message: "Ingest token read from stdin exceeds maximum length.",
        };
      }
      raw += chunk;
    } else {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_STDIN_TOKEN_BYTES) {
        stopStdinStream(stdin, iterator);
        return {
          ok: false,
          category: "invalid_argument",
          code: "INVALID_INGEST_TOKEN",
          message: "Ingest token read from stdin exceeds maximum length.",
        };
      }
      raw += decoder.decode(chunk, { stream: true });
    }
  }
  raw += decoder.decode();
  return parseIngestTokenFromStdin(raw);
}

export type SetupCommandResult =
  | { readonly kind: "ok"; readonly result: NodeSetupResult }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

export async function executeSetupCommand(
  deps: StarCliDependencies,
  input: {
    readonly nodeName?: string | undefined;
    readonly hubUrl?: string | undefined;
    readonly tokenStdin: boolean;
    readonly noHub: boolean;
    readonly authOnly: boolean;
    readonly apply: boolean;
  },
): Promise<SetupCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    let ingestToken: string | undefined;
    if (input.tokenStdin) {
      const tokenRes = await readTokenFromStdin(deps.stdin, deps.signal);
      if (!tokenRes.ok) {
        return {
          kind: "failure",
          category: tokenRes.category ?? "invalid_argument",
          code: tokenRes.code,
          message: tokenRes.message,
        };
      }
      ingestToken = tokenRes.token;
    }
    const result = await client.configureNode(
      {
        ...(input.nodeName !== undefined ? { nodeName: input.nodeName } : {}),
        ...(input.hubUrl !== undefined ? { hubUrl: input.hubUrl } : {}),
        ...(ingestToken !== undefined ? { ingestToken } : {}),
        noHub: input.noHub,
        authOnly: input.authOnly,
        applyOnly: input.apply,
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "ok", result };
  } catch (error) {
    if (isStarClientError(error)) {
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      };
    }
    throw error;
  }
}

export type TranscriptCommandResult =
  | { readonly kind: "ok"; readonly data: SessionTranscriptResponse }
  | {
      readonly kind: "not_found";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeTranscriptCommand(
  deps: StarCliDependencies,
  input: { readonly id: string; readonly turn?: string | undefined },
): Promise<TranscriptCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.getTranscript(
      {
        id: input.id,
        ...(input.turn !== undefined ? { turnId: input.turn } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "ok", data };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", code: error.code, message: error.message };
      }
      if (
        error.category === "state_conflict" ||
        error.code === "TARGET_MISMATCH"
      ) {
        const existingSessionId =
          typeof error.details?.existingSessionId === "string"
            ? error.details.existingSessionId
            : undefined;
        const existingTurnId =
          typeof error.details?.existingTurnId === "string"
            ? error.details.existingTurnId
            : undefined;
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(existingSessionId !== undefined
            ? { sessionId: existingSessionId }
            : {}),
          ...(existingTurnId !== undefined ? { turnId: existingTurnId } : {}),
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export type EntryCommandResult =
  | { readonly kind: "ok"; readonly data: TranscriptRecord }
  | {
      readonly kind: "not_found";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeEntryCommand(
  deps: StarCliDependencies,
  input: { readonly entryId: string; readonly session?: string | undefined },
): Promise<EntryCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.getTranscriptEntry(
      {
        entryId: input.entryId,
        ...(input.session !== undefined ? { sessionId: input.session } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "ok", data };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", code: error.code, message: error.message };
      }
      if (error.category === "state_conflict") {
        const existingSessionId =
          typeof error.details?.existingSessionId === "string"
            ? error.details.existingSessionId
            : undefined;
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(existingSessionId !== undefined
            ? { sessionId: existingSessionId }
            : {}),
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export type AttachmentCommandResult =
  | {
      readonly kind: "ok";
      readonly data: {
        readonly attachmentId: string;
        readonly outPath: string;
        readonly byteLength: number;
        readonly sha256: string;
        readonly mediaType?: string;
        readonly originalName?: string;
      };
    }
  | {
      readonly kind: "not_found";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "external_reference";
      readonly code: string;
      readonly message: string;
      readonly reason?: string;
      readonly attachment?: TranscriptAttachmentRef;
      readonly sessionId?: string;
      readonly turnId?: string;
    }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeAttachmentCommand(
  deps: StarCliDependencies,
  input: {
    readonly attachmentId: string;
    readonly out: string;
    readonly session?: string | undefined;
  },
): Promise<AttachmentCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const delivered = await client.getAttachment(
      {
        attachmentId: input.attachmentId,
        ...(input.session !== undefined ? { sessionId: input.session } : {}),
        outputPath: input.out,
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return {
      kind: "ok",
      data: {
        attachmentId: delivered.attachmentId,
        outPath: delivered.outputPath,
        byteLength: delivered.byteLength,
        sha256: delivered.sha256,
        ...(delivered.mediaType !== undefined
          ? { mediaType: delivered.mediaType }
          : {}),
        ...(delivered.originalName !== undefined
          ? { originalName: delivered.originalName }
          : {}),
      },
    };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", code: error.code, message: error.message };
      }
      if (
        error.category === "state_conflict" &&
        (error.code === "EXTERNAL_REFERENCE_ONLY" ||
          error.code === "ATTACHMENT_BYTES_MISSING")
      ) {
        const parsedAttachment = transcriptAttachmentRefSchema.safeParse(
          error.details?.attachment,
        );
        const reason =
          typeof error.details?.reason === "string"
            ? error.details.reason
            : undefined;
        const sessionId =
          typeof error.details?.sessionId === "string"
            ? error.details.sessionId
            : undefined;
        const turnId =
          typeof error.details?.turnId === "string"
            ? error.details.turnId
            : undefined;
        return {
          kind: "external_reference",
          code: error.code,
          message: error.message,
          ...(reason !== undefined ? { reason } : {}),
          ...(parsedAttachment.success
            ? { attachment: parsedAttachment.data }
            : {}),
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
        };
      }
      if (error.category === "state_conflict") {
        const existingSessionId =
          typeof error.details?.existingSessionId === "string"
            ? error.details.existingSessionId
            : undefined;
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(existingSessionId !== undefined
            ? { sessionId: existingSessionId }
            : {}),
        };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}

export type LedgerCommandResult =
  | { readonly kind: "ok"; readonly data: SessionLedgerResponse }
  | {
      readonly kind: "not_found";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeLedgerCommand(
  deps: StarCliDependencies,
  input: { readonly sessionId: string },
): Promise<LedgerCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.getSessionLedger(
      { sessionId: input.sessionId },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "ok", data };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", code: error.code, message: error.message };
      }
      return {
        kind: "failure",
        category: error.category,
        code: error.code,
        message: error.message,
      };
    }
    throw error;
  }
}
