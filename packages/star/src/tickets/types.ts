import type {
  CheckTicketGraphResult,
  CreateTicketResult,
  InitTicketGraphResult,
  ListTicketHistoryResult,
  ListTicketsResult,
  ShowTicketResult,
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
  UpdateTicketDepsResult,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
} from "@star/protocol";

export type {
  CheckTicketGraphResult,
  CreateTicketResult,
  InitTicketGraphResult,
  ListTicketHistoryResult,
  ListTicketsResult,
  ShowTicketResult,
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
  UpdateTicketDepsResult,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
};

export type StarTicketsClientOptions = {
  readonly cwd?: string | undefined;
  readonly stateDir?: string | undefined;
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

export type CreateTicketInput = {
  readonly configPath?: string | undefined;
  readonly id?: string | undefined;
  readonly status: string;
  readonly blockedBy?: readonly string[] | undefined;
  readonly body?: string | undefined;
  readonly filename?: string | undefined;
};

export type ShowTicketInput = {
  readonly configPath?: string | undefined;
  readonly ticketId: string;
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
  readonly graphId?: string | undefined;
  readonly ticketId?: string | undefined;
  readonly includeContent?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
};

export interface StarTicketsClient {
  initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult>;
  checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult>;
  createTicket(input: CreateTicketInput): Promise<CreateTicketResult>;
  showTicket(input: ShowTicketInput): Promise<ShowTicketResult>;
  listTickets(input?: ListTicketsInput): Promise<ListTicketsResult>;
  updateTicketStatus(
    input: UpdateTicketStatusInput,
  ): Promise<UpdateTicketStatusResult>;
  updateTicketDeps(
    input: UpdateTicketDepsInput,
  ): Promise<UpdateTicketDepsResult>;
  listHistory(input?: ListTicketHistoryInput): Promise<ListTicketHistoryResult>;
}
