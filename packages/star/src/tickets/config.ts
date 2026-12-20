import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  DEFAULT_TICKET_GRAPH_CONFIG_FILENAME,
  normalizeTicketRelativeDir,
  TICKET_GRAPH_FORMAT,
  TICKET_GRAPH_SCHEMA_VERSION,
  ticketCompletedStatusesSchema,
  ticketGraphConfigSchema,
  type TicketGraphConfig,
  type TicketGraphId,
} from "@star/protocol";

import { StarTicketsError } from "./errors.ts";
import type { InitTicketGraphInput } from "./types.ts";

export const DEFAULT_TICKETS_DIR = "issues";

export type LoadedTicketGraphConfig = {
  readonly configPath: string;
  readonly configDir: string;
  readonly ticketsDirPath: string;
  readonly config: TicketGraphConfig;
};

export function resolveTicketGraphConfigPath(
  cwd: string,
  configPath?: string,
): string {
  return path.resolve(cwd, configPath ?? DEFAULT_TICKET_GRAPH_CONFIG_FILENAME);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly code?: unknown }).code === code
  );
}

function createLegacyConfigError(configPath: string): StarTicketsError {
  return new StarTicketsError({
    category: "unsupported_format",
    code: "UNSUPPORTED_LEGACY_TICKET_FORMAT",
    message: `Unsupported legacy Tickets 2.0 graph configuration at '${configPath}'. Star uses its own '${TICKET_GRAPH_FORMAT}' format and does not import, modify, or adopt legacy ticket graphs or history. Original files were left untouched.`,
    details: { configPath },
  });
}

function isLegacyTicketsGraphConfig(
  configPath: string,
  parsed: unknown,
): boolean {
  if (!isPlainRecord(parsed)) {
    return false;
  }
  if (parsed.format === TICKET_GRAPH_FORMAT) {
    return false;
  }
  const schema = parsed.$schema;
  if (
    typeof schema === "string" &&
    (schema.includes("@ykdz/tickets") ||
      schema.includes("ticket-graph.schema.json"))
  ) {
    return true;
  }
  if (
    typeof parsed.tickets === "string" &&
    isPlainRecord(parsed.completion) &&
    Array.isArray(parsed.completion.values)
  ) {
    return true;
  }
  return existsSync(`${configPath}.history.jsonl`);
}

function ensureInsideDir(
  baseDir: string,
  targetPath: string,
  label: string,
): void {
  const rel = path.relative(baseDir, targetPath);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `${label} '${targetPath}' escapes '${baseDir}'.`,
    });
  }
}

export function generateTicketGraphId(): `tg_${string}` {
  return `tg_${randomBytes(12).toString("hex")}`;
}

export function loadTicketGraphConfig(
  configPath: string,
): LoadedTicketGraphConfig {
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) {
      throw new StarTicketsError({
        category: "not_found",
        code: "GRAPH_CONFIG_NOT_FOUND",
        message: `Ticket graph configuration not found at '${configPath}'.`,
        details: { configPath },
        cause: error,
      });
    }
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to read ticket graph configuration at '${configPath}'.`,
      details: { configPath },
      cause: error,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (existsSync(`${configPath}.history.jsonl`)) {
      throw createLegacyConfigError(configPath);
    }
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "GRAPH_CONFIG_INVALID",
      message: `Invalid JSON in ticket graph configuration at '${configPath}'.`,
      details: { configPath },
      cause: error,
    });
  }

  if (isLegacyTicketsGraphConfig(configPath, parsed)) {
    throw createLegacyConfigError(configPath);
  }

  const validated = ticketGraphConfigSchema.safeParse(parsed);
  if (!validated.success) {
    const issueSummary = validated.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "GRAPH_CONFIG_INVALID",
      message: `Invalid ticket graph configuration at '${configPath}': ${issueSummary}`,
      details: { configPath },
    });
  }

  const configDir = path.dirname(configPath);
  const ticketsDirPath = path.resolve(configDir, validated.data.ticketsDir);
  ensureInsideDir(configDir, ticketsDirPath, "ticketsDir");

  return {
    configPath,
    configDir,
    ticketsDirPath,
    config: validated.data,
  };
}

export type InitializedTicketGraphConfig = {
  readonly configPath: string;
  readonly ticketGraphId: TicketGraphId;
  readonly ticketsDir: string;
  readonly completedStatuses: string[];
};

export function initTicketGraph(
  cwd: string,
  input: InitTicketGraphInput,
  validateExistingTicketsDir?: (ticketsDirPath: string) => void,
): InitializedTicketGraphConfig {
  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const rawTicketsDir = input.ticketsDir ?? DEFAULT_TICKETS_DIR;
  const normalizedTicketsDir = normalizeTicketRelativeDir(rawTicketsDir);
  if (normalizedTicketsDir === undefined) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: `Invalid ticketsDir '${rawTicketsDir}': expected a relative POSIX path within the config directory.`,
      details: { field: "ticketsDir", ticketsDir: rawTicketsDir },
    });
  }

  const completedParsed = ticketCompletedStatusesSchema.safeParse(
    input.completedStatuses,
  );
  if (!completedParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        completedParsed.error.issues[0]?.message ??
        "Invalid completedStatuses.",
      details: { field: "completedStatuses" },
    });
  }

  if (existsSync(configPath)) {
    // Check legacy format first so existing Tickets 2.0 configs produce a clear diagnostic without modification.
    try {
      const existingRaw = readFileSync(configPath, "utf8");
      const existingParsed: unknown = JSON.parse(existingRaw);
      if (isLegacyTicketsGraphConfig(configPath, existingParsed)) {
        throw createLegacyConfigError(configPath);
      }
    } catch (error) {
      if (error instanceof StarTicketsError) {
        throw error;
      }
      if (existsSync(`${configPath}.history.jsonl`)) {
        throw createLegacyConfigError(configPath);
      }
    }
    throw new StarTicketsError({
      category: "state_conflict",
      code: "GRAPH_CONFIG_EXISTS",
      message: `Ticket graph configuration already exists at '${configPath}'.`,
      details: { configPath },
    });
  }

  const configDir = path.dirname(configPath);
  const ticketsDirPath = path.resolve(configDir, normalizedTicketsDir);
  ensureInsideDir(configDir, ticketsDirPath, "ticketsDir");
  if (validateExistingTicketsDir !== undefined) {
    validateExistingTicketsDir(ticketsDirPath);
  }

  const config: TicketGraphConfig = {
    format: TICKET_GRAPH_FORMAT,
    schemaVersion: TICKET_GRAPH_SCHEMA_VERSION,
    ticketGraphId: generateTicketGraphId(),
    ticketsDir: normalizedTicketsDir,
    completedStatuses: completedParsed.data,
  };

  try {
    mkdirSync(ticketsDirPath, { recursive: true });
  } catch (error) {
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to initialize ticket graph directory '${ticketsDirPath}'.`,
      details: {
        configPath,
        ticketGraphId: config.ticketGraphId,
        ticketsDir: config.ticketsDir,
        completedStatuses: config.completedStatuses,
        fileWritten: false,
      },
      cause: error,
    });
  }

  try {
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
  } catch (error) {
    if (isNodeErrorWithCode(error, "EEXIST")) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "GRAPH_CONFIG_EXISTS",
        message: `Ticket graph configuration already exists at '${configPath}'.`,
        details: { configPath },
        cause: error,
      });
    }
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to initialize ticket graph at '${configPath}'.`,
      details: {
        configPath,
        ticketGraphId: config.ticketGraphId,
        ticketsDir: config.ticketsDir,
        completedStatuses: config.completedStatuses,
        fileWritten: false,
      },
      cause: error,
    });
  }

  return {
    configPath,
    ticketGraphId: config.ticketGraphId,
    ticketsDir: config.ticketsDir,
    completedStatuses: config.completedStatuses,
  };
}

export type ForkedTicketGraphConfig = {
  readonly configPath: string;
  readonly configDir: string;
  readonly previousTicketGraphId: TicketGraphId;
  readonly ticketGraphId: TicketGraphId;
  readonly ticketsDir: string;
  readonly completedStatuses: string[];
};

export function forkTicketGraphConfig(
  cwd: string,
  configPathInput?: string,
): ForkedTicketGraphConfig {
  const configPath = resolveTicketGraphConfigPath(cwd, configPathInput);
  const loaded = loadTicketGraphConfig(configPath);
  const previousTicketGraphId = loaded.config.ticketGraphId;
  let nextTicketGraphId = generateTicketGraphId();
  while (nextTicketGraphId === previousTicketGraphId) {
    nextTicketGraphId = generateTicketGraphId();
  }

  const nextConfig: TicketGraphConfig = {
    ...loaded.config,
    ticketGraphId: nextTicketGraphId,
  };

  let mode = 0o644;
  try {
    mode = statSync(loaded.configPath).mode & 0o777;
  } catch {
    // Keep default mode if stat fails; write below surfaces real errors.
  }

  const tempPath = path.join(
    loaded.configDir,
    `.${path.basename(loaded.configPath)}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  let tempCreated = false;
  try {
    writeFileSync(tempPath, `${JSON.stringify(nextConfig, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode,
    });
    tempCreated = true;
    renameSync(tempPath, loaded.configPath);
  } catch (error) {
    if (tempCreated) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Ignore cleanup failure while reporting the original error.
      }
    }
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to update ticket graph configuration at '${loaded.configPath}'.`,
      details: {
        configPath: loaded.configPath,
        previousTicketGraphId,
        fileWritten: false,
      },
      cause: error,
    });
  }

  return {
    configPath: loaded.configPath,
    configDir: loaded.configDir,
    previousTicketGraphId,
    ticketGraphId: nextTicketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: [...loaded.config.completedStatuses],
  };
}
