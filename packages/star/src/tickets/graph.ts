import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  normalizeTicketRelativeFilePath,
  ticketBatchRefSchema,
  ticketBlockedBySchema,
  ticketGraphIdSchema,
  ticketIdSchema,
  ticketListFilterSchema,
  ticketStatusSchema,
  turnIdSchema,
  type BatchCreateTicketItemResult,
  type BatchCreateTicketsResult,
  type CheckTicketGraphResult,
  type CreateTicketResult,
  type ForkTicketGraphIdResult,
  type InitTicketGraphResult,
  type ListTicketHistoryResult,
  type ListTicketsResult,
  type ShowTicketResult,
  type SyncTicketGraphResult,
  type TicketBatchIssue,
  type TicketBatchIssueCode,
  type TicketGraphIssue,
  type TicketGraphIssueCode,
  type TicketHistoryGap,
  type TicketRecord,
  type TicketSummary,
  type UpdateTicketDepsResult,
  type UpdateTicketStatusItemResult,
  type UpdateTicketStatusResult,
} from "@star/protocol";

import {
  LEGACY_STATE_DIR_UNSUPPORTED,
  STATE_DIR_GENERATION_MISMATCH,
  StateGenerationError,
} from "../shared/state-generation.ts";
import {
  forkTicketGraphConfig,
  initTicketGraph as initTicketGraphConfig,
  loadTicketGraphConfig,
  resolveTicketGraphConfigPath,
} from "./config.ts";
import { StarTicketsError, type StarTicketsErrorCategory } from "./errors.ts";
import {
  assertSupportedStateDir,
  generateObservationId,
  hasWrittenTicketChange,
  listTicketHistory,
  loadKnownTicketIds,
  recordTicketObservation,
  resolveTicketObservationArchiveMeta,
  toTicketHistoryGap,
  type RecordedTicketObservation,
  type RecordTicketObservationInput,
  type TicketHistoryContext,
} from "./history-store.ts";
import {
  parseTicketMarkdown,
  replaceTicketBlockedByInMarkdown,
  replaceTicketStatusInMarkdown,
  serializeTicketMarkdown,
} from "./markdown.ts";
import type {
  BatchCreateTicketsInput,
  CheckTicketGraphInput,
  CreateTicketInput,
  ForkTicketGraphIdInput,
  InitTicketGraphInput,
  ListTicketHistoryInput,
  ListTicketsInput,
  ShowTicketInput,
  SyncTicketGraphInput,
  UpdateTicketDepsInput,
  UpdateTicketStatusInput,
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
      unfinishedDirectPrerequisites: [],
      filePath,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      body: parsed.body,
    });
  }

  const completedById = new Map<string, boolean>();
  for (const ticket of byId.values()) {
    completedById.set(ticket.id, ticket.completed);
  }

  return [...byId.values()]
    .map((ticket) => ({
      ...ticket,
      unfinishedDirectPrerequisites: ticket.blockedBy.filter(
        (depId) => completedById.get(depId) !== true,
      ),
    }))
    .toSorted((a, b) => compareAscii(a.id, b.id));
}

function toTicketSummary(ticket: TicketRecord): TicketSummary {
  return {
    id: ticket.id,
    status: ticket.status,
    completed: ticket.completed,
    blockedBy: ticket.blockedBy,
    unfinishedDirectPrerequisites: ticket.unfinishedDirectPrerequisites,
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

type ScannedGraph = {
  readonly validTickets: TicketRecord[];
  readonly filesById: Map<string, string[]>;
  readonly validById: Map<string, TicketRecord[]>;
  readonly errorByFile: Map<string, StarTicketsError>;
  readonly issues: TicketGraphIssue[];
};

function scanTicketsLenient(
  ticketsDirPath: string,
  completedStatuses: readonly string[],
): ScannedGraph {
  const completedSet = new Set(completedStatuses);
  const validTickets: TicketRecord[] = [];
  const filesById = new Map<string, string[]>();
  const validById = new Map<string, TicketRecord[]>();
  const errorByFile = new Map<string, StarTicketsError>();
  const issues: TicketGraphIssue[] = [];

  for (const filePath of collectMarkdownFiles(ticketsDirPath)) {
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      const storageErr = new StarTicketsError({
        category: "storage_error",
        code: "TICKET_STORAGE_ERROR",
        message: `Failed to read ticket file '${filePath}'.`,
        details: { filePath },
        cause: error,
      });
      errorByFile.set(filePath, storageErr);
      issues.push({
        code: "TICKET_STORAGE_ERROR",
        filePath,
        message: storageErr.message,
      });
      continue;
    }

    let parsed;
    try {
      parsed = parseTicketMarkdown(content, filePath);
    } catch (error) {
      if (error instanceof StarTicketsError) {
        errorByFile.set(filePath, error);
        const ticketId =
          typeof error.details?.ticketId === "string"
            ? error.details.ticketId
            : undefined;
        const field =
          typeof error.details?.field === "string"
            ? error.details.field
            : undefined;
        if (ticketId !== undefined) {
          const list = filesById.get(ticketId) ?? [];
          list.push(filePath);
          filesById.set(ticketId, list);
        }
        const issueCode: TicketGraphIssueCode =
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT"
            ? "UNSUPPORTED_LEGACY_TICKET_FORMAT"
            : error.code === "TICKET_STORAGE_ERROR"
              ? "TICKET_STORAGE_ERROR"
              : "TICKET_FILE_INVALID";
        issues.push({
          code: issueCode,
          filePath,
          ...(ticketId !== undefined ? { ticketId } : {}),
          ...(field !== undefined ? { field } : {}),
          message: error.message,
        });
        continue;
      }
      throw error;
    }

    if (parsed === undefined) {
      continue;
    }

    const record: TicketRecord = {
      id: parsed.id,
      status: parsed.status,
      completed: completedSet.has(parsed.status),
      blockedBy: [...parsed.blockedBy],
      unfinishedDirectPrerequisites: [],
      filePath,
      ...(parsed.title !== undefined ? { title: parsed.title } : {}),
      body: parsed.body,
    };
    validTickets.push(record);
    const idFiles = filesById.get(parsed.id) ?? [];
    idFiles.push(filePath);
    filesById.set(parsed.id, idFiles);
    const idRecords = validById.get(parsed.id) ?? [];
    idRecords.push(record);
    validById.set(parsed.id, idRecords);
  }

  return { validTickets, filesById, validById, errorByFile, issues };
}

function canonicalizeCyclePath(rawCycle: readonly string[]): string[] {
  let minIndex = 0;
  for (let i = 1; i < rawCycle.length; i += 1) {
    if (compareAscii(rawCycle[i]!, rawCycle[minIndex]!) < 0) {
      minIndex = i;
    }
  }
  const rotated = [...rawCycle.slice(minIndex), ...rawCycle.slice(0, minIndex)];
  return [...rotated, rotated[0]!];
}

function findAllDependencyCycles(
  uniqueValidById: ReadonlyMap<string, TicketRecord>,
): TicketGraphIssue[] {
  const sortedIds = [...uniqueValidById.keys()].toSorted(compareAscii);
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const stackIndex = new Map<string, number>();
  const seenKeys = new Set<string>();
  const cycleIssues: TicketGraphIssue[] = [];

  const dfs = (nodeId: string): void => {
    state.set(nodeId, 1);
    stackIndex.set(nodeId, stack.length);
    stack.push(nodeId);

    const record = uniqueValidById.get(nodeId)!;
    const deps = [...record.blockedBy].toSorted(compareAscii);
    for (const depId of deps) {
      if (depId === nodeId || !uniqueValidById.has(depId)) {
        continue;
      }
      const depState = state.get(depId) ?? 0;
      if (depState === 0) {
        dfs(depId);
      } else if (depState === 1) {
        const start = stackIndex.get(depId)!;
        const cyclePath = canonicalizeCyclePath(stack.slice(start));
        const key = cyclePath.join("\0");
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          const anchorId = cyclePath[0]!;
          const anchorFile = uniqueValidById.get(anchorId)?.filePath;
          cycleIssues.push({
            code: "DEPENDENCY_CYCLE",
            ticketId: anchorId,
            ...(anchorFile !== undefined ? { filePath: anchorFile } : {}),
            field: "blocked_by",
            cyclePath,
            message: `Dependency cycle detected: ${cyclePath.join(" -> ")}.`,
          });
        }
      }
    }

    stack.pop();
    stackIndex.delete(nodeId);
    state.set(nodeId, 2);
  };

  for (const id of sortedIds) {
    if ((state.get(id) ?? 0) === 0) {
      dfs(id);
    }
  }

  return cycleIssues;
}

export function checkGraph(
  cwd: string,
  input?: CheckTicketGraphInput,
): CheckTicketGraphResult {
  const configPath = resolveTicketGraphConfigPath(cwd, input?.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const scanned = scanTicketsLenient(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const issues: TicketGraphIssue[] = [...scanned.issues];

  const sortedIds = [...scanned.filesById.keys()].toSorted(compareAscii);
  const duplicateIds = new Set<string>();
  for (const id of sortedIds) {
    const filePaths = scanned.filesById.get(id)!;
    if (filePaths.length > 1) {
      duplicateIds.add(id);
      issues.push({
        code: "DUPLICATE_TICKET_ID",
        ticketId: id,
        filePath: filePaths[0]!,
        field: "id",
        message: `Duplicate ticket ID '${id}' found in ${filePaths.map((p) => `'${p}'`).join(", ")}.`,
      });
    }
  }

  const uniqueValidById = new Map<string, TicketRecord>();
  for (const [id, records] of scanned.validById.entries()) {
    if (!duplicateIds.has(id) && records.length === 1) {
      uniqueValidById.set(id, records[0]!);
    }
  }

  for (const id of [...uniqueValidById.keys()].toSorted(compareAscii)) {
    const record = uniqueValidById.get(id)!;
    for (const depId of record.blockedBy) {
      if (depId === record.id) {
        issues.push({
          code: "SELF_DEPENDENCY",
          ticketId: record.id,
          filePath: record.filePath,
          field: "blocked_by",
          cyclePath: [record.id, record.id],
          message: `Ticket '${record.id}' cannot depend on itself.`,
        });
      } else if (!scanned.filesById.has(depId)) {
        issues.push({
          code: "MISSING_PREREQUISITE",
          ticketId: record.id,
          filePath: record.filePath,
          field: "blocked_by",
          message: `Ticket '${record.id}' references missing prerequisite '${depId}'.`,
        });
      }
    }
  }

  issues.push(...findAllDependencyCycles(uniqueValidById));

  return {
    ok: issues.length === 0,
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    ticketCount: scanned.validTickets.length,
    issues,
  };
}

function tryRecordObservation(
  historyContext: TicketHistoryContext | undefined,
  input: RecordTicketObservationInput,
): {
  readonly historyRecorded: boolean;
  readonly observation?: RecordedTicketObservation;
  readonly historyGap?: TicketHistoryGap;
} {
  if (historyContext === undefined) {
    return { historyRecorded: false };
  }
  const observationId = input.observationId ?? generateObservationId();
  const observedAt = input.observedAt ?? new Date().toISOString();
  const origin = hasWrittenTicketChange(input.operation, input.items)
    ? (input.writeOrigin ?? historyContext.writeOrigin)
    : undefined;
  const emitPending = (params: {
    readonly historyRecorded: boolean;
    readonly historyGap?: TicketHistoryGap | undefined;
    readonly archiveMeta: ReturnType<
      typeof resolveTicketObservationArchiveMeta
    >;
  }): void => {
    historyContext.onObservationRecorded?.({
      observationId,
      factId: observationId,
      observedAt,
      ticketGraphId: input.ticketGraphId,
      ticketsDir: input.ticketsDir,
      completedStatuses: input.completedStatuses,
      operation: input.operation,
      copyRoot: input.copyRoot,
      configPath: input.configPath,
      localCompleteness: input.completeness,
      resultStatus: input.resultStatus,
      previousTicketGraphId: input.details?.previousTicketGraphId,
      manifestTicketIds: input.details?.manifestTicketIds,
      gaps: input.gaps,
      error: input.details?.error,
      historyRecorded: params.historyRecorded,
      historyGap: params.historyGap,
      ...(origin?.originSessionId !== undefined
        ? { originSessionId: origin.originSessionId }
        : {}),
      ...(origin?.originTurnId !== undefined
        ? { originTurnId: origin.originTurnId }
        : {}),
      ...(origin?.originArchiveMode !== undefined
        ? { originArchiveMode: origin.originArchiveMode }
        : {}),
      ...(origin?.originArchiveHubUrl !== undefined
        ? { originArchiveHubUrl: origin.originArchiveHubUrl }
        : {}),
      items: input.items,
      archiveMode: params.archiveMeta.archiveMode,
      archiveHubUrl: params.archiveMeta.archiveHubUrl,
      archiveNotice: params.archiveMeta.archiveNotice,
      archiveError: params.archiveMeta.archiveError,
    });
  };
  try {
    const observation = recordTicketObservation(historyContext, {
      ...input,
      observationId,
      observedAt,
    });
    emitPending({
      historyRecorded: true,
      archiveMeta: observation.archiveMeta,
    });
    return { historyRecorded: true, observation };
  } catch (error) {
    if (error instanceof StateGenerationError) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: error.code,
        message: error.message,
        details: error.details,
        cause: error,
      });
    }
    if (
      error instanceof StarTicketsError &&
      (error.code === LEGACY_STATE_DIR_UNSUPPORTED ||
        error.code === STATE_DIR_GENERATION_MISMATCH)
    ) {
      throw error;
    }
    const historyGap = toTicketHistoryGap(error);
    let archiveMeta: ReturnType<typeof resolveTicketObservationArchiveMeta> = {
      archiveMode: "local_only",
    };
    try {
      archiveMeta =
        historyContext.resolvedArchiveMeta ??
        resolveTicketObservationArchiveMeta(
          historyContext.stateDirRealpath,
          historyContext.env,
        );
    } catch {
      // Keep local_only fallback if node config cannot be read.
    }
    emitPending({
      historyRecorded: false,
      historyGap,
      archiveMeta,
    });
    return {
      historyRecorded: false,
      historyGap,
    };
  }
}

export function forkGraphId(
  cwd: string,
  input?: ForkTicketGraphIdInput,
  historyContext?: TicketHistoryContext,
): ForkTicketGraphIdResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  const forked = forkTicketGraphConfig(cwd, input?.configPath);
  const observedAt = new Date().toISOString();
  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: forked.ticketGraphId,
    ticketsDir: forked.ticketsDir,
    completedStatuses: forked.completedStatuses,
    upsertGraph: true,
    operation: "fork_id",
    copyRoot: forked.configDir,
    configPath: forked.configPath,
    observedAt,
    completeness: "partial",
    resultStatus: "succeeded",
    details: {
      ticketsDir: forked.ticketsDir,
      completedStatuses: forked.completedStatuses,
      previousTicketGraphId: forked.previousTicketGraphId,
    },
    items: [],
  });
  return {
    configPath: forked.configPath,
    copyRoot: forked.configDir,
    previousTicketGraphId: forked.previousTicketGraphId,
    ticketGraphId: forked.ticketGraphId,
    ticketsDir: forked.ticketsDir,
    completedStatuses: forked.completedStatuses,
    ...(recorded.observation !== undefined
      ? {
          observationId: recorded.observation.observationId as `obs_${string}`,
          factId: recorded.observation.factId as `obs_${string}`,
        }
      : {}),
    observedAt,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
  };
}

type SyncedTicketEntry = {
  readonly record: TicketRecord;
  readonly rawContent: string;
};

function scanTicketsForSync(
  ticketsDirPath: string,
  completedStatuses: readonly string[],
): {
  readonly entries: SyncedTicketEntry[];
  readonly gaps: TicketHistoryGap[];
} {
  const completedSet = new Set(completedStatuses);
  const entries: SyncedTicketEntry[] = [];
  const filesById = new Map<string, string[]>();
  const gaps: TicketHistoryGap[] = [];

  let dirStat;
  try {
    dirStat = statSync(ticketsDirPath);
  } catch (error) {
    gaps.push({
      code: "TICKET_STORAGE_ERROR",
      filePath: ticketsDirPath,
      message: `Failed to access tickets directory '${ticketsDirPath}': ${error instanceof Error ? error.message : String(error)}`,
    });
    return { entries, gaps };
  }
  if (!dirStat.isDirectory()) {
    gaps.push({
      code: "TICKET_STORAGE_ERROR",
      filePath: ticketsDirPath,
      message: `Tickets path '${ticketsDirPath}' is not a directory.`,
    });
    return { entries, gaps };
  }

  const walk = (dir: string): void => {
    let dirEntries;
    try {
      dirEntries = readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
        compareAscii(a.name, b.name),
      );
    } catch (error) {
      gaps.push({
        code: "TICKET_STORAGE_ERROR",
        filePath: dir,
        message: `Failed to read tickets directory '${dir}': ${error instanceof Error ? error.message : String(error)}`,
      });
      return;
    }

    for (const entry of dirEntries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        gaps.push({
          code: "TICKET_STORAGE_ERROR",
          filePath: fullPath,
          message: `Skipped symbolic link '${fullPath}' while scanning tickets directory; completeness cannot be confirmed.`,
        });
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".md")) {
        continue;
      }

      let rawContent: string;
      try {
        rawContent = readFileSync(fullPath, "utf8");
      } catch (error) {
        gaps.push({
          code: "TICKET_STORAGE_ERROR",
          filePath: fullPath,
          message: `Failed to read ticket file '${fullPath}': ${error instanceof Error ? error.message : String(error)}`,
        });
        continue;
      }

      let parsed;
      try {
        parsed = parseTicketMarkdown(rawContent, fullPath);
      } catch (error) {
        if (error instanceof StarTicketsError) {
          const ticketId =
            typeof error.details?.ticketId === "string"
              ? error.details.ticketId
              : undefined;
          if (ticketId !== undefined) {
            const list = filesById.get(ticketId) ?? [];
            list.push(fullPath);
            filesById.set(ticketId, list);
          }
          const code: TicketGraphIssueCode =
            error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT"
              ? "UNSUPPORTED_LEGACY_TICKET_FORMAT"
              : error.code === "TICKET_STORAGE_ERROR"
                ? "TICKET_STORAGE_ERROR"
                : "TICKET_FILE_INVALID";
          gaps.push({
            code,
            filePath: fullPath,
            ...(ticketId !== undefined ? { ticketId } : {}),
            message: error.message,
          });
          continue;
        }
        throw error;
      }

      if (parsed === undefined) {
        continue;
      }

      const list = filesById.get(parsed.id) ?? [];
      list.push(fullPath);
      filesById.set(parsed.id, list);
      entries.push({
        record: {
          id: parsed.id,
          status: parsed.status,
          completed: completedSet.has(parsed.status),
          blockedBy: [...parsed.blockedBy],
          unfinishedDirectPrerequisites: [],
          filePath: fullPath,
          ...(parsed.title !== undefined ? { title: parsed.title } : {}),
          body: parsed.body,
        },
        rawContent,
      });
    }
  };

  walk(ticketsDirPath);

  for (const id of [...filesById.keys()].toSorted(compareAscii)) {
    const filePaths = filesById.get(id)!;
    if (filePaths.length > 1) {
      gaps.push({
        code: "DUPLICATE_TICKET_ID",
        ticketId: id,
        filePath: filePaths[0]!,
        message: `Duplicate ticket ID '${id}' found in ${filePaths.map((p) => `'${p}'`).join(", ")}.`,
      });
    }
  }

  entries.sort(
    (a, b) =>
      compareAscii(a.record.id, b.record.id) ||
      compareAscii(a.record.filePath, b.record.filePath),
  );
  return { entries, gaps };
}

export function syncGraph(
  cwd: string,
  input?: SyncTicketGraphInput,
  historyContext?: TicketHistoryContext,
): SyncTicketGraphResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  const configPath = resolveTicketGraphConfigPath(cwd, input?.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const observedAt = new Date().toISOString();
  const scanned = scanTicketsForSync(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const complete = scanned.gaps.length === 0;
  const completeness = complete ? "complete" : "incomplete";
  const ticketIds = [
    ...new Set(scanned.entries.map((entry) => entry.record.id)),
  ].toSorted(compareAscii);

  const items = scanned.entries.map((entry, seq) => ({
    seq,
    ticketId: entry.record.id,
    filePath: entry.record.filePath,
    fileState: "observed" as const,
    historyState: "recorded" as const,
    statusAfter: entry.record.status,
    blockedByAfter: [...entry.record.blockedBy],
    content: entry.rawContent,
    metadata: {
      ...(entry.record.title !== undefined
        ? { title: entry.record.title }
        : {}),
      status: entry.record.status,
      completed: entry.record.completed,
      blockedBy: [...entry.record.blockedBy],
    },
  }));

  const resultStatus = complete
    ? "succeeded"
    : items.length > 0
      ? "partial"
      : "failed";

  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: loaded.config.ticketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: loaded.config.completedStatuses,
    upsertGraph: true,
    operation: "sync",
    copyRoot: loaded.configDir,
    configPath: loaded.configPath,
    observedAt,
    completeness,
    ...(scanned.gaps.length > 0 ? { gaps: scanned.gaps } : {}),
    resultStatus,
    details: {
      ticketsDir: loaded.config.ticketsDir,
      completedStatuses: loaded.config.completedStatuses,
      ticketIds,
      ...(complete ? { manifestTicketIds: ticketIds } : {}),
    },
    items,
  });

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    copyRoot: loaded.configDir,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: [...loaded.config.completedStatuses],
    ...(recorded.observation !== undefined
      ? {
          observationId: recorded.observation.observationId as `obs_${string}`,
          factId: recorded.observation.factId as `obs_${string}`,
        }
      : {}),
    observedAt,
    complete,
    completeness,
    ticketIds,
    ...(complete ? { manifestTicketIds: ticketIds } : {}),
    gaps: scanned.gaps,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
  };
}

export function initGraph(
  cwd: string,
  input: InitTicketGraphInput,
  historyContext?: TicketHistoryContext,
): InitTicketGraphResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  let initialized: Omit<
    InitTicketGraphResult,
    "historyRecorded" | "historyGap"
  >;
  try {
    initialized = initTicketGraphConfig(cwd, input, assertNoLegacyTicketFiles);
  } catch (error) {
    if (
      error instanceof StarTicketsError &&
      error.code === "TICKET_STORAGE_ERROR" &&
      typeof error.details?.ticketGraphId === "string" &&
      typeof error.details.configPath === "string" &&
      typeof error.details.ticketsDir === "string" &&
      Array.isArray(error.details.completedStatuses)
    ) {
      const completedStatuses = error.details.completedStatuses.filter(
        (value): value is string => typeof value === "string",
      );
      const recorded = tryRecordObservation(historyContext, {
        ticketGraphId: error.details.ticketGraphId,
        ticketsDir: error.details.ticketsDir,
        completedStatuses,
        upsertGraph: false,
        operation: "init",
        copyRoot: path.dirname(error.details.configPath),
        configPath: error.details.configPath,
        completeness: "partial",
        resultStatus: "failed",
        details: {
          ticketsDir: error.details.ticketsDir,
          completedStatuses,
          error: {
            code: error.code,
            message: error.message,
          },
        },
        items: [],
      });
      throw new StarTicketsError({
        category: error.category,
        code: error.code,
        message:
          recorded.historyGap !== undefined
            ? `${error.message} History gap [${recorded.historyGap.code}]: ${recorded.historyGap.message}`
            : error.message,
        details: {
          ...error.details,
          fileWritten: false,
          historyRecorded: recorded.historyRecorded,
          ...(recorded.historyGap !== undefined
            ? { historyGap: recorded.historyGap }
            : {}),
        },
        cause: error.cause ?? error,
      });
    }
    throw error;
  }
  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: initialized.ticketGraphId,
    ticketsDir: initialized.ticketsDir,
    completedStatuses: initialized.completedStatuses,
    upsertGraph: true,
    operation: "init",
    copyRoot: path.dirname(initialized.configPath),
    configPath: initialized.configPath,
    completeness: "partial",
    resultStatus: "succeeded",
    details: {
      ticketsDir: initialized.ticketsDir,
      completedStatuses: initialized.completedStatuses,
    },
    items: [],
  });
  return {
    ...initialized,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
  };
}

export function createTicket(
  cwd: string,
  input: CreateTicketInput,
  historyContext?: TicketHistoryContext,
): CreateTicketResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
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

  const scanned = scanTicketsLenient(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const existingIds = new Set(scanned.filesById.keys());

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
    const existingFiles = scanned.filesById.get(ticketId);
    if (existingFiles !== undefined && existingFiles.length > 1) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "DUPLICATE_TICKET_ID",
        message: `Ticket ID '${ticketId}' is already ambiguous across ${existingFiles.map((p) => `'${p}'`).join(", ")}.`,
        details: {
          ticketGraphId: loaded.config.ticketGraphId,
          ticketId,
          filePaths: existingFiles,
        },
      });
    }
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
    const occupiedIds = new Set(existingIds);
    if (historyContext !== undefined) {
      try {
        for (const knownId of loadKnownTicketIds(
          historyContext.stateDirRealpath,
          loaded.config.ticketGraphId,
        )) {
          occupiedIds.add(knownId);
        }
      } catch {
        // Proceed with on-disk IDs; the post-write observation will surface the history gap.
      }
    }
    ticketId = allocateNextTicketId(occupiedIds);
  }

  if (blockedByParsed.data.includes(ticketId)) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: "SELF_DEPENDENCY",
      message: `Ticket '${ticketId}' cannot depend on itself.`,
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        ticketId,
        field: "blockedBy",
        cyclePath: [ticketId, ticketId],
      },
    });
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

  let createFailure:
    | {
        readonly category: "state_conflict" | "storage_error";
        readonly code: "TICKET_FILE_EXISTS" | "TICKET_STORAGE_ERROR";
        readonly message: string;
        readonly cause: unknown;
      }
    | undefined;
  try {
    mkdirSync(path.dirname(filePath), { recursive: true });
  } catch (error) {
    createFailure = {
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to create parent directory for ticket file '${filePath}'.`,
      cause: error,
    };
  }
  if (createFailure === undefined) {
    try {
      writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      const isExists = isNodeErrorWithCode(error, "EEXIST");
      createFailure = {
        category: isExists ? "state_conflict" : "storage_error",
        code: isExists ? "TICKET_FILE_EXISTS" : "TICKET_STORAGE_ERROR",
        message: isExists
          ? `Ticket file already exists at '${filePath}'.`
          : `Failed to write ticket file at '${filePath}'.`,
        cause: error,
      };
    }
  }
  if (createFailure !== undefined) {
    const recorded = tryRecordObservation(historyContext, {
      ticketGraphId: loaded.config.ticketGraphId,
      ticketsDir: loaded.config.ticketsDir,
      completedStatuses: loaded.config.completedStatuses,
      upsertGraph: true,
      operation: "create",
      copyRoot: loaded.configDir,
      configPath: loaded.configPath,
      completeness: "partial",
      resultStatus: "failed",
      details: {
        completedStatuses: loaded.config.completedStatuses,
      },
      items: [
        {
          seq: 0,
          ticketId,
          filePath,
          fileState: "failed",
          historyState: "recorded",
          statusAfter: statusParsed.data,
          blockedByAfter: blockedByParsed.data,
          error: {
            code: createFailure.code,
            message: createFailure.message,
          },
        },
      ],
    });
    throw new StarTicketsError({
      category: createFailure.category,
      code: createFailure.code,
      message:
        recorded.historyGap !== undefined
          ? `${createFailure.message} History gap [${recorded.historyGap.code}]: ${recorded.historyGap.message}`
          : createFailure.message,
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        configPath: loaded.configPath,
        filePath,
        ticketId,
        fileWritten: false,
        historyRecorded: recorded.historyRecorded,
        ...(recorded.historyGap !== undefined
          ? { historyGap: recorded.historyGap }
          : {}),
      },
      cause: createFailure.cause,
    });
  }

  const parsedWritten = parseTicketMarkdown(content, filePath);
  const completedById = new Map<string, boolean>();
  for (const [existingId, records] of scanned.validById.entries()) {
    const existingFiles = scanned.filesById.get(existingId);
    if (
      records.length === 1 &&
      (existingFiles === undefined || existingFiles.length === 1)
    ) {
      completedById.set(existingId, records[0]!.completed);
    }
  }
  const completed = loaded.config.completedStatuses.includes(statusParsed.data);
  completedById.set(ticketId, completed);
  const ticket: TicketRecord = {
    id: ticketId,
    status: statusParsed.data,
    completed,
    blockedBy: [...blockedByParsed.data],
    unfinishedDirectPrerequisites: blockedByParsed.data.filter(
      (depId) => completedById.get(depId) !== true,
    ),
    filePath,
    ...(parsedWritten?.title !== undefined
      ? { title: parsedWritten.title }
      : {}),
    body,
  };

  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: loaded.config.ticketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: loaded.config.completedStatuses,
    upsertGraph: true,
    operation: "create",
    copyRoot: loaded.configDir,
    configPath: loaded.configPath,
    completeness: "partial",
    resultStatus: "succeeded",
    details: {
      completedStatuses: loaded.config.completedStatuses,
    },
    items: [
      {
        seq: 0,
        ticketId: ticket.id,
        filePath: ticket.filePath,
        fileState: "written",
        historyState: "recorded",
        statusAfter: ticket.status,
        blockedByAfter: ticket.blockedBy,
        content,
        metadata: {
          ...(ticket.title !== undefined ? { title: ticket.title } : {}),
          status: ticket.status,
          completed: ticket.completed,
          blockedBy: ticket.blockedBy,
        },
      },
    ],
  });

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    ticket,
    fileWritten: true,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
  };
}

function collectOccupiedHistoricalIds(
  historyContext: TicketHistoryContext | undefined,
  ticketGraphId: string,
  target: Set<string>,
): void {
  if (historyContext === undefined) {
    return;
  }
  try {
    for (const knownId of loadKnownTicketIds(
      historyContext.stateDirRealpath,
      ticketGraphId,
    )) {
      target.add(knownId);
    }
  } catch {
    // Proceed with on-disk IDs; the post-write observation will surface the history gap.
  }
}

const ALLOWED_BATCH_ENTRY_KEYS = new Set([
  "ref",
  "id",
  "status",
  "blockedBy",
  "body",
  "filename",
]);

function mapBatchIssueCategory(
  code: TicketBatchIssueCode,
): StarTicketsErrorCategory {
  switch (code) {
    case "MISSING_PREREQUISITE":
      return "not_found";
    case "UNSUPPORTED_LEGACY_TICKET_FORMAT":
      return "unsupported_format";
    case "TICKET_STORAGE_ERROR":
      return "storage_error";
    case "DUPLICATE_TICKET_REF":
    case "DUPLICATE_TICKET_ID":
    case "TICKET_ID_ALREADY_EXISTS":
    case "TICKET_FILE_EXISTS":
    case "SELF_DEPENDENCY":
    case "DEPENDENCY_CYCLE":
      return "state_conflict";
    case "INVALID_ARGUMENT":
    case "TICKET_FILE_INVALID":
      return "invalid_argument";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryResolveTargetTicketFilePath(
  ticketsDirPath: string,
  ticketId: string,
  filename?: string,
):
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly message: string } {
  try {
    return {
      ok: true,
      filePath: resolveTargetTicketFilePath(ticketsDirPath, ticketId, filename),
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export function batchCreateTickets(
  cwd: string,
  input: BatchCreateTicketsInput,
  historyContext?: TicketHistoryContext,
): BatchCreateTicketsResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  if (!Array.isArray(input.tickets) || input.tickets.length === 0) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "At least one ticket entry is required for batch creation.",
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        configPath: loaded.configPath,
        field: "tickets",
        issues: [
          {
            code: "INVALID_ARGUMENT",
            field: "tickets",
            message:
              "At least one ticket entry is required for batch creation.",
          },
        ],
      },
    });
  }

  const scanned = scanTicketsLenient(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  // Reject unsupported legacy Tickets 2.0 files upfront, but let unrelated
  // corrupt/unreadable/duplicate files be repaired via backfill batches as long
  // as no entry collides with an existing ID or references an ambiguous ID.
  const issues: TicketBatchIssue[] = scanned.issues
    .filter((issue) => issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT")
    .map((issue) => ({
      code: issue.code,
      message: issue.message,
      ...(issue.ticketId !== undefined ? { ticketId: issue.ticketId } : {}),
      ...(issue.filePath !== undefined ? { filePath: issue.filePath } : {}),
      ...(issue.field !== undefined ? { field: issue.field } : {}),
      ...(issue.cyclePath !== undefined ? { cyclePath: issue.cyclePath } : {}),
    }));
  const existingDuplicateIds = new Set<string>();
  for (const id of [...scanned.filesById.keys()].toSorted(compareAscii)) {
    const filePaths = scanned.filesById.get(id)!;
    if (filePaths.length > 1) {
      existingDuplicateIds.add(id);
    }
  }

  const occupiedIds = new Set<string>(scanned.filesById.keys());
  collectOccupiedHistoricalIds(
    historyContext,
    loaded.config.ticketGraphId,
    occupiedIds,
  );

  type DraftBatchEntry = {
    readonly index: number;
    ref?: string;
    explicitId?: string;
    hasInvalidId: boolean;
    ticketId?: string;
    status?: string;
    body?: string;
    filename?: string;
    hasValidFilename: boolean;
    filePath?: string;
    rawBlockedBy: string[];
    resolvedBlockedBy: string[];
  };

  const drafts: DraftBatchEntry[] = [];
  const refFirstIndex = new Map<string, number>();
  const duplicateRefs = new Set<string>();
  const explicitIdFirstIndex = new Map<string, number>();
  const duplicateBatchIds = new Set<string>();

  // Pass 1: validate fields, collect unique refs and reserve explicit IDs before auto-allocation.
  for (let index = 0; index < input.tickets.length; index += 1) {
    const raw: unknown = input.tickets[index];
    const draft: DraftBatchEntry = {
      index,
      hasInvalidId: false,
      hasValidFilename: true,
      rawBlockedBy: [],
      resolvedBlockedBy: [],
    };
    drafts.push(draft);

    if (!isPlainObject(raw)) {
      issues.push({
        code: "INVALID_ARGUMENT",
        index,
        field: "tickets",
        message: `Batch ticket entry at index ${String(index)} must be an object.`,
      });
      continue;
    }

    for (const key of Object.keys(raw)) {
      if (!ALLOWED_BATCH_ENTRY_KEYS.has(key)) {
        issues.push({
          code: "INVALID_ARGUMENT",
          index,
          field: key,
          message: `Unknown field '${key}' in batch ticket entry at index ${String(index)}.`,
        });
      }
    }

    if (raw.ref !== undefined) {
      const refParsed = ticketBatchRefSchema.safeParse(raw.ref);
      if (!refParsed.success) {
        issues.push({
          code: "INVALID_ARGUMENT",
          index,
          field: "ref",
          message:
            refParsed.error.issues[0]?.message ??
            `Invalid ref in batch ticket entry at index ${String(index)}.`,
        });
      } else {
        const ref = refParsed.data;
        draft.ref = ref;
        if (refFirstIndex.has(ref)) {
          duplicateRefs.add(ref);
          issues.push({
            code: "DUPLICATE_TICKET_REF",
            index,
            ref,
            field: "ref",
            message: `Duplicate batch ref '${ref}' (already declared at index ${String(refFirstIndex.get(ref))}).`,
          });
        } else {
          refFirstIndex.set(ref, index);
        }
      }
    }

    if (raw.id !== undefined) {
      const idParsed = ticketIdSchema.safeParse(raw.id);
      if (!idParsed.success) {
        draft.hasInvalidId = true;
        issues.push({
          code: "INVALID_ARGUMENT",
          index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          field: "id",
          message:
            idParsed.error.issues[0]?.message ??
            `Invalid ticket ID in batch ticket entry at index ${String(index)}.`,
        });
      } else {
        const id = idParsed.data;
        draft.explicitId = id;
        occupiedIds.add(id);
        if (explicitIdFirstIndex.has(id)) {
          duplicateBatchIds.add(id);
          issues.push({
            code: "DUPLICATE_TICKET_ID",
            index,
            ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
            ticketId: id,
            field: "id",
            message: `Duplicate explicit ticket ID '${id}' in batch (already declared at index ${String(explicitIdFirstIndex.get(id))}).`,
          });
        } else {
          explicitIdFirstIndex.set(id, index);
          draft.ticketId = id;
        }
        if (scanned.filesById.has(id)) {
          issues.push({
            code: "TICKET_ID_ALREADY_EXISTS",
            index,
            ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
            ticketId: id,
            field: "id",
            message: `Ticket ID '${id}' already exists in graph '${loaded.config.ticketGraphId}'.`,
          });
        }
      }
    }

    const statusParsed = ticketStatusSchema.safeParse(raw.status);
    if (!statusParsed.success) {
      issues.push({
        code: "INVALID_ARGUMENT",
        index,
        ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
        ...(draft.explicitId !== undefined
          ? { ticketId: draft.explicitId }
          : {}),
        field: "status",
        message:
          statusParsed.error.issues[0]?.message ??
          `Invalid status in batch ticket entry at index ${String(index)}.`,
      });
    } else {
      draft.status = statusParsed.data;
    }

    if (typeof raw.body !== "string") {
      issues.push({
        code: "INVALID_ARGUMENT",
        index,
        ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
        ...(draft.explicitId !== undefined
          ? { ticketId: draft.explicitId }
          : {}),
        field: "body",
        message: `Batch ticket entry at index ${String(index)} must provide a string 'body'.`,
      });
    } else {
      draft.body = raw.body;
    }

    if (raw.filename !== undefined) {
      if (typeof raw.filename !== "string" || raw.filename.length === 0) {
        draft.hasValidFilename = false;
        issues.push({
          code: "INVALID_ARGUMENT",
          index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          ...(draft.explicitId !== undefined
            ? { ticketId: draft.explicitId }
            : {}),
          field: "filename",
          message: `Invalid filename in batch ticket entry at index ${String(index)}: expected a non-empty relative POSIX '.md' path.`,
        });
      } else {
        const probe = tryResolveTargetTicketFilePath(
          loaded.ticketsDirPath,
          draft.explicitId ?? "probe",
          raw.filename,
        );
        if (!probe.ok) {
          draft.hasValidFilename = false;
          issues.push({
            code: "INVALID_ARGUMENT",
            index,
            ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
            ...(draft.explicitId !== undefined
              ? { ticketId: draft.explicitId }
              : {}),
            field: "filename",
            message: probe.message,
          });
        } else {
          draft.filename = raw.filename;
        }
      }
    }

    if (raw.blockedBy !== undefined) {
      if (!Array.isArray(raw.blockedBy)) {
        issues.push({
          code: "INVALID_ARGUMENT",
          index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          ...(draft.explicitId !== undefined
            ? { ticketId: draft.explicitId }
            : {}),
          field: "blockedBy",
          message: `Field 'blockedBy' in batch ticket entry at index ${String(index)} must be an array of strings.`,
        });
      } else {
        const seenRawDeps = new Set<string>();
        for (const dep of raw.blockedBy) {
          if (typeof dep !== "string" || dep.length === 0) {
            issues.push({
              code: "INVALID_ARGUMENT",
              index,
              ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
              ...(draft.explicitId !== undefined
                ? { ticketId: draft.explicitId }
                : {}),
              field: "blockedBy",
              message: `Each entry in 'blockedBy' at index ${String(index)} must be a non-empty string.`,
            });
            continue;
          }
          if (seenRawDeps.has(dep)) {
            issues.push({
              code: "INVALID_ARGUMENT",
              index,
              ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
              ...(draft.explicitId !== undefined
                ? { ticketId: draft.explicitId }
                : {}),
              field: "blockedBy",
              message: `Duplicate prerequisite reference '${dep}' in batch ticket entry at index ${String(index)}.`,
            });
            continue;
          }
          seenRawDeps.add(dep);
          draft.rawBlockedBy.push(dep);
        }
      }
    }
  }

  // Pass 2: assign auto IDs, check ref/ID collisions, and verify target file paths.
  const refToTicketId: Record<string, string> = {};
  const batchById = new Map<string, DraftBatchEntry>();
  const idOwnerIndex = new Map<string, number>();

  for (const draft of drafts) {
    if (
      draft.explicitId === undefined &&
      !draft.hasInvalidId &&
      draft.ticketId === undefined
    ) {
      const allocated = allocateNextTicketId(occupiedIds);
      occupiedIds.add(allocated);
      draft.ticketId = allocated;
    }
    if (draft.ticketId !== undefined) {
      batchById.set(draft.ticketId, draft);
      idOwnerIndex.set(draft.ticketId, draft.index);
    }
  }

  const conflictingRefs = new Set<string>();
  for (const draft of drafts) {
    if (draft.ref === undefined || duplicateRefs.has(draft.ref)) {
      continue;
    }
    const existingHit = scanned.filesById.has(draft.ref);
    const otherBatchOwner = idOwnerIndex.get(draft.ref);
    if (existingHit) {
      conflictingRefs.add(draft.ref);
      issues.push({
        code: "DUPLICATE_TICKET_REF",
        index: draft.index,
        ref: draft.ref,
        ...(draft.ticketId !== undefined ? { ticketId: draft.ticketId } : {}),
        field: "ref",
        message: `Batch ref '${draft.ref}' conflicts with existing ticket ID '${draft.ref}'.`,
      });
      continue;
    }
    if (otherBatchOwner !== undefined && otherBatchOwner !== draft.index) {
      conflictingRefs.add(draft.ref);
      issues.push({
        code: "DUPLICATE_TICKET_REF",
        index: draft.index,
        ref: draft.ref,
        ...(draft.ticketId !== undefined ? { ticketId: draft.ticketId } : {}),
        field: "ref",
        message: `Batch ref '${draft.ref}' conflicts with ticket ID assigned at index ${String(otherBatchOwner)}.`,
      });
      continue;
    }
    if (draft.ticketId !== undefined) {
      refToTicketId[draft.ref] = draft.ticketId;
    }
  }

  const seenFilePaths = new Map<string, number>();
  for (const draft of drafts) {
    if (draft.ticketId === undefined || !draft.hasValidFilename) {
      continue;
    }
    const resolved = tryResolveTargetTicketFilePath(
      loaded.ticketsDirPath,
      draft.ticketId,
      draft.filename,
    );
    if (!resolved.ok) {
      issues.push({
        code: "INVALID_ARGUMENT",
        index: draft.index,
        ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
        ticketId: draft.ticketId,
        field: "filename",
        message: resolved.message,
      });
      continue;
    }
    draft.filePath = resolved.filePath;
    if (existsSync(resolved.filePath)) {
      issues.push({
        code: "TICKET_FILE_EXISTS",
        index: draft.index,
        ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
        ticketId: draft.ticketId,
        filePath: resolved.filePath,
        field: "filename",
        message: `Ticket file already exists at '${resolved.filePath}'.`,
      });
    }
    const priorIndex = seenFilePaths.get(resolved.filePath);
    if (priorIndex !== undefined) {
      issues.push({
        code: "TICKET_FILE_EXISTS",
        index: draft.index,
        ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
        ticketId: draft.ticketId,
        filePath: resolved.filePath,
        field: "filename",
        message: `Target file '${resolved.filePath}' collides with batch ticket entry at index ${String(priorIndex)}.`,
      });
    } else {
      seenFilePaths.set(resolved.filePath, draft.index);
    }
  }

  // Pass 3: resolve blockedBy refs/IDs and check missing prereqs, self-deps, duplicate resolved deps, and cycles.
  for (const draft of drafts) {
    if (draft.ticketId === undefined) {
      continue;
    }
    const seenResolved = new Set<string>();
    for (const rawDep of draft.rawBlockedBy) {
      if (duplicateRefs.has(rawDep) || conflictingRefs.has(rawDep)) {
        continue;
      }
      let resolvedDep: string | undefined;
      if (Object.hasOwn(refToTicketId, rawDep)) {
        resolvedDep = refToTicketId[rawDep]!;
      } else if (batchById.has(rawDep)) {
        resolvedDep = rawDep;
      } else if (duplicateBatchIds.has(rawDep)) {
        continue;
      } else if (scanned.filesById.has(rawDep)) {
        if (existingDuplicateIds.has(rawDep)) {
          issues.push({
            code: "DUPLICATE_TICKET_ID",
            index: draft.index,
            ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
            ticketId: draft.ticketId,
            field: "blockedBy",
            message: `Prerequisite ticket ID '${rawDep}' is ambiguous in graph '${loaded.config.ticketGraphId}'.`,
          });
          continue;
        }
        resolvedDep = rawDep;
      } else {
        issues.push({
          code: "MISSING_PREREQUISITE",
          index: draft.index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          ticketId: draft.ticketId,
          field: "blockedBy",
          message: `Ticket '${draft.ticketId}' references missing prerequisite '${rawDep}'.`,
        });
        continue;
      }

      if (resolvedDep === draft.ticketId) {
        const viaRef = rawDep !== draft.ticketId ? ` via ref '${rawDep}'` : "";
        issues.push({
          code: "SELF_DEPENDENCY",
          index: draft.index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          ticketId: draft.ticketId,
          ...(draft.filePath !== undefined ? { filePath: draft.filePath } : {}),
          field: "blockedBy",
          cyclePath: [draft.ticketId, draft.ticketId],
          message: `Ticket '${draft.ticketId}' cannot depend on itself${viaRef}.`,
        });
        continue;
      }

      if (seenResolved.has(resolvedDep)) {
        issues.push({
          code: "INVALID_ARGUMENT",
          index: draft.index,
          ...(draft.ref !== undefined ? { ref: draft.ref } : {}),
          ticketId: draft.ticketId,
          field: "blockedBy",
          message: `Prerequisite '${rawDep}' resolves to duplicate ticket ID '${resolvedDep}' in ticket '${draft.ticketId}'.`,
        });
        continue;
      }

      seenResolved.add(resolvedDep);
      draft.resolvedBlockedBy.push(resolvedDep);
    }
  }

  const mergedEdges = new Map<string, readonly string[]>();
  const filePathById = new Map<string, string>();
  for (const [id, records] of scanned.validById.entries()) {
    if (!existingDuplicateIds.has(id) && records.length === 1) {
      mergedEdges.set(id, records[0]!.blockedBy);
      filePathById.set(id, records[0]!.filePath);
    }
  }
  const batchIdsForCycle: string[] = [];
  for (const [id, draft] of batchById.entries()) {
    if (scanned.filesById.has(id)) {
      continue;
    }
    mergedEdges.set(id, draft.resolvedBlockedBy);
    if (draft.filePath !== undefined) {
      filePathById.set(id, draft.filePath);
    }
    batchIdsForCycle.push(id);
  }
  const seenCycleKeys = new Set<string>();
  for (const batchId of batchIdsForCycle.toSorted(compareAscii)) {
    const rawCycle = findCycleThroughTarget(batchId, mergedEdges);
    if (rawCycle === undefined || rawCycle.length < 2) {
      continue;
    }
    const cyclePath = canonicalizeCyclePath(rawCycle.slice(0, -1));
    const key = cyclePath.join("\0");
    if (seenCycleKeys.has(key)) {
      continue;
    }
    seenCycleKeys.add(key);
    const anchorId = cyclePath[0]!;
    const anchorFile = filePathById.get(anchorId);
    issues.push({
      code: "DEPENDENCY_CYCLE",
      ticketId: anchorId,
      ...(anchorFile !== undefined ? { filePath: anchorFile } : {}),
      field: "blocked_by",
      cyclePath,
      message: `Dependency cycle detected: ${cyclePath.join(" -> ")}.`,
    });
  }

  if (issues.length > 0) {
    const primary = issues[0]!;
    const summaryMessage =
      issues.length === 1
        ? primary.message
        : `Batch pre-check failed with ${String(issues.length)} issues; no files were written and no history was recorded. First issue: ${primary.message}`;
    throw new StarTicketsError({
      category: mapBatchIssueCategory(primary.code),
      code: primary.code,
      message: summaryMessage,
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        configPath: loaded.configPath,
        ...(primary.ticketId !== undefined
          ? { ticketId: primary.ticketId }
          : {}),
        ...(primary.filePath !== undefined
          ? { filePath: primary.filePath }
          : {}),
        ...(primary.field !== undefined ? { field: primary.field } : {}),
        ...(primary.cyclePath !== undefined
          ? { cyclePath: primary.cyclePath }
          : {}),
        issues,
      },
    });
  }

  const completedSet = new Set(loaded.config.completedStatuses);
  const prepared = drafts.map((draft) => {
    const ticketId = draft.ticketId!;
    const status = draft.status!;
    const body = draft.body!;
    const filePath = draft.filePath!;
    const resolvedBlockedBy = draft.resolvedBlockedBy;
    const content = serializeTicketMarkdown({
      id: ticketId,
      status,
      blockedBy: resolvedBlockedBy,
      body,
    });
    const parsedWritten = parseTicketMarkdown(content, filePath);
    return {
      ref: draft.ref,
      ticketId,
      status,
      resolvedBlockedBy,
      body,
      filePath,
      content,
      title: parsedWritten?.title,
      completed: completedSet.has(status),
    };
  });

  const executionResults: Array<{
    readonly ref?: string | undefined;
    readonly ticketId: string;
    readonly status: string;
    readonly resolvedBlockedBy: readonly string[];
    readonly filePath: string;
    readonly content: string;
    readonly title?: string | undefined;
    readonly completed: boolean;
    readonly fileState: "written" | "failed" | "not_attempted";
    readonly error?: { readonly code: string; readonly message: string };
  }> = [];
  let writeFailure: StarTicketsError | undefined;

  for (const entry of prepared) {
    if (writeFailure !== undefined) {
      executionResults.push({
        ...entry,
        fileState: "not_attempted",
      });
      continue;
    }

    let itemFailure: StarTicketsError | undefined;
    try {
      mkdirSync(path.dirname(entry.filePath), { recursive: true });
    } catch (error) {
      itemFailure = new StarTicketsError({
        category: "storage_error",
        code: "TICKET_STORAGE_ERROR",
        message: `Failed to create parent directory for ticket file '${entry.filePath}'.`,
        details: { filePath: entry.filePath, ticketId: entry.ticketId },
        cause: error,
      });
    }
    if (itemFailure === undefined) {
      try {
        writeFileSync(entry.filePath, entry.content, {
          encoding: "utf8",
          flag: "wx",
        });
      } catch (error) {
        const isExists = isNodeErrorWithCode(error, "EEXIST");
        itemFailure = new StarTicketsError({
          category: isExists ? "state_conflict" : "storage_error",
          code: isExists ? "TICKET_FILE_EXISTS" : "TICKET_STORAGE_ERROR",
          message: isExists
            ? `Ticket file already exists at '${entry.filePath}'.`
            : `Failed to write ticket file at '${entry.filePath}'.`,
          details: { filePath: entry.filePath, ticketId: entry.ticketId },
          cause: error,
        });
      }
    }

    if (itemFailure !== undefined) {
      writeFailure = itemFailure;
      executionResults.push({
        ...entry,
        fileState: "failed",
        error: {
          code: itemFailure.code,
          message: itemFailure.message,
        },
      });
      continue;
    }

    executionResults.push({
      ...entry,
      fileState: "written",
    });
  }

  const anyWritten = executionResults.some(
    (entry) => entry.fileState === "written",
  );
  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: loaded.config.ticketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: loaded.config.completedStatuses,
    upsertGraph: true,
    operation: "batch",
    copyRoot: loaded.configDir,
    configPath: loaded.configPath,
    completeness: "partial",
    resultStatus:
      writeFailure === undefined
        ? "succeeded"
        : anyWritten
          ? "partial"
          : "failed",
    details: {
      completedStatuses: loaded.config.completedStatuses,
      ...(Object.keys(refToTicketId).length > 0 ? { refToTicketId } : {}),
    },
    items: executionResults.map((entry, seq) => ({
      seq,
      ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
      ticketId: entry.ticketId,
      filePath: entry.filePath,
      fileState: entry.fileState,
      historyState:
        entry.fileState === "not_attempted" ? "not_attempted" : "recorded",
      statusAfter: entry.status,
      blockedByAfter: entry.resolvedBlockedBy,
      ...(entry.fileState === "written"
        ? {
            content: entry.content,
            metadata: {
              ...(entry.title !== undefined ? { title: entry.title } : {}),
              status: entry.status,
              completed: entry.completed,
              blockedBy: [...entry.resolvedBlockedBy],
            },
          }
        : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    })),
  });

  const items: BatchCreateTicketItemResult[] = executionResults.map((entry) => {
    const historyState =
      entry.fileState === "not_attempted"
        ? "not_attempted"
        : recorded.historyRecorded
          ? "recorded"
          : "failed";
    return {
      ...(entry.ref !== undefined ? { ref: entry.ref } : {}),
      ticketId: entry.ticketId,
      filePath: entry.filePath,
      fileState: entry.fileState,
      historyState,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(recorded.historyGap !== undefined && historyState === "failed"
        ? { historyGap: recorded.historyGap }
        : {}),
    };
  });

  if (writeFailure !== undefined) {
    throw new StarTicketsError({
      category: writeFailure.category,
      code: writeFailure.code,
      message:
        recorded.historyGap !== undefined
          ? `${writeFailure.message} History gap [${recorded.historyGap.code}]: ${recorded.historyGap.message}`
          : writeFailure.message,
      details: {
        ...writeFailure.details,
        ticketGraphId: loaded.config.ticketGraphId,
        configPath: loaded.configPath,
        refToTicketId,
        ...(anyWritten ? {} : { fileWritten: false }),
        historyRecorded: recorded.historyRecorded,
        ...(recorded.historyGap !== undefined
          ? { historyGap: recorded.historyGap }
          : {}),
        items,
      },
      cause: writeFailure.cause ?? writeFailure,
    });
  }

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    refToTicketId,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
    items,
  };
}

export function listHistory(
  cwd: string,
  input: ListTicketHistoryInput | undefined,
  historyContext: TicketHistoryContext,
): ListTicketHistoryResult {
  assertSupportedStateDir(historyContext.stateDirRealpath);
  if (input?.configPath !== undefined && input.graphId !== undefined) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "Specify either configPath or graphId, not both.",
      details: { field: "graphId" },
    });
  }

  let ticketGraphId: string | undefined;
  if (input?.graphId !== undefined) {
    const parsedGraphId = ticketGraphIdSchema.safeParse(input.graphId);
    if (!parsedGraphId.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message:
          parsedGraphId.error.issues[0]?.message ?? "Invalid ticket graph ID.",
        details: { field: "graphId" },
      });
    }
    ticketGraphId = parsedGraphId.data;
  } else if (input?.configPath !== undefined || input?.turnId === undefined) {
    const configPath = resolveTicketGraphConfigPath(cwd, input?.configPath);
    ticketGraphId = loadTicketGraphConfig(configPath).config.ticketGraphId;
  }

  let turnId: string | undefined;
  if (input?.turnId !== undefined) {
    const parsedTurnId = turnIdSchema.safeParse(input.turnId);
    if (!parsedTurnId.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: parsedTurnId.error.issues[0]?.message ?? "Invalid turn ID.",
        details: { field: "turnId" },
      });
    }
    turnId = parsedTurnId.data;
  }

  let ticketId: string | undefined;
  if (input?.ticketId !== undefined) {
    const parsedTicketId = ticketIdSchema.safeParse(input.ticketId);
    if (!parsedTicketId.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message:
          parsedTicketId.error.issues[0]?.message ?? "Invalid ticket ID.",
        details: { field: "ticketId", ticketId: input.ticketId },
      });
    }
    ticketId = parsedTicketId.data;
  }

  let copyRoot: string | undefined;
  if (input?.copyRoot !== undefined) {
    if (
      input.copyRoot.trim().length === 0 ||
      /[\0\r\n]/u.test(input.copyRoot)
    ) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: "copyRoot must be a non-empty single-line path.",
        details: { field: "copyRoot" },
      });
    }
    copyRoot = path.resolve(cwd, input.copyRoot);
  }

  return listTicketHistory(historyContext.stateDirRealpath, {
    ...(ticketGraphId !== undefined ? { ticketGraphId } : {}),
    ...(turnId !== undefined ? { turnId } : {}),
    ...(copyRoot !== undefined ? { copyRoot } : {}),
    ...(ticketId !== undefined ? { ticketId } : {}),
    ...(input?.includeContent !== undefined
      ? { includeContent: input.includeContent }
      : {}),
    ...(input?.limit !== undefined ? { limit: input.limit } : {}),
    ...(input?.cursor !== undefined ? { cursor: input.cursor } : {}),
  });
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
  const filterParsed = ticketListFilterSchema.safeParse(input?.filter ?? "all");
  if (!filterParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        filterParsed.error.issues[0]?.message ??
        "Invalid filter: expected 'all', 'unblocked', or 'blocked'.",
      details: { field: "filter" },
    });
  }
  let statusFilter: string | undefined;
  if (input?.status !== undefined) {
    const statusParsed = ticketStatusSchema.safeParse(input.status);
    if (!statusParsed.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: statusParsed.error.issues[0]?.message ?? "Invalid status.",
        details: { field: "status" },
      });
    }
    statusFilter = statusParsed.data;
  }

  const configPath = resolveTicketGraphConfigPath(cwd, input?.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const tickets = loadAllTickets(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const filter = filterParsed.data;
  const filtered = tickets.filter((ticket) => {
    if (statusFilter !== undefined && ticket.status !== statusFilter) {
      return false;
    }
    if (filter === "unblocked") {
      return (
        !ticket.completed && ticket.unfinishedDirectPrerequisites.length === 0
      );
    }
    if (filter === "blocked") {
      return (
        !ticket.completed && ticket.unfinishedDirectPrerequisites.length > 0
      );
    }
    return true;
  });
  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    completedStatuses: loaded.config.completedStatuses,
    items: filtered.map(toTicketSummary),
  };
}

function resolveUniqueValidTicket(
  scanned: ScannedGraph,
  ticketGraphId: string,
  ticketId: string,
): TicketRecord {
  const matchingFiles = scanned.filesById.get(ticketId);
  if (matchingFiles === undefined || matchingFiles.length === 0) {
    throw new StarTicketsError({
      category: "not_found",
      code: "TICKET_NOT_FOUND",
      message: `Ticket '${ticketId}' not found in graph '${ticketGraphId}'.`,
      details: { ticketGraphId, ticketId },
    });
  }
  if (matchingFiles.length > 1) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: "DUPLICATE_TICKET_ID",
      message: `Duplicate ticket ID '${ticketId}' found in ${matchingFiles.map((p) => `'${p}'`).join(", ")}.`,
      details: {
        ticketGraphId,
        ticketId,
        filePath: matchingFiles[0],
        filePaths: matchingFiles,
        field: "id",
      },
    });
  }
  const validRecords = scanned.validById.get(ticketId);
  if (validRecords === undefined || validRecords.length !== 1) {
    const fileError = scanned.errorByFile.get(matchingFiles[0]!);
    if (fileError !== undefined) {
      throw fileError;
    }
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "TICKET_FILE_INVALID",
      message: `Ticket '${ticketId}' at '${matchingFiles[0]}' cannot be modified because it is invalid.`,
      details: { ticketGraphId, ticketId, filePath: matchingFiles[0] },
    });
  }
  return validRecords[0]!;
}

function findCycleThroughTarget(
  targetId: string,
  edgesById: ReadonlyMap<string, readonly string[]>,
): string[] | undefined {
  const visited = new Set<string>();
  const pathStack: string[] = [targetId];

  const dfs = (currentId: string): string[] | undefined => {
    if (currentId === targetId) {
      return [...pathStack];
    }
    if (visited.has(currentId)) {
      return undefined;
    }
    visited.add(currentId);
    const deps = edgesById.get(currentId);
    if (deps !== undefined) {
      for (const nextId of deps) {
        if (!edgesById.has(nextId)) {
          continue;
        }
        pathStack.push(nextId);
        const found = dfs(nextId);
        if (found !== undefined) {
          return found;
        }
        pathStack.pop();
      }
    }
    return undefined;
  };

  const starts = edgesById.get(targetId) ?? [];
  for (const startDep of starts) {
    if (!edgesById.has(startDep)) {
      continue;
    }
    pathStack.push(startDep);
    const found = dfs(startDep);
    if (found !== undefined) {
      return found;
    }
    pathStack.pop();
  }
  return undefined;
}

function arraysEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function writeTicketFile(
  filePath: string,
  content: string,
  ticketId: string,
): void {
  try {
    writeFileSync(filePath, content, "utf8");
  } catch (error) {
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to write ticket file '${filePath}'.`,
      details: { filePath, ticketId },
      cause: error,
    });
  }
}

function readTicketFileRaw(filePath: string, ticketId: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch (error) {
    throw new StarTicketsError({
      category: "storage_error",
      code: "TICKET_STORAGE_ERROR",
      message: `Failed to read ticket file '${filePath}'.`,
      details: { filePath, ticketId },
      cause: error,
    });
  }
}

export function updateTicketStatus(
  cwd: string,
  input: UpdateTicketStatusInput,
  historyContext?: TicketHistoryContext,
): UpdateTicketStatusResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  const statusParsed = ticketStatusSchema.safeParse(input.status);
  if (!statusParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: statusParsed.error.issues[0]?.message ?? "Invalid status.",
      details: { field: "status" },
    });
  }
  if (input.ticketIds.length === 0) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: "At least one ticket ID is required.",
      details: { field: "ticketIds" },
    });
  }

  const seenIds = new Set<string>();
  const targetIds: string[] = [];
  for (const rawId of input.ticketIds) {
    const idParsed = ticketIdSchema.safeParse(rawId);
    if (!idParsed.success) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: idParsed.error.issues[0]?.message ?? "Invalid ticket ID.",
        details: { field: "ticketIds", ticketId: rawId },
      });
    }
    if (seenIds.has(idParsed.data)) {
      throw new StarTicketsError({
        category: "invalid_argument",
        code: "INVALID_ARGUMENT",
        message: `Duplicate target ticket ID '${idParsed.data}' in status update request.`,
        details: { field: "ticketIds", ticketId: idParsed.data },
      });
    }
    seenIds.add(idParsed.data);
    targetIds.push(idParsed.data);
  }

  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const scanned = scanTicketsLenient(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const completedSet = new Set(loaded.config.completedStatuses);
  const nextStatus = statusParsed.data;

  // Validate and prepare every target before writing any file on disk.
  const prepared: Array<{
    readonly record: TicketRecord;
    readonly rawContent: string;
    readonly updatedContent?: string;
  }> = [];
  for (const ticketId of targetIds) {
    const record = resolveUniqueValidTicket(
      scanned,
      loaded.config.ticketGraphId,
      ticketId,
    );
    const rawContent = readTicketFileRaw(record.filePath, record.id);
    if (record.status === nextStatus) {
      prepared.push({ record, rawContent });
      continue;
    }
    const updatedContent = replaceTicketStatusInMarkdown(
      rawContent,
      record.filePath,
      nextStatus,
    );
    prepared.push({ record, rawContent, updatedContent });
  }

  const results: Array<{
    readonly ticketId: string;
    readonly filePath: string;
    readonly beforeStatus: string;
    readonly afterStatus: string;
    readonly completed: boolean;
    readonly fileWritten: boolean;
    readonly fileState: "written" | "unchanged" | "failed" | "not_attempted";
    readonly blockedBy: readonly string[];
    readonly title?: string;
    readonly content?: string;
    readonly error?: { readonly code: string; readonly message: string };
  }> = [];
  let writeFailure: StarTicketsError | undefined;
  for (let i = 0; i < prepared.length; i += 1) {
    const entry = prepared[i]!;
    const { record, rawContent, updatedContent } = entry;
    if (writeFailure !== undefined) {
      results.push({
        ticketId: record.id,
        filePath: record.filePath,
        beforeStatus: record.status,
        afterStatus: nextStatus,
        completed: record.completed,
        fileWritten: false,
        fileState: "not_attempted",
        blockedBy: record.blockedBy,
        ...(record.title !== undefined ? { title: record.title } : {}),
      });
      continue;
    }
    const fileWritten = updatedContent !== undefined;
    const finalContent = updatedContent ?? rawContent;
    if (fileWritten) {
      try {
        writeTicketFile(record.filePath, updatedContent, record.id);
      } catch (error) {
        const storageErr =
          error instanceof StarTicketsError
            ? error
            : new StarTicketsError({
                category: "storage_error",
                code: "TICKET_STORAGE_ERROR",
                message: `Failed to write ticket file '${record.filePath}'.`,
                details: { filePath: record.filePath, ticketId: record.id },
                cause: error,
              });
        writeFailure = storageErr;
        results.push({
          ticketId: record.id,
          filePath: record.filePath,
          beforeStatus: record.status,
          afterStatus: nextStatus,
          completed: record.completed,
          fileWritten: false,
          fileState: "failed",
          blockedBy: record.blockedBy,
          ...(record.title !== undefined ? { title: record.title } : {}),
          error: {
            code: storageErr.code,
            message: storageErr.message,
          },
        });
        continue;
      }
    }
    results.push({
      ticketId: record.id,
      filePath: record.filePath,
      beforeStatus: record.status,
      afterStatus: nextStatus,
      completed: completedSet.has(nextStatus),
      fileWritten,
      fileState: fileWritten ? "written" : "unchanged",
      blockedBy: record.blockedBy,
      ...(record.title !== undefined ? { title: record.title } : {}),
      content: finalContent,
    });
  }

  const anyWritten = results.some((item) => item.fileState === "written");
  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: loaded.config.ticketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: loaded.config.completedStatuses,
    upsertGraph: true,
    operation: "status",
    copyRoot: loaded.configDir,
    configPath: loaded.configPath,
    completeness: "partial",
    resultStatus:
      writeFailure === undefined
        ? "succeeded"
        : anyWritten
          ? "partial"
          : "failed",
    details: {
      targetStatus: nextStatus,
      completedStatuses: loaded.config.completedStatuses,
    },
    items: results.map((item, seq) => ({
      seq,
      ticketId: item.ticketId,
      filePath: item.filePath,
      fileState: item.fileState,
      historyState:
        item.fileState === "not_attempted" ? "not_attempted" : "recorded",
      statusBefore: item.beforeStatus,
      ...(item.fileState !== "not_attempted"
        ? { statusAfter: item.afterStatus }
        : {}),
      blockedByBefore: item.blockedBy,
      blockedByAfter: item.blockedBy,
      ...(item.content !== undefined ? { content: item.content } : {}),
      metadata: {
        ...(item.title !== undefined ? { title: item.title } : {}),
        status:
          item.fileState === "written" || item.fileState === "unchanged"
            ? item.afterStatus
            : item.beforeStatus,
        completed: item.completed,
        blockedBy: [...item.blockedBy],
      },
      ...(item.error !== undefined ? { error: item.error } : {}),
    })),
  });

  const items: UpdateTicketStatusItemResult[] = results.map((item) => {
    const historyState =
      item.fileState === "not_attempted"
        ? "not_attempted"
        : recorded.historyRecorded
          ? "recorded"
          : "failed";
    return {
      ticketId: item.ticketId,
      filePath: item.filePath,
      beforeStatus: item.beforeStatus,
      afterStatus: item.afterStatus,
      completed: item.completed,
      fileWritten: item.fileWritten,
      fileState: item.fileState,
      historyState,
      ...(item.error !== undefined ? { error: item.error } : {}),
      ...(recorded.historyGap !== undefined && historyState === "failed"
        ? { historyGap: recorded.historyGap }
        : {}),
    };
  });

  if (writeFailure !== undefined) {
    throw new StarTicketsError({
      category: writeFailure.category,
      code: writeFailure.code,
      message:
        recorded.historyGap !== undefined
          ? `${writeFailure.message} History gap [${recorded.historyGap.code}]: ${recorded.historyGap.message}`
          : writeFailure.message,
      details: {
        ...writeFailure.details,
        ticketGraphId: loaded.config.ticketGraphId,
        configPath: loaded.configPath,
        ...(anyWritten ? {} : { fileWritten: false }),
        historyRecorded: recorded.historyRecorded,
        ...(recorded.historyGap !== undefined
          ? { historyGap: recorded.historyGap }
          : {}),
        items,
      },
      cause: writeFailure.cause ?? writeFailure,
    });
  }

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    status: nextStatus,
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
    items,
  };
}

export function updateTicketDeps(
  cwd: string,
  input: UpdateTicketDepsInput,
  historyContext?: TicketHistoryContext,
): UpdateTicketDepsResult {
  if (historyContext !== undefined) {
    assertSupportedStateDir(historyContext.stateDirRealpath);
  }
  const idParsed = ticketIdSchema.safeParse(input.ticketId);
  if (!idParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message: idParsed.error.issues[0]?.message ?? "Invalid ticket ID.",
      details: { field: "ticketId", ticketId: input.ticketId },
    });
  }
  const blockedByParsed = ticketBlockedBySchema.safeParse(input.blockedBy);
  if (!blockedByParsed.success) {
    throw new StarTicketsError({
      category: "invalid_argument",
      code: "INVALID_ARGUMENT",
      message:
        blockedByParsed.error.issues[0]?.message ?? "Invalid blockedBy list.",
      details: { field: "blocked_by", ticketId: idParsed.data },
    });
  }

  const configPath = resolveTicketGraphConfigPath(cwd, input.configPath);
  const loaded = loadTicketGraphConfig(configPath);
  const scanned = scanTicketsLenient(
    loaded.ticketsDirPath,
    loaded.config.completedStatuses,
  );
  const targetId = idParsed.data;
  const target = resolveUniqueValidTicket(
    scanned,
    loaded.config.ticketGraphId,
    targetId,
  );
  const nextBlockedBy = blockedByParsed.data;

  for (const depId of nextBlockedBy) {
    if (depId === targetId) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "SELF_DEPENDENCY",
        message: `Ticket '${targetId}' cannot depend on itself.`,
        details: {
          ticketGraphId: loaded.config.ticketGraphId,
          ticketId: targetId,
          filePath: target.filePath,
          field: "blocked_by",
          cyclePath: [targetId, targetId],
        },
      });
    }
    const depFiles = scanned.filesById.get(depId);
    if (depFiles === undefined || depFiles.length === 0) {
      throw new StarTicketsError({
        category: "not_found",
        code: "MISSING_PREREQUISITE",
        message: `Prerequisite ticket '${depId}' does not exist in graph '${loaded.config.ticketGraphId}'.`,
        details: {
          ticketGraphId: loaded.config.ticketGraphId,
          ticketId: targetId,
          filePath: target.filePath,
          field: "blocked_by",
        },
      });
    }
    if (depFiles.length > 1) {
      throw new StarTicketsError({
        category: "state_conflict",
        code: "DUPLICATE_TICKET_ID",
        message: `Prerequisite ticket ID '${depId}' is ambiguous (found in ${depFiles.map((p) => `'${p}'`).join(", ")}).`,
        details: {
          ticketGraphId: loaded.config.ticketGraphId,
          ticketId: depId,
          filePath: depFiles[0],
          filePaths: depFiles,
          field: "blocked_by",
        },
      });
    }
  }

  // Only unique valid tickets participate in cycle checking so unrelated duplicate/broken files do not block repairs.
  const edgesById = new Map<string, readonly string[]>();
  for (const [id, records] of scanned.validById.entries()) {
    const fileCount = scanned.filesById.get(id)?.length ?? 0;
    if (fileCount === 1 && records.length === 1) {
      edgesById.set(id, records[0]!.blockedBy);
    }
  }
  edgesById.set(targetId, nextBlockedBy);

  const cyclePath = findCycleThroughTarget(targetId, edgesById);
  if (cyclePath !== undefined) {
    throw new StarTicketsError({
      category: "state_conflict",
      code: "DEPENDENCY_CYCLE",
      message: `Updating dependencies for ticket '${targetId}' would introduce a dependency cycle: ${cyclePath.join(" -> ")}.`,
      details: {
        ticketGraphId: loaded.config.ticketGraphId,
        ticketId: targetId,
        filePath: target.filePath,
        field: "blocked_by",
        cyclePath,
      },
    });
  }

  const unchanged = arraysEqual(target.blockedBy, nextBlockedBy);
  const rawContent = readTicketFileRaw(target.filePath, targetId);
  const finalContent = unchanged
    ? rawContent
    : replaceTicketBlockedByInMarkdown(
        rawContent,
        target.filePath,
        nextBlockedBy,
      );
  if (!unchanged) {
    try {
      writeTicketFile(target.filePath, finalContent, targetId);
    } catch (error) {
      const storageErr =
        error instanceof StarTicketsError
          ? error
          : new StarTicketsError({
              category: "storage_error",
              code: "TICKET_STORAGE_ERROR",
              message: `Failed to write ticket file '${target.filePath}'.`,
              details: { filePath: target.filePath, ticketId: targetId },
              cause: error,
            });
      const recorded = tryRecordObservation(historyContext, {
        ticketGraphId: loaded.config.ticketGraphId,
        ticketsDir: loaded.config.ticketsDir,
        completedStatuses: loaded.config.completedStatuses,
        upsertGraph: true,
        operation: "deps",
        copyRoot: loaded.configDir,
        configPath: loaded.configPath,
        completeness: "partial",
        resultStatus: "failed",
        details: {
          completedStatuses: loaded.config.completedStatuses,
        },
        items: [
          {
            seq: 0,
            ticketId: targetId,
            filePath: target.filePath,
            fileState: "failed",
            historyState: "recorded",
            statusBefore: target.status,
            statusAfter: target.status,
            blockedByBefore: target.blockedBy,
            blockedByAfter: nextBlockedBy,
            error: {
              code: storageErr.code,
              message: storageErr.message,
            },
          },
        ],
      });
      throw new StarTicketsError({
        category: storageErr.category,
        code: storageErr.code,
        message:
          recorded.historyGap !== undefined
            ? `${storageErr.message} History gap [${recorded.historyGap.code}]: ${recorded.historyGap.message}`
            : storageErr.message,
        details: {
          ...storageErr.details,
          ticketGraphId: loaded.config.ticketGraphId,
          configPath: loaded.configPath,
          ticketId: targetId,
          filePath: target.filePath,
          fileWritten: false,
          historyRecorded: recorded.historyRecorded,
          ...(recorded.historyGap !== undefined
            ? { historyGap: recorded.historyGap }
            : {}),
        },
        cause: storageErr.cause ?? storageErr,
      });
    }
  }

  const recorded = tryRecordObservation(historyContext, {
    ticketGraphId: loaded.config.ticketGraphId,
    ticketsDir: loaded.config.ticketsDir,
    completedStatuses: loaded.config.completedStatuses,
    upsertGraph: true,
    operation: "deps",
    copyRoot: loaded.configDir,
    configPath: loaded.configPath,
    completeness: "partial",
    resultStatus: "succeeded",
    details: {
      completedStatuses: loaded.config.completedStatuses,
    },
    items: [
      {
        seq: 0,
        ticketId: targetId,
        filePath: target.filePath,
        fileState: unchanged ? "unchanged" : "written",
        historyState: "recorded",
        statusBefore: target.status,
        statusAfter: target.status,
        blockedByBefore: target.blockedBy,
        blockedByAfter: nextBlockedBy,
        content: finalContent,
        metadata: {
          ...(target.title !== undefined ? { title: target.title } : {}),
          status: target.status,
          completed: target.completed,
          blockedBy: [...nextBlockedBy],
        },
      },
    ],
  });

  return {
    ticketGraphId: loaded.config.ticketGraphId,
    configPath: loaded.configPath,
    ticketId: targetId,
    filePath: target.filePath,
    beforeBlockedBy: [...target.blockedBy],
    afterBlockedBy: [...nextBlockedBy],
    fileWritten: !unchanged,
    fileState: unchanged ? "unchanged" : "written",
    historyRecorded: recorded.historyRecorded,
    ...(recorded.historyGap !== undefined
      ? { historyGap: recorded.historyGap }
      : {}),
  };
}
