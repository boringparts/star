import type {
  CreateTicketResult,
  InitTicketGraphResult,
  ListTicketsResult,
  ShowTicketResult,
  TicketGraphConfig,
  TicketGraphId,
  TicketId,
  TicketRecord,
  TicketStatus,
  TicketSummary,
} from "@star/protocol";

export type {
  CreateTicketResult,
  InitTicketGraphResult,
  ListTicketsResult,
  ShowTicketResult,
  TicketGraphConfig,
  TicketGraphId,
  TicketId,
  TicketRecord,
  TicketStatus,
  TicketSummary,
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
};

export interface StarTicketsClient {
  initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult>;
  createTicket(input: CreateTicketInput): Promise<CreateTicketResult>;
  showTicket(input: ShowTicketInput): Promise<ShowTicketResult>;
  listTickets(input?: ListTicketsInput): Promise<ListTicketsResult>;
}
