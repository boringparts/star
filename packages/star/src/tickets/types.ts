import type {
  ArchiveNotice,
  CheckTicketGraphResult,
  InitTicketGraphResult,
  ListTicketHistoryResult,
  ListTicketsResult,
  SyncTicketGraphResult,
  TicketArchiveStatus,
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
  TicketStatus,
  TicketSummary,
  UpdateTicketDepsResult,
  UpdateTicketStatusFileState,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
} from "@star/protocol";

export type {
  ArchiveNotice,
  CheckTicketGraphResult,
  InitTicketGraphResult,
  ListTicketHistoryResult,
  ListTicketsResult,
  SyncTicketGraphResult,
  TicketArchiveStatus,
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
  TicketStatus,
  TicketSummary,
  UpdateTicketDepsResult,
  UpdateTicketStatusFileState,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
};

export type StarTicketsClientOptions = {
  readonly cwd?: string | undefined;
  readonly stateDir?: string | undefined;
  readonly socketPath?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
};

export type InitTicketGraphInput = {
  readonly configPath?: string | undefined;
  readonly ticketsDir?: string | undefined;
  readonly completedStatuses: readonly string[];
};

export type CheckTicketGraphInput = {
  readonly configPath?: string | undefined;
};

export type ListTicketsInput = {
  readonly configPath?: string | undefined;
  readonly filter?: TicketListFilter | undefined;
  readonly status?: string | undefined;
};

export type UpdateTicketStatusInput = {
  readonly configPath?: string | undefined;
  readonly ticketIds: readonly string[];
  readonly status: string;
};

export type UpdateTicketDepsInput = {
  readonly configPath?: string | undefined;
  readonly ticketId: string;
  readonly blockedBy: readonly string[];
};

export type ListTicketHistoryInput = {
  readonly configPath?: string | undefined;
  readonly ticketGraphId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly copyRoot?: string | undefined;
  readonly ticketId?: string | undefined;
  readonly includeContent?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
};

export type SyncTicketGraphInput = {
  readonly configPath?: string | undefined;
};

export interface StarTicketsClient {
  initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult>;
  checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult>;
  listTickets(input?: ListTicketsInput): Promise<ListTicketsResult>;
  updateTicketStatus(
    input: UpdateTicketStatusInput,
  ): Promise<UpdateTicketStatusResult>;
  updateTicketDeps(
    input: UpdateTicketDepsInput,
  ): Promise<UpdateTicketDepsResult>;
  listHistory(input?: ListTicketHistoryInput): Promise<ListTicketHistoryResult>;
  syncGraph(input?: SyncTicketGraphInput): Promise<SyncTicketGraphResult>;
}
