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

  return {
    initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult> {
      return Promise.resolve().then(() =>
        initGraph(cwd, input, resolveHistoryContext()),
      );
    },
    checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult> {
      return Promise.resolve().then(() => checkGraph(cwd, input));
    },
    createTicket(input: CreateTicketInput): Promise<CreateTicketResult> {
      return Promise.resolve().then(() =>
        createTicket(cwd, input, resolveHistoryContext()),
      );
    },
    batchCreateTickets(
      input: BatchCreateTicketsInput,
    ): Promise<BatchCreateTicketsResult> {
      return Promise.resolve().then(() =>
        batchCreateTickets(cwd, input, resolveHistoryContext()),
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
      return Promise.resolve().then(() =>
        updateTicketStatus(cwd, input, resolveHistoryContext()),
      );
    },
    updateTicketDeps(
      input: UpdateTicketDepsInput,
    ): Promise<UpdateTicketDepsResult> {
      return Promise.resolve().then(() =>
        updateTicketDeps(cwd, input, resolveHistoryContext()),
      );
    },
    listHistory(
      input?: ListTicketHistoryInput,
    ): Promise<ListTicketHistoryResult> {
      return Promise.resolve().then(() =>
        listHistory(cwd, input, resolveHistoryContext()),
      );
    },
    forkGraphId(
      input?: ForkTicketGraphIdInput,
    ): Promise<ForkTicketGraphIdResult> {
      return Promise.resolve().then(() =>
        forkGraphId(cwd, input, resolveHistoryContext()),
      );
    },
    syncGraph(input?: SyncTicketGraphInput): Promise<SyncTicketGraphResult> {
      return Promise.resolve().then(() =>
        syncGraph(cwd, input, resolveHistoryContext()),
      );
    },
  };
}
