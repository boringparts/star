import { createTicket, initGraph, listTickets, showTicket } from "./graph.ts";
import type {
  CreateTicketInput,
  CreateTicketResult,
  InitTicketGraphInput,
  InitTicketGraphResult,
  ListTicketsInput,
  ListTicketsResult,
  ShowTicketInput,
  ShowTicketResult,
  StarTicketsClient,
  StarTicketsClientOptions,
} from "./types.ts";

export {
  isStarTicketsError,
  StarTicketsError,
  type StarTicketsErrorCategory,
  type StarTicketsErrorInit,
} from "./errors.ts";
export type {
  CreateTicketInput,
  CreateTicketResult,
  InitTicketGraphInput,
  InitTicketGraphResult,
  ListTicketsInput,
  ListTicketsResult,
  ShowTicketInput,
  ShowTicketResult,
  StarTicketsClient,
  StarTicketsClientOptions,
  TicketGraphConfig,
  TicketGraphId,
  TicketId,
  TicketRecord,
  TicketStatus,
  TicketSummary,
} from "./types.ts";

/**
 * Creates a pure local ticket graph client that reads and writes ticket graph
 * configuration and Markdown files directly without starting a Star daemon.
 */
export function createTicketsClient(
  options?: StarTicketsClientOptions,
): StarTicketsClient {
  const cwd = options?.cwd ?? process.cwd();

  return {
    initGraph(input: InitTicketGraphInput): Promise<InitTicketGraphResult> {
      return Promise.resolve().then(() => initGraph(cwd, input));
    },
    createTicket(input: CreateTicketInput): Promise<CreateTicketResult> {
      return Promise.resolve().then(() => createTicket(cwd, input));
    },
    showTicket(input: ShowTicketInput): Promise<ShowTicketResult> {
      return Promise.resolve().then(() => showTicket(cwd, input));
    },
    listTickets(input?: ListTicketsInput): Promise<ListTicketsResult> {
      return Promise.resolve().then(() => listTickets(cwd, input));
    },
  };
}
