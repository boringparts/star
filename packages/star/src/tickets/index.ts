import {
  checkGraph,
  createTicket,
  initGraph,
  listTickets,
  showTicket,
  updateTicketDeps,
  updateTicketStatus,
} from "./graph.ts";
import type {
  CheckTicketGraphInput,
  CheckTicketGraphResult,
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
  CheckTicketGraphInput,
  CheckTicketGraphResult,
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
  TicketGraphIssue,
  TicketGraphIssueCode,
  TicketId,
  TicketListFilter,
  TicketRecord,
  TicketStatus,
  TicketSummary,
  UpdateTicketDepsInput,
  UpdateTicketDepsResult,
  UpdateTicketStatusInput,
  UpdateTicketStatusItemResult,
  UpdateTicketStatusResult,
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
    checkGraph(input?: CheckTicketGraphInput): Promise<CheckTicketGraphResult> {
      return Promise.resolve().then(() => checkGraph(cwd, input));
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
    updateTicketStatus(
      input: UpdateTicketStatusInput,
    ): Promise<UpdateTicketStatusResult> {
      return Promise.resolve().then(() => updateTicketStatus(cwd, input));
    },
    updateTicketDeps(
      input: UpdateTicketDepsInput,
    ): Promise<UpdateTicketDepsResult> {
      return Promise.resolve().then(() => updateTicketDeps(cwd, input));
    },
  };
}
