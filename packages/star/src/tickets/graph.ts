import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  normalizeTicketRelativeFilePath,
  ticketBlockedBySchema,
  ticketIdSchema,
  ticketStatusSchema,
  type CreateTicketResult,
  type InitTicketGraphResult,
  type ListTicketsResult,
  type ShowTicketResult,
  type TicketRecord,
  type TicketSummary,
} from "@star/protocol";

import {
  initTicketGraph as initTicketGraphConfig,
  loadTicketGraphConfig,
  resolveTicketGraphConfigPath,
} from "./config.ts";
import { StarTicketsError } from "./errors.ts";
import { parseTicketMarkdown, serializeTicketMarkdown } from "./markdown.ts";
import type {
  CreateTicketInput,
  InitTicketGraphInput,
  ListTicketsInput,
  ShowTicketInput,
} from "./types.ts";

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === code
  );
}

function compareAscii(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function collectMarkdownFiles(ticketsDirPath: string): string[] {
  if (!existsSync(ticketsDirPath)) {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      compareAscii(a.name, b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        files.push(fullPath);
      }
    }
  };
  try {
    walk(ticketsDirPath);
  } catch (error) {
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to scan tickets directory '${ticketsDirPath}'.`,
      details: { ticketsDirPath },
      cause: error,
    });
  }
  return files;
}

/**
 * Scans `ticketsDirPath` for legacy Tickets 2.0 Markdown files before initializing
 * a new graph so existing legacy tickets are rejected without modification.
 */
export function assertNoLegacyTicketFiles(ticketsDirPath: string): void {
  for (const filePath of collectMarkdownFiles(ticketsDirPath)) {
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    try {
      parseTicketMarkdown(content, filePath);
    } catch (error) {
      if (
        error instanceof StarTicketsError &&
        error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT"
      ) {
        throw error;
      }
    }
  }
}

function loadAllTickets(
  ticketsDirPath: string,
  completedStatuses: readonly string[],
): TicketRecord[] {
  const completedSet = new Set(completedStatuses);
  const byId = new Map<string, TicketRecord>();

  for (const filePath of collectMarkdownFiles(ticketsDirPath)) {
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      throw new StarTicketsError({
        category: "storage_error",
        code: "TICKET_STORAGE_ERROR",
        message: `Failed to read ticket file '${filePath}'.`,
        details: { filePath },
        cause: error,
      });
    }

    const parsed = parseTicketMarkdown(content, filePath);
    if (parsed === undefined) {
      continue;
    }

    const existing = byId.get(parsed.id);
    if (existing !== undefined) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "DUPLICATE_TICKET_ID",
        message: `Duplicate ticket ID '${parsed.id}' found in '${existing.filePath}' and '${filePath}'.`,
        details: {
          ticketId: parsed.id,
          filePaths: [existing.filePath, filePath],
        },
      });
    }

    byId.set(parsed.id, {
      id: parsed.id,
      status: parsed.status,
      completed: completedSet.has(parsed.status),
      blockedBy: [...parsed.blockedBy],
      filePath,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      body: parsed.body,
    });
  }

  return [...byId.values()].toSorted((a, b) => compareAscii(a.id, b.id));
}

function toTicketSummary(ticket: TicketRecord): TicketSummary {
  return {
    id: ticket.id,
    status: ticket.status,
    completed: ticket.completed,
    blockedBy: ticket.blockedBy,
    filePath: ticket.filePath,
    ...(ticket.title !== undefined ? { title: ticket.title } : {}),
  };
}

function allocateNextTicketId(existingIds: ReadonlySet<string>): string {
  let maxNumber = 0n;
  let width = 2;
  for (const id of existingIds) {
    if (!/^\d+$/u.test(id)) {
      continue;
    }
    const parsed = BigInt(id);
    if (parsed > maxNumber) {
      maxNumber = parsed;
    }
    if (id.length > width && id.startsWith("0")) {
      width = id.length;
    }
  }
  let candidateNumber = maxNumber + 1n;
  for (;;) {
    const candidate = candidateNumber.toString(10).padStart(width, "0");
    if (!existingIds.has(candidate)) {
      return candidate;
    }
    candidateNumber += 1n;
  }
}

function resolveTargetTicketFilePath(
  ticketsDirPath: string,
  ticketId: string,
  filename?: string,
): string {
  const rawRel = filename ?? `${ticketId}.md`;
  const normalizedRel = normalizeTicketRelativeFilePath(rawRel);
  if (normalizedRel === undefined) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid ticket filename '${rawRel}': expected a relative POSIX '.md' path inside ticketsDir.`,
      details: { field: "filename", filename: rawRel },
    });
  }
  const targetPath = path.resolve(ticketsDirPath, normalizedRel);
  const rel = path.relative(ticketsDirPath, targetPath);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Ticket filename '${rawRel}' escapes ticketsDir '${ticketsDirPath}'.`,
      details: { field: "filename", filename: rawRel },
    });
  }
  return targetPath;
}

export function initGraph(
  cwd: string,
  input: InitTicketGraphInput,
): InitTicketGraphResult {
  return initTicketGraphConfig(cwd, input, assertNoLegacyTicketFiles);
}

export function createTicket(
  cwd: string,
  input: CreateTicketInput,
): CreateTicketResult {
  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const loaded = loadTicketGraphConfig(configPath);

  const statusParsed = ticketStatusSchema.safeParse(input.status);
  if (!statusParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: statusParsed.error.issues[0]?.message ?? "Invalid status.",
      details: { field: "status" },
    });
  }

  const blockedByParsed = ticketBlockedBySchema.safeParse(
    input.blockedBy ?? [],
  );
  if (!blockedByParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        blockedByParsed.error.issues[0]?.message ?? "Invalid blockedBy list.",
      details: { field: "blockedBy" },
    });
  }

  const existingTickets = loadAllTickets(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const existingIds = new Set(existingTickets.map((ticket) => ticket.id));

  let ticketId: string;
  if (input.id !== undefined) {
    const idParsed = ticketIdSchema.safeParse(input.id);
    if (!idParsed.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: idParsed.error.issues[0]?.message ?? "Invalid ticket ID.",
        details: { field: "id", ticketId: input.id },
      });
    }
    ticketId = idParsed.data;
    if (existingIds.has(ticketId)) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "TICKET_ID_ALREADY_EXISTS",
        message: `Ticket ID '${ticketId}' already exists in graph '${loaded.config.ticketGraphId}'.`,
        details: {
          ticketGraphId: loaded.config.ticketGraphId,
          ticketId,
        },
      });
    }
  } else {
    ticketId = allocateNextTicketId(existingIds);
  }

  const filePath = resolveTargetTicketFilePath(
    loaded.ticketsDirPath,
    ticketId,
    input.filename,
  );
  if (existsSync(filePath)) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: "TICKET_FILE_EXISTS",
      message: `Ticket file already exists at '${filePath}'.`,
      details: { filePath, ticketId },
    });
  }

  const body = input.body ?? "";
  const content = serializeTicketMarkdown({
    id: ticketId,
    status: statusParsed.data,
    blockedBy: blockedByParsed.data,
    body,
  });

  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if (isNodeErrorWithCode(error, "EEXIST")) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "TICKET_FILE_EXISTS",
        message: `Ticket file already exists at '${filePath}'.`,
        details: { filePath, ticketId },
        cause: error,
      });
    }
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to write ticket file at '${filePath}'.`,
      details: { filePath, ticketId },
      cause: error,
    });
  }

  const parsedWritten = parseTicketMarkdown(content, filePath);
  const ticket: TicketRecord = {
    id: ticketId,
    status: statusParsed.data,
    completed: loaded.config.completedStatuses.includes(statusParsed.data),
    blockedBy: [...blockedByParsed.data],
    filePath,
    ...(parsedWritten?.title !== undefined
      ? { title: parsedWritten.title }
      : {}),
    body,
  };

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    ticket,
    fileWritten: true,
  };
}

export function showTicket(
  cwd: string,
  input: ShowTicketInput,
): ShowTicketResult {
  const idParsed = ticketIdSchema.safeParse(input.ticketId);
  if (!idParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: idParsed.error.issues[0]?.message ?? "Invalid ticket ID.",
      details: { field: "ticketId", ticketId: input.ticketId },
    });
  }
  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const tickets = loadAllTickets(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const match = tickets.find((ticket) => ticket.id === idParsed.data);
  if (match === undefined) {
    throw new StarTicketsError({
      category: "not_found",
      code: "TICKET_NOT_FOUND",
      message: `Ticket '${idParsed.data}' not found in graph '${loaded.config.ticketGraphId}'.`,
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        ticketId: idParsed.data,
      },
    });
  }
  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    ticket: match,
  };
}

export function listTickets(
  cwd: string,
  input?: ListTicketsInput,
): ListTicketsResult {
  const configPath = resolveTicketGraphConfigPath(cwd, input?.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const tickets = loadAllTickets(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    completedStatuses: loaded.config.completedStatuses,
    items: tickets.map(toTicketSummary),
  };
}
