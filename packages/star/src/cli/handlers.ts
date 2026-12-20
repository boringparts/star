import { readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  transcriptAttachmentRefSchema,
  type AgentSession,
  type AgentSessionSummaryStatus,
  type ArchiveNotice,
  type DaemonStatusResult,
  type DaemonStopResult,
  type DoctorResponse,
  type GcResponse,
  type InterruptResponse,
  type LedgerPageResponse,
  type ModelsResponse,
  type QuotaResponse,
  type SessionArchiveSyncStatus,
  type SessionStatusResponse,
  type ToolCallDetailResponse,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type Turn,
  type TurnsPageResponse,
  type TurnStatusResponse,
  type WaitResponse,
  type WorktreeReclamationEvidence,
  type WorktreeRetentionReason,
} from "@star/protocol";

import {
  createStarClient,
  isStarClientError,
  StarClientError,
  type ExportSessionResult,
  type MilestoneStreamFrame,
  type NodeSetupResult,
  type StarClientErrorCategory,
} from "../client/index.ts";
import { parseIngestTokenFromStdin } from "../shared/node-config.ts";
import {
  createTicketsClient,
  isStarTicketsError,
  type BatchCreateTicketEntryInput,
  type BatchCreateTicketsResult,
  type CheckTicketGraphResult,
  type CreateTicketResult,
  type ForkTicketGraphIdResult,
  type InitTicketGraphResult,
  type ListTicketHistoryResult,
  type ListTicketsResult,
  type ShowTicketResult,
  type StarTicketsErrorCategory,
  type SyncTicketGraphResult,
  type TicketListFilter,
  type UpdateTicketDepsResult,
  type UpdateTicketStatusResult,
} from "../tickets/index.ts";

export type StarCliDependencies = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | AsyncIterable<string | Uint8Array>;
  readonly signal?: AbortSignal;
  readonly settleSignal?: AbortSignal;
  readonly waitTimeoutMs?: number;
};

export type CliSdkFailure = {
  readonly kind: "failure";
  readonly category: StarClientErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type CliSdkResult<T> =
  | { readonly kind: "ok"; readonly data: T }
  | CliSdkFailure;

async function runCliSdkCall<T>(
  deps: StarCliDependencies,
  fn: (client: ReturnType<typeof createStarClient>) => Promise<T>,
): Promise<CliSdkResult<T>> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await fn(client);
    return { kind: "ok", data };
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

export async function fetchModelsCatalog(
  deps: StarCliDependencies,
  input: {
    readonly cwd?: string | undefined;
    readonly refresh: boolean;
    readonly harness?: string | undefined;
  },
): Promise<CliSdkResult<ModelsResponse>> {
  return await runCliSdkCall(deps, (client) =>
    client.listModels(
      {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        refresh: input.refresh,
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    ),
  );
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
            error.category === "node_conflict" ||
            error.category === "config_conflict"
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

export type AbortedCommandResult = {
  readonly kind: "aborted";
  readonly code: string;
  readonly message: string;
  readonly sessionId?: string;
  readonly turnId?: string;
};

function mapClientErrorToDispatchFailure(
  error: StarClientError,
): RejectionResult | AbortedCommandResult {
  if (error.category === "aborted") {
    const existingSessionId =
      typeof error.details?.existingSessionId === "string"
        ? error.details.existingSessionId
        : undefined;
    const existingTurnId =
      typeof error.details?.existingTurnId === "string"
        ? error.details.existingTurnId
        : undefined;
    return {
      kind: "aborted",
      code: error.code,
      message: error.message,
      ...(existingSessionId !== undefined
        ? { sessionId: existingSessionId }
        : {}),
      ...(existingTurnId !== undefined ? { turnId: existingTurnId } : {}),
    };
  }
  return mapClientErrorToRejection(error);
}

export type CreateCommandResult =
  | {
      readonly kind: "created";
      readonly session: AgentSession;
      readonly idempotentReplay: boolean;
      readonly archiveNotice?: ArchiveNotice;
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
    readonly allowNestedDispatch?: boolean | undefined;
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
        ...(input.allowNestedDispatch !== undefined
          ? { allowNestedDispatch: input.allowNestedDispatch }
          : {}),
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
      ...(created.archiveNotice !== undefined
        ? { archiveNotice: created.archiveNotice }
        : {}),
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
      readonly archiveSync?: SessionArchiveSyncStatus;
      readonly archiveNotice?: ArchiveNotice;
    }
  | {
      readonly kind: "completed";
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly idempotentReplay: boolean;
      readonly archiveSync?: SessionArchiveSyncStatus;
      readonly archiveNotice?: ArchiveNotice;
    }
  | RejectionResult
  | AbortedCommandResult
  | {
      readonly kind: "turn_not_completed";
      readonly session: AgentSession;
      readonly turn: Turn;
      readonly archiveSync?: SessionArchiveSyncStatus;
      readonly archiveNotice?: ArchiveNotice;
    };

async function runDispatchCommand(options: {
  readonly deps: StarCliDependencies;
  readonly client?: ReturnType<typeof createStarClient>;
  readonly detach: boolean;
  readonly onDetach: (client: ReturnType<typeof createStarClient>) => Promise<{
    readonly session: AgentSession;
    readonly turn: Turn;
    readonly reused: boolean;
    readonly archiveSync?: SessionArchiveSyncStatus;
    readonly archiveNotice?: ArchiveNotice;
  }>;
  readonly onWait: (client: ReturnType<typeof createStarClient>) => Promise<{
    readonly session: AgentSession;
    readonly turn: Turn;
    readonly reused: boolean;
    readonly archiveSync?: SessionArchiveSyncStatus;
    readonly archiveNotice?: ArchiveNotice;
  }>;
}): Promise<InvokeCommandResult> {
  try {
    const client =
      options.client ??
      createStarClient({
        cwd: options.deps.cwd,
        env: options.deps.env,
      });
    if (options.detach) {
      const accepted = await options.onDetach(client);
      return {
        kind: "accepted_detached",
        session: accepted.session,
        turn: accepted.turn,
        idempotentReplay: accepted.reused,
        ...(accepted.archiveSync !== undefined
          ? { archiveSync: accepted.archiveSync }
          : {}),
        ...(accepted.archiveNotice !== undefined
          ? { archiveNotice: accepted.archiveNotice }
          : {}),
      };
    }
    const settled = await options.onWait(client);
    if (settled.turn.status === "completed") {
      return {
        kind: "completed",
        session: settled.session,
        turn: settled.turn,
        idempotentReplay: settled.reused,
        ...(settled.archiveSync !== undefined
          ? { archiveSync: settled.archiveSync }
          : {}),
        ...(settled.archiveNotice !== undefined
          ? { archiveNotice: settled.archiveNotice }
          : {}),
      };
    }
    return {
      kind: "turn_not_completed",
      session: settled.session,
      turn: settled.turn,
      ...(settled.archiveSync !== undefined
        ? { archiveSync: settled.archiveSync }
        : {}),
      ...(settled.archiveNotice !== undefined
        ? { archiveNotice: settled.archiveNotice }
        : {}),
    };
  } catch (error) {
    if (isStarClientError(error)) {
      return mapClientErrorToDispatchFailure(error);
    }
    throw error;
  }
}

async function resolveDispatchPrompt(
  deps: StarCliDependencies,
  input: {
    readonly prompt?: string | undefined;
    readonly promptStdin?: boolean | undefined;
  },
): Promise<
  | {
      readonly ok: true;
      readonly client: ReturnType<typeof createStarClient>;
      readonly prompt: string;
    }
  | { readonly ok: false; readonly failure: InvokeCommandResult }
> {
  let client: ReturnType<typeof createStarClient>;
  try {
    // Enforce managed-caller rejection before reading stdin so nested callers never consume input.
    client = createStarClient({ cwd: deps.cwd, env: deps.env });
  } catch (error) {
    if (isStarClientError(error)) {
      return { ok: false, failure: mapClientErrorToDispatchFailure(error) };
    }
    throw error;
  }

  if (input.promptStdin === true && input.prompt !== undefined) {
    return {
      ok: false,
      failure: {
        kind: "rejected",
        statusCode: 422,
        code: "CONFLICTING_OPTIONS",
        message: "Cannot specify both '--prompt' and '--prompt-stdin'.",
      },
    };
  }

  if (input.promptStdin === true) {
    const stdinResult = await readPromptFromStdin(deps.stdin, deps.signal);
    if (!stdinResult.ok) {
      if (stdinResult.category === "aborted") {
        return {
          ok: false,
          failure: {
            kind: "aborted",
            code: stdinResult.code,
            message: stdinResult.message,
          },
        };
      }
      return {
        ok: false,
        failure: {
          kind: "rejected",
          statusCode: 422,
          code: stdinResult.code,
          message: stdinResult.message,
        },
      };
    }
    return { ok: true, client, prompt: stdinResult.prompt };
  }

  if (input.prompt !== undefined) {
    return { ok: true, client, prompt: input.prompt };
  }

  return {
    ok: false,
    failure: {
      kind: "rejected",
      statusCode: 422,
      code: "INVALID_ARGUMENT",
      message: "Prompt input is required via '--prompt' or '--prompt-stdin'.",
    },
  };
}

export async function executeSendCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly prompt?: string | undefined;
    readonly promptStdin?: boolean | undefined;
    readonly detach: boolean;
    readonly requestId?: string | undefined;
  },
): Promise<InvokeCommandResult> {
  const resolved = await resolveDispatchPrompt(deps, input);
  if (!resolved.ok) {
    return resolved.failure;
  }
  const payload = {
    sessionId: input.id,
    prompt: resolved.prompt,
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
  };
  return await runDispatchCommand({
    deps,
    client: resolved.client,
    detach: input.detach,
    onDetach: (client) =>
      client.sendTurn(
        payload,
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    onWait: (client) =>
      client.sendTurnAndWait(
        {
          ...payload,
          interruptOnAbort: true,
          ...(deps.waitTimeoutMs !== undefined
            ? { pollSliceMs: deps.waitTimeoutMs }
            : {}),
        },
        {
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          ...(deps.settleSignal !== undefined
            ? { settleSignal: deps.settleSignal }
            : {}),
        },
      ),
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
    readonly prompt?: string | undefined;
    readonly promptStdin?: boolean | undefined;
    readonly detach: boolean;
    readonly allowNestedDispatch?: boolean | undefined;
    readonly requestId?: string | undefined;
  },
): Promise<InvokeCommandResult> {
  const resolved = await resolveDispatchPrompt(deps, input);
  if (!resolved.ok) {
    return resolved.failure;
  }
  const payload = {
    harness: input.harness,
    model: input.model,
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    workspace: input.workspace,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    prompt: resolved.prompt,
    ...(input.allowNestedDispatch !== undefined
      ? { allowNestedDispatch: input.allowNestedDispatch }
      : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
  };
  return await runDispatchCommand({
    deps,
    client: resolved.client,
    detach: input.detach,
    onDetach: (client) =>
      client.invoke(
        payload,
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    onWait: (client) =>
      client.invokeAndWait(
        {
          ...payload,
          interruptOnAbort: true,
          ...(deps.waitTimeoutMs !== undefined
            ? { pollSliceMs: deps.waitTimeoutMs }
            : {}),
        },
        {
          ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
          ...(deps.settleSignal !== undefined
            ? { settleSignal: deps.settleSignal }
            : {}),
        },
      ),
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
    readonly harness?: string | undefined;
    readonly status?: AgentSessionSummaryStatus | undefined;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<ListCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const res = await client.listSessions(
      {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.allRepos || input.all ? { allRepos: true } : {}),
        ...(input.includeClosed || input.all ? { includeClosed: true } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
        ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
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

export type TurnsCommandResult =
  | { readonly kind: "ok"; readonly data: TurnsPageResponse }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
      readonly details?: Readonly<Record<string, unknown>>;
    };

/** Lists compact paginated turn summaries for a local session. */
export async function executeTurnsCommand(
  deps: StarCliDependencies,
  input: {
    readonly sessionId: string;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<TurnsCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.listTurns(
      {
        sessionId: input.sessionId,
        ...(input.limit !== undefined ? { limit: Number(input.limit) } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return { kind: "ok", data };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", message: error.message };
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

export type WaitCommandResult =
  | { readonly kind: "satisfied"; readonly result: WaitResponse }
  | { readonly kind: "unsettled"; readonly result: WaitResponse }
  | { readonly kind: "not_found"; readonly message: string }
  | {
      readonly kind: "conflict";
      readonly code: string;
      readonly message: string;
      readonly sessionId?: string;
    }
  | {
      readonly kind: "aborted";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "failure";
      readonly category: StarClientErrorCategory;
      readonly code: string;
      readonly message: string;
    };

export async function executeWaitCommand(
  deps: StarCliDependencies,
  input: {
    readonly all?: boolean | undefined;
    readonly any?: boolean | undefined;
    readonly timeoutMs?: string | undefined;
    readonly targets: readonly string[];
  },
): Promise<WaitCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const mode = input.any === true ? ("any" as const) : ("all" as const);
    const timeoutMs =
      input.timeoutMs !== undefined
        ? Number(input.timeoutMs)
        : deps.waitTimeoutMs;
    const result = await client.waitForTurns(
      {
        ids: input.targets,
        mode,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    );
    return result.satisfied
      ? { kind: "satisfied", result }
      : { kind: "unsettled", result };
  } catch (error) {
    if (isStarClientError(error)) {
      if (error.category === "not_found") {
        return { kind: "not_found", message: error.message };
      }
      if (error.category === "state_conflict") {
        const existingSessionId = error.details?.["existingSessionId"];
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(typeof existingSessionId === "string"
            ? { sessionId: existingSessionId }
            : {}),
        };
      }
      if (error.category === "aborted") {
        return {
          kind: "aborted",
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

export type CloseCommandResult =
  | {
      readonly kind: "closed";
      readonly session: AgentSession;
      readonly worktreeRetained: boolean;
      readonly worktreePath?: string;
      readonly worktreeRetainedReason?: WorktreeRetentionReason;
      readonly worktreeRetainedDetail?: string;
      readonly preservedGitRef?: string;
      readonly reclamation?: WorktreeReclamationEvidence;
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
      ...(receipt.reclamation !== undefined
        ? { reclamation: receipt.reclamation }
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
): Promise<CliSdkResult<DoctorResponse>> {
  return await runCliSdkCall(deps, (client) =>
    client.doctor(
      {
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    ),
  );
}

export async function executeQuotaCommand(
  deps: StarCliDependencies,
  input: {
    readonly refresh?: boolean | undefined;
    readonly harness?: string | undefined;
  },
): Promise<CliSdkResult<QuotaResponse>> {
  return await runCliSdkCall(deps, (client) =>
    client.getQuota(
      {
        ...(input.refresh !== undefined ? { refresh: input.refresh } : {}),
        ...(input.harness !== undefined ? { harness: input.harness } : {}),
      },
      deps.signal !== undefined ? { signal: deps.signal } : undefined,
    ),
  );
}

export type DaemonCommandFailure = {
  readonly kind: "failure";
  readonly category: StarClientErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type DaemonCommandResult =
  | { readonly kind: "ok"; readonly status: DaemonStatusResult }
  | DaemonCommandFailure;

export type DaemonStopCommandResult =
  | { readonly kind: "ok"; readonly result: DaemonStopResult }
  | DaemonCommandFailure;

async function runDaemonLifecycleSdkCall<T>(
  deps: StarCliDependencies,
  fn: (client: ReturnType<typeof createStarClient>) => Promise<T>,
  wrapOk: (value: T) => DaemonCommandResult | DaemonStopCommandResult,
): Promise<DaemonCommandResult | DaemonStopCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const value = await fn(client);
    return wrapOk(value);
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
  return (await runDaemonLifecycleSdkCall(
    deps,
    (client) =>
      client.getDaemonStatus(
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    (status) => ({ kind: "ok", status }),
  )) as DaemonCommandResult;
}

export async function executeDaemonStartCommand(
  deps: StarCliDependencies,
): Promise<DaemonCommandResult> {
  return (await runDaemonLifecycleSdkCall(
    deps,
    (client) =>
      client.startDaemon(
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    (status) => ({ kind: "ok", status }),
  )) as DaemonCommandResult;
}

export async function executeDaemonStopCommand(
  deps: StarCliDependencies,
): Promise<DaemonStopCommandResult> {
  return (await runDaemonLifecycleSdkCall(
    deps,
    (client) =>
      client.stopDaemon(
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    (result) => ({ kind: "ok", result }),
  )) as DaemonStopCommandResult;
}

export async function executeDaemonRestartCommand(
  deps: StarCliDependencies,
): Promise<DaemonCommandResult> {
  return (await runDaemonLifecycleSdkCall(
    deps,
    (client) =>
      client.restartDaemon(
        deps.signal !== undefined ? { signal: deps.signal } : undefined,
      ),
    (status) => ({ kind: "ok", status }),
  )) as DaemonCommandResult;
}

const MAX_STDIN_TOKEN_BYTES = 16 * 1024;
const MAX_STDIN_PROMPT_BYTES = 16 * 1024 * 1024;

function invokeOptionalControl(target: object, method: string): void {
  const fn: unknown = Reflect.get(target, method);
  if (typeof fn === "function") {
    Reflect.apply(fn, target, []);
  }
}

function stopStdinStream(
  stdin: AsyncIterable<string | Uint8Array>,
  iterator: AsyncIterator<string | Uint8Array>,
): void {
  invokeOptionalControl(stdin, "pause");
  invokeOptionalControl(stdin, "destroy");
  invokeOptionalControl(stdin, "unref");
  void iterator.return?.().catch(() => {});
}

async function readRawStdin<TErrorCode extends string>(
  stdin: string | AsyncIterable<string | Uint8Array> | undefined,
  signal: AbortSignal | undefined,
  options: {
    readonly maxBytes: number;
    readonly errorCode: TErrorCode;
    readonly subject: string;
    readonly ttyMessage: string;
    readonly tooLargeMessage: string;
  },
): Promise<
  | { readonly ok: true; readonly raw: string }
  | {
      readonly ok: false;
      readonly category: "invalid_argument" | "aborted";
      readonly code: TErrorCode | "OPERATION_ABORTED";
      readonly message: string;
    }
> {
  if (signal?.aborted) {
    return {
      ok: false,
      category: "aborted",
      code: "OPERATION_ABORTED",
      message: `Reading ${options.subject} from stdin was aborted.`,
    };
  }
  if (stdin === undefined) {
    return {
      ok: false,
      category: "invalid_argument",
      code: options.errorCode,
      message: `No stdin stream available to read ${options.subject}.`,
    };
  }
  if (typeof stdin === "string") {
    if (Buffer.byteLength(stdin, "utf8") > options.maxBytes) {
      return {
        ok: false,
        category: "invalid_argument",
        code: options.errorCode,
        message: options.tooLargeMessage,
      };
    }
    return { ok: true, raw: stdin };
  }
  if (
    "isTTY" in stdin &&
    (stdin as { readonly isTTY?: unknown }).isTTY === true
  ) {
    return {
      ok: false,
      category: "invalid_argument",
      code: options.errorCode,
      message: options.ttyMessage,
    };
  }

  const decoder = new TextDecoder("utf8", { fatal: true });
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

  try {
    while (true) {
      const step = await nextOrAbort();
      if (step.aborted) {
        stopStdinStream(stdin, iterator);
        return {
          ok: false,
          category: "aborted",
          code: "OPERATION_ABORTED",
          message: `Reading ${options.subject} from stdin was aborted.`,
        };
      }
      if (step.result.done) {
        break;
      }
      const chunk = step.result.value;
      if (typeof chunk === "string") {
        totalBytes += Buffer.byteLength(chunk, "utf8");
        if (totalBytes > options.maxBytes) {
          stopStdinStream(stdin, iterator);
          return {
            ok: false,
            category: "invalid_argument",
            code: options.errorCode,
            message: options.tooLargeMessage,
          };
        }
        raw += decoder.decode();
        raw += chunk;
      } else {
        totalBytes += chunk.byteLength;
        if (totalBytes > options.maxBytes) {
          stopStdinStream(stdin, iterator);
          return {
            ok: false,
            category: "invalid_argument",
            code: options.errorCode,
            message: options.tooLargeMessage,
          };
        }
        raw += decoder.decode(chunk, { stream: true });
      }
    }
    raw += decoder.decode();
    return { ok: true, raw };
  } catch {
    stopStdinStream(stdin, iterator);
    if (signal?.aborted) {
      return {
        ok: false,
        category: "aborted",
        code: "OPERATION_ABORTED",
        message: `Reading ${options.subject} from stdin was aborted.`,
      };
    }
    return {
      ok: false,
      category: "invalid_argument",
      code: options.errorCode,
      message: `Failed reading ${options.subject} from stdin.`,
    };
  }
}

/**
 * Reads a prompt verbatim from piped or redirected stdin as UTF-8.
 * Preserves leading/trailing whitespace, internal newlines, and trailing line endings,
 * while rejecting empty streams, interactive TTYs, oversized payloads, and aborts.
 */
export async function readPromptFromStdin(
  stdin: string | AsyncIterable<string | Uint8Array> | undefined,
  signal?: AbortSignal,
): Promise<
  | { readonly ok: true; readonly prompt: string }
  | {
      readonly ok: false;
      readonly category: "invalid_argument" | "aborted";
      readonly code: "INVALID_ARGUMENT" | "OPERATION_ABORTED";
      readonly message: string;
    }
> {
  const res = await readRawStdin(stdin, signal, {
    maxBytes: MAX_STDIN_PROMPT_BYTES,
    errorCode: "INVALID_ARGUMENT",
    subject: "prompt",
    ttyMessage:
      "Prompt must be piped or redirected via stdin when --prompt-stdin is specified; interactive prompting is not supported.",
    tooLargeMessage: `Prompt read from stdin exceeds maximum size (${String(MAX_STDIN_PROMPT_BYTES)} bytes).`,
  });
  if (!res.ok) {
    return res;
  }
  if (res.raw.length === 0) {
    return {
      ok: false,
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Prompt read from stdin must not be empty.",
    };
  }
  return { ok: true, prompt: res.raw };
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
  const res = await readRawStdin(stdin, signal, {
    maxBytes: MAX_STDIN_TOKEN_BYTES,
    errorCode: "INVALID_INGEST_TOKEN",
    subject: "ingest token",
    ttyMessage:
      "Ingest token must be piped via stdin when --token-stdin is specified; interactive prompting is not supported.",
    tooLargeMessage: "Ingest token read from stdin exceeds maximum length.",
  });
  if (!res.ok) {
    return res;
  }
  return parseIngestTokenFromStdin(res.raw);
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

export type ToolsCommandResult =
  | { readonly kind: "ok"; readonly data: ToolsPageResponse }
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

async function executePagedClientQuery<T>(
  deps: StarCliDependencies,
  run: (
    client: ReturnType<typeof createStarClient>,
    options: { readonly signal: AbortSignal } | undefined,
  ) => Promise<T>,
): Promise<
  | { readonly kind: "ok"; readonly data: T }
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
    }
> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await run(
      client,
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

export async function executeToolsCommand(
  deps: StarCliDependencies,
  input: {
    readonly id: string;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<ToolsCommandResult> {
  const limit = input.limit !== undefined ? Number(input.limit) : undefined;
  return await executePagedClientQuery(deps, (client, reqOptions) =>
    client.listToolCalls(
      {
        id: input.id,
        ...(limit !== undefined ? { limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      reqOptions,
    ),
  );
}

export type ToolCommandResult =
  | { readonly kind: "ok"; readonly data: ToolCallDetailResponse }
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

export async function executeToolCommand(
  deps: StarCliDependencies,
  input: { readonly id: string; readonly toolCallId: string },
): Promise<ToolCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.getToolCall(
      {
        id: input.id,
        toolCallId: input.toolCallId,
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
        const sessionId =
          typeof error.details?.sessionId === "string"
            ? error.details.sessionId
            : typeof error.details?.existingSessionId === "string"
              ? error.details.existingSessionId
              : undefined;
        const turnId =
          typeof error.details?.existingTurnId === "string"
            ? error.details.existingTurnId
            : typeof error.details?.turnId === "string"
              ? error.details.turnId
              : undefined;
        return {
          kind: "conflict",
          code: error.code,
          message: error.message,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(turnId !== undefined ? { turnId } : {}),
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

export type TranscriptCommandResult =
  | { readonly kind: "ok"; readonly data: TranscriptPageResponse }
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
  input: {
    readonly id: string;
    readonly turn?: string | undefined;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<TranscriptCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const limit = input.limit !== undefined ? Number(input.limit) : undefined;
    const data = await client.listTranscript(
      {
        id: input.id,
        ...(input.turn !== undefined ? { turnId: input.turn } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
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
  | { readonly kind: "ok"; readonly data: LedgerPageResponse }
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
  input: {
    readonly id: string;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<LedgerCommandResult> {
  const limit = input.limit !== undefined ? Number(input.limit) : undefined;
  return await executePagedClientQuery(deps, (client, reqOptions) =>
    client.listLedger(
      {
        id: input.id,
        ...(limit !== undefined ? { limit } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      },
      reqOptions,
    ),
  );
}

export type ExportCommandResult =
  | { readonly kind: "ok"; readonly data: ExportSessionResult }
  | {
      readonly kind: "not_found";
      readonly code: string;
      readonly message: string;
    }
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

export async function executeExportCommand(
  deps: StarCliDependencies,
  input: {
    readonly session: string;
    readonly out: string;
    readonly strict?: boolean | undefined;
  },
): Promise<ExportCommandResult> {
  try {
    const client = createStarClient({ cwd: deps.cwd, env: deps.env });
    const data = await client.exportSession(
      {
        sessionId: input.session,
        outputDir: input.out,
        ...(input.strict !== undefined ? { strict: input.strict } : {}),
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
        return { kind: "conflict", code: error.code, message: error.message };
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

export type TicketsCliFailure = {
  readonly kind: "failure";
  readonly category: StarTicketsErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
};

export type TicketsCliResult<T> =
  | { readonly kind: "ok"; readonly data: T }
  | TicketsCliFailure;

async function runTicketsSdkCall<T>(
  deps: StarCliDependencies,
  fn: (client: ReturnType<typeof createTicketsClient>) => Promise<T>,
): Promise<TicketsCliResult<T>> {
  try {
    const client = createTicketsClient({ cwd: deps.cwd, env: deps.env });
    const data = await fn(client);
    return { kind: "ok", data };
  } catch (error) {
    if (isStarTicketsError(error)) {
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

async function readTicketBodyFromStdin(
  stdin: string | AsyncIterable<string | Uint8Array> | undefined,
  signal: AbortSignal | undefined,
): Promise<
  | { readonly ok: true; readonly body: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_ARGUMENT" | "OPERATION_ABORTED";
      readonly message: string;
    }
> {
  const res = await readRawStdin(stdin, signal, {
    maxBytes: MAX_STDIN_PROMPT_BYTES,
    errorCode: "INVALID_ARGUMENT",
    subject: "ticket body",
    ttyMessage:
      "Ticket body must be piped or redirected via stdin when --body-stdin is specified; interactive input is not supported.",
    tooLargeMessage: `Ticket body read from stdin exceeds maximum size (${String(MAX_STDIN_PROMPT_BYTES)} bytes).`,
  });
  if (!res.ok) {
    return res;
  }
  if (res.raw.length === 0) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "Ticket body read from stdin must not be empty.",
    };
  }
  return { ok: true, body: res.raw };
}

export function executeTicketsInitCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
    readonly ticketsDir: string;
    readonly completedStatus: readonly string[];
  },
): Promise<TicketsCliResult<InitTicketGraphResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.initGraph({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ticketsDir: input.ticketsDir,
      completedStatuses: input.completedStatus,
    }),
  );
}

export async function executeTicketsCreateCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
    readonly id?: string | undefined;
    readonly status: string;
    readonly blockedBy: readonly string[];
    readonly body?: string | undefined;
    readonly bodyStdin?: boolean | undefined;
    readonly filename?: string | undefined;
  },
): Promise<
  | TicketsCliResult<CreateTicketResult>
  | {
      readonly kind: "aborted";
      readonly code: string;
      readonly message: string;
    }
> {
  let body = input.body;
  if (input.bodyStdin === true) {
    const stdinResult = await readTicketBodyFromStdin(deps.stdin, deps.signal);
    if (!stdinResult.ok) {
      if (stdinResult.code === "OPERATION_ABORTED") {
        return {
          kind: "aborted",
          code: stdinResult.code,
          message: stdinResult.message,
        };
      }
      return {
        kind: "failure",
        category: "invalid_argument",
        code: stdinResult.code,
        message: stdinResult.message,
      };
    }
    body = stdinResult.body;
  }

  return runTicketsSdkCall(deps, (client) =>
    client.createTicket({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ...(input.id !== undefined ? { id: input.id } : {}),
      status: input.status,
      blockedBy: input.blockedBy,
      ...(body !== undefined ? { body } : {}),
      ...(input.filename !== undefined ? { filename: input.filename } : {}),
    }),
  );
}

async function readTicketBatchJsonFromStdin(
  stdin: string | AsyncIterable<string | Uint8Array> | undefined,
  signal: AbortSignal | undefined,
): Promise<
  | { readonly ok: true; readonly raw: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_ARGUMENT" | "OPERATION_ABORTED";
      readonly message: string;
    }
> {
  const res = await readRawStdin(stdin, signal, {
    maxBytes: MAX_STDIN_PROMPT_BYTES,
    errorCode: "INVALID_ARGUMENT",
    subject: "ticket batch input",
    ttyMessage:
      "Batch ticket JSON must be piped or redirected via stdin when --input-stdin is specified; interactive input is not supported.",
    tooLargeMessage: `Batch ticket JSON read from stdin exceeds maximum size (${String(MAX_STDIN_PROMPT_BYTES)} bytes).`,
  });
  if (!res.ok) {
    return res;
  }
  if (res.raw.trim().length === 0) {
    return {
      ok: false,
      code: "INVALID_ARGUMENT",
      message: "Batch ticket JSON read from stdin must not be empty.",
    };
  }
  return { ok: true, raw: res.raw };
}

function readTicketBatchJsonFromFile(
  cwd: string,
  fileArg: string,
):
  | { readonly ok: true; readonly raw: string }
  | { readonly ok: false; readonly failure: TicketsCliFailure } {
  const resolvedPath = path.resolve(cwd, fileArg);
  let stats;
  try {
    stats = statSync(resolvedPath);
  } catch (error) {
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : undefined;
    const isMissing = code === "ENOENT" || code === "ENOTDIR";
    return {
      ok: false,
      failure: {
        kind: "failure",
        category: isMissing ? "not_found" : "storage_error",
        code: isMissing ? "INPUT_FILE_NOT_FOUND" : "TICKET_STORAGE_ERROR",
        message: isMissing
          ? `Batch ticket input file not found at '${resolvedPath}'.`
          : `Failed to inspect batch ticket input file '${resolvedPath}'.`,
        details: { filePath: resolvedPath },
      },
    };
  }
  if (!stats.isFile()) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: `Batch ticket input path '${resolvedPath}' is not a regular file.`,
        details: { filePath: resolvedPath, field: "input" },
      },
    };
  }
  if (stats.size > MAX_STDIN_PROMPT_BYTES) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: `Batch ticket input file '${resolvedPath}' exceeds maximum size (${String(MAX_STDIN_PROMPT_BYTES)} bytes).`,
        details: { filePath: resolvedPath, field: "input" },
      },
    };
  }
  try {
    return { ok: true, raw: readFileSync(resolvedPath, "utf8") };
  } catch (error) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        category: "storage_error",
        code: "TICKET_STORAGE_ERROR",
        message: `Failed to read batch ticket input file '${resolvedPath}': ${error instanceof Error ? error.message : String(error)}`,
        details: { filePath: resolvedPath },
      },
    };
  }
}

export async function executeTicketsBatchCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
    readonly input?: string | undefined;
    readonly inputStdin?: boolean | undefined;
  },
): Promise<
  | TicketsCliResult<BatchCreateTicketsResult>
  | {
      readonly kind: "aborted";
      readonly code: string;
      readonly message: string;
    }
> {
  let rawJson: string;
  if (input.inputStdin === true) {
    const stdinResult = await readTicketBatchJsonFromStdin(
      deps.stdin,
      deps.signal,
    );
    if (!stdinResult.ok) {
      if (stdinResult.code === "OPERATION_ABORTED") {
        return {
          kind: "aborted",
          code: stdinResult.code,
          message: stdinResult.message,
        };
      }
      return {
        kind: "failure",
        category: "invalid_argument",
        code: stdinResult.code,
        message: stdinResult.message,
      };
    }
    rawJson = stdinResult.raw;
  } else if (input.input !== undefined) {
    const fileResult = readTicketBatchJsonFromFile(deps.cwd, input.input);
    if (!fileResult.ok) {
      return fileResult.failure;
    }
    rawJson = fileResult.raw;
  } else {
    return {
      kind: "failure",
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Specify either --input <file> or --input-stdin.",
      details: { field: "input" },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (error) {
    return {
      kind: "failure",
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid JSON in batch ticket input: ${error instanceof Error ? error.message : String(error)}`,
      details: { field: "input" },
    };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      kind: "failure",
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        "Batch ticket input must be a JSON object with a 'tickets' array.",
      details: { field: "tickets" },
    };
  }
  const rootRecord = parsed as Record<string, unknown>;
  for (const key of Object.keys(rootRecord)) {
    if (key !== "tickets") {
      return {
        kind: "failure",
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: `Unknown top-level field '${key}' in batch ticket input; expected only 'tickets'.`,
        details: { field: key },
      };
    }
  }
  if (!Array.isArray(rootRecord.tickets)) {
    return {
      kind: "failure",
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        "Batch ticket input must contain a 'tickets' array with at least one entry.",
      details: { field: "tickets" },
    };
  }

  return runTicketsSdkCall(deps, (client) =>
    client.batchCreateTickets({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      tickets: rootRecord.tickets as readonly BatchCreateTicketEntryInput[],
    }),
  );
}

export function executeTicketsShowCommand(
  deps: StarCliDependencies,
  input: {
    readonly ticketId: string;
    readonly config?: string | undefined;
  },
): Promise<TicketsCliResult<ShowTicketResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.showTicket({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ticketId: input.ticketId,
    }),
  );
}

export function executeTicketsCheckCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
  },
): Promise<TicketsCliResult<CheckTicketGraphResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.checkGraph(
      input.config !== undefined ? { configPath: input.config } : undefined,
    ),
  );
}

export function executeTicketsListCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
    readonly filter?: TicketListFilter | undefined;
    readonly status?: string | undefined;
  },
): Promise<TicketsCliResult<ListTicketsResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.listTickets({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ...(input.filter !== undefined ? { filter: input.filter } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    }),
  );
}

export function executeTicketsStatusCommand(
  deps: StarCliDependencies,
  input: {
    readonly ticketIds: readonly string[];
    readonly config?: string | undefined;
    readonly status: string;
  },
): Promise<TicketsCliResult<UpdateTicketStatusResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.updateTicketStatus({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ticketIds: input.ticketIds,
      status: input.status,
    }),
  );
}

export function executeTicketsDepsCommand(
  deps: StarCliDependencies,
  input: {
    readonly ticketId: string;
    readonly config?: string | undefined;
    readonly set: readonly string[];
    readonly clear: boolean;
  },
): Promise<TicketsCliResult<UpdateTicketDepsResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.updateTicketDeps({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ticketId: input.ticketId,
      blockedBy: input.clear ? [] : input.set,
    }),
  );
}

export function executeTicketsHistoryCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
    readonly graphId?: string | undefined;
    readonly turn?: string | undefined;
    readonly replica?: string | undefined;
    readonly ticket?: string | undefined;
    readonly includeContent?: boolean | undefined;
    readonly limit?: string | undefined;
    readonly cursor?: string | undefined;
  },
): Promise<TicketsCliResult<ListTicketHistoryResult>> {
  const limit =
    input.limit !== undefined ? Number.parseInt(input.limit, 10) : undefined;
  return runTicketsSdkCall(deps, (client) =>
    client.listHistory({
      ...(input.config !== undefined ? { configPath: input.config } : {}),
      ...(input.graphId !== undefined ? { graphId: input.graphId } : {}),
      ...(input.turn !== undefined ? { turnId: input.turn } : {}),
      ...(input.replica !== undefined ? { copyRoot: input.replica } : {}),
      ...(input.ticket !== undefined ? { ticketId: input.ticket } : {}),
      ...(input.includeContent !== undefined
        ? { includeContent: input.includeContent }
        : {}),
      ...(limit !== undefined ? { limit } : {}),
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    }),
  );
}

export function executeTicketsForkIdCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
  },
): Promise<TicketsCliResult<ForkTicketGraphIdResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.forkGraphId(
      input.config !== undefined ? { configPath: input.config } : {},
    ),
  );
}

export function executeTicketsSyncCommand(
  deps: StarCliDependencies,
  input: {
    readonly config?: string | undefined;
  },
): Promise<TicketsCliResult<SyncTicketGraphResult>> {
  return runTicketsSdkCall(deps, (client) =>
    client.syncGraph(
      input.config !== undefined ? { configPath: input.config } : {},
    ),
  );
}
