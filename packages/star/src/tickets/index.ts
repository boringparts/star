import { StarTicketsError } from "./errors.ts";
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
import {
  assertSupportedStateDir,
  resolveTicketsStateDirRealpath,
  type PendingArchiveObservationHook,
  type TicketHistoryContext,
} from "./history-store.ts";
import {
  assertManagedTurnHistoryAuthorized,
  resolveManagedWriteOrigin,
  resolveTicketArchiveMetaFromDaemon,
} from "./origin.ts";
import { finalizeTicketArchiveObservation } from "./outbox-bridge.ts";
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
  ArchiveNotice,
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
  TicketArchiveStatus,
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
 * Creates a local ticket graph client that reads and writes ticket graph
 * configuration and Markdown files directly (storing local history in
 * `<stateDir>/tickets.sqlite`). Pure local, paused, and destination-conflict
 * operations never touch `star.sqlite` or start a daemon; when the node's
 * effective archive setting targets a Hub, accepted observations are enqueued
 * into `star.sqlite`'s outbox and delivery is woken asynchronously.
 */
export function createTicketsClient(
  options?: StarTicketsClientOptions,
): StarTicketsClient {
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;
  const resolveHistoryContext = (): TicketHistoryContext => ({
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
    assertSupportedStateDir(stateDirRealpath);
    const [writeOrigin, resolvedArchiveMeta] = await Promise.all([
      resolveManagedWriteOrigin(env, stateDirRealpath),
      resolveTicketArchiveMetaFromDaemon(env, stateDirRealpath),
    ]);
    return {
      stateDirRealpath,
      env,
      ...(writeOrigin !== undefined ? { writeOrigin } : {}),
      ...(resolvedArchiveMeta !== undefined ? { resolvedArchiveMeta } : {}),
    };
  };

  const runWriteWithArchive = async <T extends object>(
    fn: (historyContext: TicketHistoryContext) => T,
  ): Promise<T> => {
    let pending: PendingArchiveObservationHook | undefined;
    const base = await resolveWriteHistoryContext();
    const historyContext: TicketHistoryContext = {
      ...base,
      onObservationRecorded: (obs) => {
        pending = obs;
      },
    };
    try {
      const result = fn(historyContext);
      const archive = await finalizeTicketArchiveObservation(
        base.stateDirRealpath,
        base.env,
        pending,
      );
      return {
        ...result,
        ...(archive.archiveStatus !== undefined
          ? { archiveStatus: archive.archiveStatus }
          : {}),
        ...(archive.archiveNotice !== undefined
          ? { archiveNotice: archive.archiveNotice }
          : {}),
      };
    } catch (error) {
      if (pending !== undefined) {
        const archive = await finalizeTicketArchiveObservation(
          base.stateDirRealpath,
          base.env,
          pending,
        );
        if (error instanceof StarTicketsError) {
          throw new StarTicketsError({
            category: error.category,
            code: error.code,
            message: error.message,
            details: {
              ...error.details,
              ...(archive.archiveStatus !== undefined
                ? { archiveStatus: archive.archiveStatus }
                : {}),
              ...(archive.archiveNotice !== undefined
                ? { archiveNotice: archive.archiveNotice }
                : {}),
            },
            cause: error.cause ?? error,
          });
        }
      }
      throw error;
    }
  };

  return {
    initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult> {
      return runWriteWithArchive((ctx) => initGraph(cwd, input, ctx));
    },
    checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult> {
      return Promise.resolve().then(() => checkGraph(cwd, input));
    },
    createTicket(input: CreateTicketInput): Promise<CreateTicketResult> {
      return runWriteWithArchive((ctx) => createTicket(cwd, input, ctx));
    },
    batchCreateTickets(
      input: BatchCreateTicketsInput,
    ): Promise<BatchCreateTicketsResult> {
      return runWriteWithArchive((ctx) => batchCreateTickets(cwd, input, ctx));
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
      return runWriteWithArchive((ctx) => updateTicketStatus(cwd, input, ctx));
    },
    updateTicketDeps(
      input: UpdateTicketDepsInput,
    ): Promise<UpdateTicketDepsResult> {
      return runWriteWithArchive((ctx) => updateTicketDeps(cwd, input, ctx));
    },
    listHistory(
      input?: ListTicketHistoryInput,
    ): Promise<ListTicketHistoryResult> {
      return Promise.resolve().then(async () => {
        const stateDirRealpath = resolveTicketsStateDirRealpath(
          cwd,
          options?.stateDir,
          env,
        );
        assertSupportedStateDir(stateDirRealpath);
        if (input?.turnId !== undefined) {
          await assertManagedTurnHistoryAuthorized(env, () => stateDirRealpath);
        }
        return listHistory(cwd, input, resolveHistoryContext());
      });
    },
    forkGraphId(
      input?: ForkTicketGraphIdInput,
    ): Promise<ForkTicketGraphIdResult> {
      return runWriteWithArchive((ctx) => forkGraphId(cwd, input, ctx));
    },
    syncGraph(input?: SyncTicketGraphInput): Promise<SyncTicketGraphResult> {
      return runWriteWithArchive((ctx) => syncGraph(cwd, input, ctx));
    },
  };
}
