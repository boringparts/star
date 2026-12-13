import path from "node:path";

import {
  milestoneEventSchema,
  milestonesListResponseSchema,
  validationErrorBodySchema,
  type AgentSession,
  type DaemonDiagnostics,
  type MilestoneEvent,
  type RawCatalog,
  type Turn,
} from "@star/protocol";

import { ensureDaemonClient, type DaemonClient } from "../rpc/ensure-daemon.ts";
import { parseSseStream } from "../rpc/sse.ts";
import { isManagedCallerEnv } from "../shared/env.ts";

export type StarCliDependencies = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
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

export async function connectDaemon(
  deps: StarCliDependencies,
): Promise<DaemonClient> {
  const { client } = await ensureDaemonClient({ env: deps.env });
  return client;
}

export async function fetchModelsCatalog(
  deps: StarCliDependencies,
  input: { readonly cwd?: string | undefined; readonly refresh: boolean },
): Promise<RawCatalog> {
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
  | {
      readonly kind: "rejected";
      readonly statusCode: number;
      readonly code: string;
      readonly message: string;
      readonly existingSessionId?: string;
      readonly existingTurnId?: string;
    }
  | {
      readonly kind: "turn_not_completed";
      readonly session: AgentSession;
      readonly turn: Turn;
    };

export async function executeInvokeCommand(
  deps: StarCliDependencies,
  input: {
    readonly harness: string;
    readonly model: string;
    readonly effort?: string | undefined;
    readonly workspace: "inherit";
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

  if (invokeRes.status === 403) {
    const body = await invokeRes.json();
    return {
      kind: "rejected",
      statusCode: 403,
      code: body.code,
      message: body.message,
    };
  }
  if (invokeRes.status === 409) {
    const body = await invokeRes.json();
    return {
      kind: "rejected",
      statusCode: 409,
      code: body.code,
      message: body.message,
      ...(body.existingSessionId !== undefined
        ? { existingSessionId: body.existingSessionId }
        : {}),
      ...(body.existingTurnId !== undefined
        ? { existingTurnId: body.existingTurnId }
        : {}),
    };
  }
  if (
    invokeRes.status === 422 ||
    invokeRes.status === 507 ||
    invokeRes.status === 404
  ) {
    const body = await invokeRes.json();
    return {
      kind: "rejected",
      statusCode: invokeRes.status,
      code: body.code,
      message: body.message,
    };
  }
  if (invokeRes.status !== 200 && invokeRes.status !== 201) {
    const response: Response = invokeRes;
    const parsedErr = validationErrorBodySchema.safeParse(
      await response.json(),
    );
    return {
      kind: "rejected",
      statusCode: response.status,
      code: parsedErr.success ? parsedErr.data.code : "BAD_REQUEST",
      message: parsedErr.success
        ? parsedErr.data.message
        : `Daemon rejected invoke with HTTP ${String(response.status)}.`,
    };
  }

  const accepted = await invokeRes.json();
  if (input.detach) {
    return {
      kind: "accepted_detached",
      session: accepted.session,
      turn: accepted.turn,
      idempotentReplay: accepted.idempotentReplay,
    };
  }

  let waitFailedBySignal = false;
  try {
    const waitRes = await client.v1.turns.wait.$post(
      {
        json: {
          targets: [accepted.turn.turnId],
          mode: "all",
          timeoutMs: 120_000,
        },
      },
      deps.signal !== undefined ? { init: { signal: deps.signal } } : undefined,
    );
    if (waitRes.status === 200) {
      const waited = await waitRes.json();
      const settledTurn = waited.turns[0] ?? accepted.turn;
      const latestSessionRes = await client.v1.sessions[":sessionId"].$get({
        param: { sessionId: accepted.session.sessionId },
      });
      const latestSession =
        latestSessionRes.status === 200
          ? (await latestSessionRes.json()).session
          : accepted.session;

      if (settledTurn.status === "completed") {
        return {
          kind: "completed",
          session: latestSession,
          turn: settledTurn,
          idempotentReplay: accepted.idempotentReplay,
        };
      }
      return {
        kind: "turn_not_completed",
        session: latestSession,
        turn: settledTurn,
      };
    }
  } catch (error) {
    if (isAbortError(error) || deps.signal?.aborted) {
      waitFailedBySignal = true;
    } else {
      throw error;
    }
  }

  if (waitFailedBySignal) {
    // Only explicit AbortSignal (SIGINT/SIGTERM) interrupts this exact turnId.
    await client.v1.turns[":turnId"].interrupt.$post({
      param: { turnId: accepted.turn.turnId },
    });
    const settleRes = await client.v1.turns.wait.$post({
      json: {
        targets: [accepted.turn.turnId],
        mode: "all",
        timeoutMs: 15_000,
      },
    });
    const settledTurn =
      settleRes.status === 200
        ? ((await settleRes.json()).turns[0] ?? accepted.turn)
        : accepted.turn;
    const latestSessionRes = await client.v1.sessions[":sessionId"].$get({
      param: { sessionId: accepted.session.sessionId },
    });
    const latestSession =
      latestSessionRes.status === 200
        ? (await latestSessionRes.json()).session
        : accepted.session;

    if (settledTurn.status === "completed") {
      return {
        kind: "completed",
        session: latestSession,
        turn: settledTurn,
        idempotentReplay: accepted.idempotentReplay,
      };
    }
    return {
      kind: "turn_not_completed",
      session: latestSession,
      turn: settledTurn,
    };
  }

  return {
    kind: "turn_not_completed",
    session: accepted.session,
    turn: accepted.turn,
  };
}

export type StatusCommandResult =
  | {
      readonly kind: "session";
      readonly session: AgentSession;
      readonly latestTurn?: Turn;
      readonly toolCallsCount: number;
      readonly transcriptGapsCount: number;
    }
  | {
      readonly kind: "turn";
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly toolCallsCount: number;
    }
  | { readonly kind: "not_found" };

export async function executeStatusCommand(
  deps: StarCliDependencies,
  id: string,
): Promise<StatusCommandResult> {
  const client = await connectDaemon(deps);

  if (id.startsWith("trn_")) {
    const turnRes = await client.v1.turns[":turnId"].$get({
      param: { turnId: id },
    });
    if (turnRes.status === 200) {
      const detail = await turnRes.json();
      return {
        kind: "turn",
        session: detail.session,
        turn: detail.turn,
        toolCallsCount: detail.toolCalls.length,
      };
    }
    return { kind: "not_found" };
  }

  const sessionRes = await client.v1.sessions[":sessionId"].$get({
    param: { sessionId: id },
  });
  if (sessionRes.status === 200) {
    const detail = await sessionRes.json();
    return {
      kind: "session",
      session: detail.session,
      ...(detail.latestTurn !== undefined
        ? { latestTurn: detail.latestTurn }
        : {}),
      toolCallsCount: detail.toolCalls.length,
      transcriptGapsCount: detail.transcriptGapsCount,
    };
  }

  const fallbackTurnRes = await client.v1.turns[":turnId"].$get({
    param: { turnId: id },
  });
  if (fallbackTurnRes.status === 200) {
    const detail = await fallbackTurnRes.json();
    return {
      kind: "turn",
      session: detail.session,
      turn: detail.turn,
      toolCallsCount: detail.toolCalls.length,
    };
  }

  return { kind: "not_found" };
}

export async function executeListCommand(
  deps: StarCliDependencies,
  input: {
    readonly cwd?: string | undefined;
    readonly allRepos: boolean;
    readonly includeClosed: boolean;
    readonly all: boolean;
  },
): Promise<{ readonly items: readonly AgentSession[] }> {
  const client = await connectDaemon(deps);
  const resolvedCwd = path.resolve(deps.cwd, input.cwd ?? ".");
  const res = await client.v1.sessions.$get({
    query: {
      cwd: resolvedCwd,
      allRepos: input.allRepos || input.all ? "true" : "false",
      includeClosed: input.includeClosed || input.all ? "true" : "false",
    },
  });
  if (res.status === 200) {
    return await res.json();
  }
  return { items: [] };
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

export async function executeCloseCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly force: boolean;
    readonly keepWorktree: boolean;
  },
): Promise<
  | {
      readonly kind: "closed";
      readonly session: AgentSession;
      readonly worktreeRetained: boolean;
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
      force: input.force,
      keepWorktree: input.keepWorktree,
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
    ...(receipt.preservedGitRef !== undefined
      ? { preservedGitRef: receipt.preservedGitRef }
      : {}),
  };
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
