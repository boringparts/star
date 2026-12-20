import type {
  CheckTicketGraphResult,
  CreateTicketResult,
  InitTicketGraphResult,
  ListTicketsResult,
  ShowTicketResult,
  TicketGraphConfig,
  TicketGraphId,
  TicketGraphIssue,
  TicketGraphIssueCode,
  TicketId,
  TicketListFilter,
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
  ListTicketsResult,
  ShowTicketResult,
  TicketGraphConfig,
  TicketGraphId,
  TicketGraphIssue,
  TicketGraphIssueCode,
  TicketId,
  TicketListFilter,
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
}
