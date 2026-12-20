import {
  batchCreateTickets,
  checkGraph,
  createTicket,
  forkGraphId,
  initGraph,
  listHistory,
  listTickets,
  showTicket,
  syncGraph,
  updateTicketDeps,
  updateTicketStatus,
} from "./graph.ts";
import { resolveTicketsStateDirRealpath } from "./history-store.ts";
import {
  assertManagedTurnHistoryAuthorized,
  resolveManagedWriteOrigin,
} from "./origin.ts";
import type {
  BatchCreateTicketsInput,
  BatchCreateTicketsResult,
  CheckTicketGraphInput,
  CheckTicketGraphResult,
  CreateTicketInput,
  CreateTicketResult,
  ForkTicketGraphIdInput,
  ForkTicketGraphIdResult,
  InitTicketGraphInput,
  InitTicketGraphResult,
  ListTicketHistoryInput,
  ListTicketHistoryResult,
  ListTicketsInput,
  ListTicketsResult,
  ShowTicketInput,
  ShowTicketResult,
  StarTicketsClient,
  StarTicketsClientOptions,
  SyncTicketGraphInput,
  SyncTicketGraphResult,
  UpdateTicketDepsInput,
  UpdateTicketDepsResult,
  UpdateTicketStatusInput,
  UpdateTicketStatusResult,
} from "./types.ts";

export {
  isStarTicketsError,
  StarTicketsError,
  type StarTicketsErrorCategory,
  type StarTicketsErrorInit,
} from "./errors.ts";
export type {
  BatchCreateTicketEntryInput,
  BatchCreateTicketFileState,
  BatchCreateTicketItemResult,
  BatchCreateTicketsInput,
  BatchCreateTicketsResult,
  CheckTicketGraphInput,
  CheckTicketGraphResult,
  CreateTicketInput,
  CreateTicketResult,
  ForkTicketGraphIdInput,
  ForkTicketGraphIdResult,
  InitTicketGraphInput,
  InitTicketGraphResult,
  ListTicketHistoryInput,
  ListTicketHistoryResult,
  ListTicketsInput,
  ListTicketsResult,
  ShowTicketInput,
  ShowTicketResult,
  StarTicketsClient,
  StarTicketsClientOptions,
  SyncTicketGraphInput,
  SyncTicketGraphResult,
  TicketBatchIssue,
  TicketBatchIssueCode,
  TicketBatchRef,
  TicketGraphConfig,
  TicketGraphId,
  TicketGraphIssue,
  TicketGraphIssueCode,
  TicketHistoryError,
  TicketHistoryFileState,
  TicketHistoryGap,
  TicketHistoryItem,
  TicketHistoryItemMetadata,
  TicketHistoryObservation,
  TicketHistoryState,
  TicketId,
  TicketListFilter,
  TicketObservationCompleteness,
  TicketObservationDetails,
  TicketObservationId,
  TicketObservationOperation,
  TicketObservationResultStatus,
  TicketRecord,
  TicketStatus,
  TicketSummary,
  UpdateTicketDepsInput,
  UpdateTicketDepsResult,
  UpdateTicketStatusFileState,
  UpdateTicketStatusInput,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
} from "./types.ts";

/**
 * Creates a pure local ticket graph client that reads and writes ticket graph
 * configuration and Markdown files directly (storing local history in
 * `<stateDir>/tickets.sqlite`) without starting a Star daemon.
 */
export function createTicketsClient(
  options?: StarTicketsClientOptions,
): StarTicketsClient {
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const resolveHistoryContext = () => ({
    stateDirRealpath: resolveTicketsStateDirRealpath(
      cwd,
      options?.stateDir,
      env,
    ),
    env,
  });
  const resolveWriteHistoryContext = async () => {
    const stateDirRealpath = resolveTicketsStateDirRealpath(
      cwd,
      options?.stateDir,
      env,
    );
    const writeOrigin = await resolveManagedWriteOrigin(env, stateDirRealpath);
    return {
      stateDirRealpath,
      env,
      ...(writeOrigin !== undefined ? { writeOrigin } : {}),
    };
  };

  return {
    initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        initGraph(cwd, input, ctx),
      );
    },
    checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult> {
      return Promise.resolve().then(() => checkGraph(cwd, input));
    },
    createTicket(input: CreateTicketInput): Promise<CreateTicketResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        createTicket(cwd, input, ctx),
      );
    },
    batchCreateTickets(
      input: BatchCreateTicketsInput,
    ): Promise<BatchCreateTicketsResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        batchCreateTickets(cwd, input, ctx),
      );
    },
    showTicket(input: ShowTicketInput): Promise<ShowTicketResult> {
      return Promise.resolve().then(() => showTicket(cwd, input));
    },
    listTickets(input?: ListTicketsInput): Promise<ListTicketsResult> {
      return Promise.resolve().then(() => listTickets(cwd, input));
    },
    updateTicketStatus(
      input: UpdateTicketStatusInput,
    ): Promise<UpdateTicketStatusResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        updateTicketStatus(cwd, input, ctx),
      );
    },
    updateTicketDeps(
      input: UpdateTicketDepsInput,
    ): Promise<UpdateTicketDepsResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        updateTicketDeps(cwd, input, ctx),
      );
    },
    listHistory(
      input?: ListTicketHistoryInput,
    ): Promise<ListTicketHistoryResult> {
      return Promise.resolve().then(async () => {
        if (input?.turnId !== undefined) {
          await assertManagedTurnHistoryAuthorized(env, () =>
            resolveTicketsStateDirRealpath(cwd, options?.stateDir, env),
          );
        }
        return listHistory(cwd, input, resolveHistoryContext());
      });
    },
    forkGraphId(
      input?: ForkTicketGraphIdInput,
    ): Promise<ForkTicketGraphIdResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        forkGraphId(cwd, input, ctx),
      );
    },
    syncGraph(input?: SyncTicketGraphInput): Promise<SyncTicketGraphResult> {
      return resolveWriteHistoryContext().then((ctx) =>
        syncGraph(cwd, input, ctx),
      );
    },
  };
}
