import path from "node:path";

import {
  milestoneEventSchema,
  milestonesListResponseSchema,
  type AgentSession,
  type ArchiveMode,
  type DaemonDiagnostics,
  type DaemonStatusResult,
  type GcResponse,
  type InterruptResponse,
  type MilestoneEvent,
  type QuotaResponse,
  type RawCatalog,
  type SessionArchiveSyncStatus,
  type SessionStatusResponse,
  type Turn,
  type TurnStatusResponse,
  type WaitResponse,
  type WorktreeRetentionReason,
} from "@star/protocol";

import {
  createStarClient,
  isStarClientError,
  StarClientError,
  type StarClientErrorCategory,
} from "../client/index.ts";
import { ensureDaemonClient, type DaemonClient } from "../rpc/ensure-daemon.ts";
import { parseSseStream } from "../rpc/sse.ts";

export type StarCliDependencies = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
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

function linkAbortSignals(
  parent: AbortSignal | undefined,
  child: AbortController,
): () => void {
  if (parent === undefined) {
    return () => {};
  }
  if (parent.aborted) {
    child.abort(parent.reason);
    return () => {};
  }
  const onAbort = () => {
    child.abort(parent.reason);
  };
  parent.addEventListener("abort", onAbort, { once: true });
  return () => {
    parent.removeEventListener("abort", onAbort);
  };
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

export async function resolveLogSessionId(
  client: DaemonClient,
  id: string,
): Promise<string | undefined> {
  if (id.startsWith("trn_")) {
    const turnRes = await client.v1.turns[":turnId"].$get({
      param: { turnId: id },
    });
    if (turnRes.status === 200) {
      return (await turnRes.json()).session.sessionId;
    }
    return undefined;
  }
  const sessionRes = await client.v1.sessions[":sessionId"].$get({
    param: { sessionId: id },
  });
  if (sessionRes.status === 200) {
    return id;
  }
  const turnRes = await client.v1.turns[":turnId"].$get({
    param: { turnId: id },
  });
  if (turnRes.status === 200) {
    return (await turnRes.json()).session.sessionId;
  }
  return undefined;
}

export async function* streamSessionMilestones(
  deps: StarCliDependencies,
  options: {
    readonly id: string;
    readonly tail: number;
    readonly follow: boolean;
  },
): AsyncGenerator<
  | { readonly kind: "milestone"; readonly event: MilestoneEvent }
  | { readonly kind: "not_found" },
  void,
  void
> {
  const client = await connectDaemon(deps);
  const sessionId = await resolveLogSessionId(client, options.id);
  if (sessionId === undefined) {
    yield { kind: "not_found" };
    return;
  }

  if (!options.follow) {
    const res = await client.v1.sessions[":sessionId"].milestones.$get({
      param: { sessionId },
      query: { tail: String(options.tail), follow: "false" },
    });
    if (res.status === 404) {
      yield { kind: "not_found" };
      return;
    }
    if (res.status === 200) {
      const data = milestonesListResponseSchema.parse(await res.json());
      for (const event of data.items) {
        yield { kind: "milestone", event };
      }
    }
    return;
  }

  const streamController = new AbortController();
  const unlink = linkAbortSignals(deps.signal, streamController);

  try {
    const res = await client.v1.sessions[":sessionId"].milestones.$get(
      {
        param: { sessionId },
        query: { tail: String(options.tail), follow: "true" },
      },
      { init: { signal: streamController.signal } },
    );
    if (res.status === 404) {
      yield { kind: "not_found" };
      return;
    }
    if (res.status !== 200 || res.body === null) {
      return;
    }
    for await (const frame of parseSseStream(
      res.body,
      streamController.signal,
    )) {
      if (frame.data.length === 0) continue;
      const parsedJson: unknown = JSON.parse(frame.data);
      const parsed = milestoneEventSchema.parse(parsedJson);
      yield { kind: "milestone", event: parsed };
    }
  } catch (error) {
    if (!isAbortError(error) && !streamController.signal.aborted) {
      throw error;
    }
  } finally {
    unlink();
    streamController.abort();
  }
}

export async function executeInterruptCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly turn?: string | undefined;
  },
): Promise<
  | { readonly kind: "interrupted"; readonly result: InterruptResponse }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
    }
> {
  const client = await connectDaemon(deps);

  if (input.turn !== undefined) {
    if (input.id.startsWith("trn_") && input.id !== input.turn) {
      return {
        kind: "conflict",
        code: "TARGET_MISMATCH",
        message: `Positional turn '${input.id}' does not match --turn '${input.turn}'.`,
      };
    }
    if (input.id.startsWith("ses_")) {
      const turnDetailRes = await client.v1.turns[":turnId"].$get({
        param: { turnId: input.turn },
      });
      if (turnDetailRes.status === 404) {
        const err = await turnDetailRes.json();
        return { kind: "not_found", message: err.message };
      }
      const turnDetail = await turnDetailRes.json();
      if (turnDetail.session.sessionId !== input.id) {
        return {
          kind: "conflict",
          code: "TARGET_MISMATCH",
          message: `Turn '${input.turn}' belongs to session '${turnDetail.session.sessionId}', not '${input.id}'.`,
          sessionId: input.id,
        };
      }
    }
    const res = await client.v1.turns[":turnId"].interrupt.$post({
      param: { turnId: input.turn },
    });
    if (res.status === 404) {
      const err = await res.json();
      return { kind: "not_found", message: err.message };
    }
    return { kind: "interrupted", result: await res.json() };
  }

  if (input.id.startsWith("trn_")) {
    const res = await client.v1.turns[":turnId"].interrupt.$post({
      param: { turnId: input.id },
    });
    if (res.status === 404) {
      const err = await res.json();
      return { kind: "not_found", message: err.message };
    }
    return { kind: "interrupted", result: await res.json() };
  }

  const res = await client.v1.sessions[":sessionId"].interrupt.$post({
    param: { sessionId: input.id },
  });
  if (res.status === 404) {
    const err = await res.json();
    return { kind: "not_found", message: err.message };
  }
  if (res.status === 409) {
    const err = await res.json();
    return {
      kind: "conflict",
      code: err.code,
      message: err.message,
      ...(err.existingSessionId !== undefined
        ? { sessionId: err.existingSessionId }
        : {}),
    };
  }
  return { kind: "interrupted", result: await res.json() };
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

export async function executeCloseCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly force?: boolean | undefined;
    readonly keepWorktree?: boolean | undefined;
  },
): Promise<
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
> {
  const client = await connectDaemon(deps);
  const res = await client.v1.sessions[":sessionId"].close.$post({
    param: { sessionId: input.id },
    json: {
      ...(input.force === true ? { force: true } : {}),
      ...(input.keepWorktree === true ? { keepWorktree: true } : {}),
    },
  });
  if (res.status === 404) {
    const err = await res.json();
    return { kind: "not_found", message: err.message };
  }
  if (res.status === 409) {
    const err = await res.json();
    return {
      kind: "conflict",
      code: err.code,
      message: err.message,
      ...(err.existingTurnId !== undefined
        ? { turnId: err.existingTurnId }
        : {}),
    };
  }
  const receipt = await res.json();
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
}

export async function executeGcCommand(
  deps: StarCliDependencies,
  input: { readonly idleMs?: string | undefined },
): Promise<
  | ({ readonly kind: "cleaned" } & GcResponse)
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
    }
> {
  const client = await connectDaemon(deps);
  const idleWorkerMaxAgeMs =
    input.idleMs !== undefined ? Number.parseInt(input.idleMs, 10) : undefined;
  const res = await client.v1.gc.$post({
    json: idleWorkerMaxAgeMs !== undefined ? { idleWorkerMaxAgeMs } : {},
  });
  if (res.status === 409) {
    const err = await res.json();
    return { kind: "conflict", code: err.code, message: err.message };
  }
  const body = await res.json();
  return { kind: "cleaned", ...body };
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
