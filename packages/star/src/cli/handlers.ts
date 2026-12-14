import path from "node:path";

import {
  validationErrorBodySchema,
  type AgentSession,
  type ArchiveMode,
  type DaemonDiagnostics,
  type GcResponse,
  type InterruptResponse,
  type QuotaResponse,
  type RawCatalog,
  type SessionArchiveSyncStatus,
  type SessionStatusResponse,
  type Turn,
  type TurnStatusResponse,
  type WaitResponse,
  type WorktreeRetentionReason,
} from "@star/protocol";
import { z } from "zod";

import {
  createStarClient,
  isStarClientError,
  type MilestoneStreamFrame,
  type StarClientErrorCategory,
} from "../client/index.ts";
import { ensureDaemonClient, type DaemonClient } from "../rpc/ensure-daemon.ts";
import { isManagedCallerEnv } from "../shared/env.ts";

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

const httpRejectionBodySchema = z.object({
  code: z.string(),
  message: z.string(),
  existingSessionId: z.string().optional(),
  existingTurnId: z.string().optional(),
});

async function readHttpRejection(
  response: Response,
  actionLabel: string,
): Promise<RejectionResult> {
  const rawBody: unknown = await response.json();
  const parsedBody = httpRejectionBodySchema.safeParse(rawBody);
  if (parsedBody.success) {
    return {
      kind: "rejected",
      statusCode: response.status,
      code: parsedBody.data.code,
      message: parsedBody.data.message,
      ...(parsedBody.data.existingSessionId !== undefined
        ? { existingSessionId: parsedBody.data.existingSessionId }
        : {}),
      ...(parsedBody.data.existingTurnId !== undefined
        ? { existingTurnId: parsedBody.data.existingTurnId }
        : {}),
    };
  }
  const parsedErr = validationErrorBodySchema.safeParse(rawBody);
  return {
    kind: "rejected",
    statusCode: response.status,
    code: parsedErr.success ? parsedErr.data.code : "BAD_REQUEST",
    message: parsedErr.success
      ? parsedErr.data.message
      : `Daemon rejected ${actionLabel} with HTTP ${String(response.status)}.`,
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
  const client = await connectDaemon(deps);
  const resolvedCwd = path.resolve(deps.cwd, input.cwd ?? ".");
  const managedHeader: Record<string, string> = isManagedCallerEnv(deps.env)
    ? { "x-star-managed-caller": "1" }
    : {};

  const res = await client.v1.sessions.$post(
    {
      json: {
        harness: input.harness,
        model: input.model,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        workspace: input.workspace,
        cwd: resolvedCwd,
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
      },
    },
    { headers: managedHeader },
  );

  if (res.status !== 200 && res.status !== 201) {
    return readHttpRejection(res, "create");
  }
  const body = await res.json();
  return {
    kind: "created",
    session: body.session,
    idempotentReplay: body.idempotentReplay,
  };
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
  const client = await connectDaemon(deps);
  const sendRes = await client.v1.sessions[":sessionId"].turns.$post({
    param: { sessionId: input.id },
    json: {
      prompt: input.prompt,
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    },
  });

  if (sendRes.status !== 200 && sendRes.status !== 201) {
    return readHttpRejection(sendRes, "send");
  }
  const accepted = await sendRes.json();
  return awaitDispatchedTurn({
    deps,
    client,
    session: accepted.session,
    turn: accepted.turn,
    idempotentReplay: accepted.idempotentReplay,
    detach: input.detach,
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
  const client = await connectDaemon(deps);
  const resolvedCwd = path.resolve(deps.cwd, input.cwd ?? ".");
  const managedHeader: Record<string, string> = isManagedCallerEnv(deps.env)
    ? { "x-star-managed-caller": "1" }
    : {};

  const invokeRes = await client.v1.sessions.invoke.$post(
    {
      json: {
        harness: input.harness,
        model: input.model,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        workspace: input.workspace,
        cwd: resolvedCwd,
        prompt: input.prompt,
        ...(input.requestId !== undefined
          ? { requestId: input.requestId }
          : {}),
      },
    },
    { headers: managedHeader },
  );

  if (invokeRes.status !== 200 && invokeRes.status !== 201) {
    return readHttpRejection(invokeRes, "invoke");
  }

  const accepted = await invokeRes.json();
  return awaitDispatchedTurn({
    deps,
    client,
    session: accepted.session,
    turn: accepted.turn,
    idempotentReplay: accepted.idempotentReplay,
    detach: input.detach,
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
