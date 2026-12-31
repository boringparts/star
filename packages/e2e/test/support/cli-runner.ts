import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  agentSessionSchema,
  catalogModelSchema,
  closeReceiptSchema,
  doctorResponseSchema,
  gcResponseSchema,
  harnessHealthSchema,
  ledgerPageResponseSchema,
  milestoneEventSchema,
  sessionListResponseSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnSchema,
  turnsPageResponseSchema,
  turnStatusResponseSchema,
  waitResponseSchema,
  workspaceSchema,
  type AgentSession,
  type CatalogModel,
  type CloseReceipt,
  type DoctorResponse,
  type GcResponse,
  type HarnessHealth,
  type LedgerPageResponse,
  type MilestoneEvent,
  type SessionListResponse,
  type ToolCallDetailResponse,
  type ToolsPageResponse,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type Turn,
  type TurnsPageResponse,
  type TurnStatusResponse,
  type WaitResponse,
  type Workspace,
} from "@star/protocol";
import {
  type VerifiedIsolatedHarness,
  buildIsolatedVerificationPath,
} from "@star/tooling-config/verification-env";

import type { RunningHub } from "./hub-compose.ts";

export type CliExecResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly durationMs: number;
};

export type IsolatedNodeContext = {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly originHeadSha: string;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly socketPath: string;
  readonly hubHomeDir: string;
  readonly nodeId: string;
  readonly starEnv: Record<string, string>;
  readonly starHubEnv: Record<string, string>;
  readonly setPreserveOnCleanup: (preserve: boolean) => void;
  readonly isPreserved: () => boolean;
  readonly cleanup: () => Promise<void>;
};

export type ArchiveSyncSnapshot = {
  readonly archiveMode: "local_only" | "hub";
  readonly archiveHubUrl?: string;
  readonly state: "local_only" | "pending" | "confirmed";
  readonly pendingCount: number;
  readonly pendingBytes: number;
  readonly lastSyncAt?: string;
  readonly lastSyncError?: string;
};

export type StarDoctorData = DoctorResponse;

export type StarModelsData = {
  readonly nodeId: string;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string;
  readonly harnesses: readonly HarnessHealth[];
  readonly models: readonly CatalogModel[];
};

export type StarCreateData = {
  readonly sessionId: string;
  readonly lifecycle: string;
  readonly summaryStatus: string;
  readonly workspace: Workspace;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string;
};

export type StarSendData = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: string;
  readonly workspace: Workspace;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string;
};

export type StarSessionStatusData = {
  readonly kind: "session";
  readonly session: AgentSession;
  readonly latestTurn?: Turn;
  readonly toolCallsCount: number;
  readonly transcriptGapsCount: number;
  readonly archiveSync?: ArchiveSyncSnapshot;
};

export type StarInterruptData = {
  readonly turnId: string;
  readonly sessionId: string;
  readonly status: string;
};

export type StarCloseData = CloseReceipt;

export type StarCliFailureEnvelope = {
  readonly kind: "failure";
  readonly variant?: string;
  readonly data: Record<string, unknown>;
};

export type StarCliUsageFailureEnvelope = {
  readonly kind: "usageFailure";
  readonly command: string;
  readonly issues: readonly Record<string, unknown>[];
  readonly usage: string;
  readonly helpArgv: readonly string[];
};

export type ExpectedRetainedWorktree = {
  readonly worktreePath: string;
  readonly expectedFiles?: readonly {
    readonly relativePath: string;
    readonly requiredSubstrings?: readonly string[];
  }[];
};

export type PreCleanupCheckResult = {
  readonly daemonPid: number | undefined;
  readonly managedPidsBeforeGc: readonly number[];
  readonly gcOk: boolean;
  readonly evictedWorkerCount: number;
  readonly evictedWorkerPids: readonly number[];
  readonly retainedWorktreePaths: readonly string[];
  readonly removedWorktreePaths: readonly string[];
  readonly keptWorktreesVerifiedOnDisk: boolean;
  readonly evictedPidsDead: boolean;
  readonly managedProcessesAfterGc: number;
};

export type StarHubAttachmentDownloadData = {
  readonly attachmentId: string;
  readonly outPath: string;
  readonly byteLength: number;
  readonly sha256: string;
};

export type StarHubExportSummaryData = {
  readonly outDir: string;
  readonly archivePath: string;
  readonly exportKind: string;
  readonly recordsCount: number;
  readonly recordCountsByType: Readonly<Record<string, number>>;
  readonly gapsCount: number;
  readonly complete: boolean;
  readonly inlineAttachmentsDownloaded: number;
  readonly externalReferencesCount: number;
  readonly totalAttachmentBytes: number;
  readonly attachmentPaths: readonly string[];
};

const agentPollutionExactKeys = new Set([
  "STAR_MANAGED",
  "STAR_SESSION_ID",
  "STAR_TURN_ID",
  "AGY_SUBAGENT_DEPTH",
  "AGY_SUBAGENT_ID",
  "AGY_SUBAGENT_ROLE",
  "CLAUDECODE",
  "CODEX_CI",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_MANAGED_BY_BUN",
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "MCODE_SUBAGENT_DEPTH",
  "MCODE_SESSION_ID",
  "GEMINI_CLI",
]);

const agentPollutionPrefixes = ["ANTIGRAVITY_", "CLAUDE_CODE_", "STAR_"];

function isStrippedEnvKey(key: string): boolean {
  if (agentPollutionExactKeys.has(key)) {
    return true;
  }
  return agentPollutionPrefixes.some((prefix) => key.startsWith(prefix));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  assert.ok(isRecord(value), `Expected object for ${label}`);
  return value;
}

function expectString(value: unknown, label: string): string {
  assert.ok(
    typeof value === "string" && value.length > 0,
    `Expected non-empty string for ${label}, got ${String(value)}`,
  );
  return value;
}

function expectOptionalString(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  assert.ok(
    typeof value === "string",
    `Expected string for ${label}, got ${typeof value}`,
  );
  return value;
}

function expectNumber(value: unknown, label: string): number {
  assert.ok(
    typeof value === "number" && Number.isFinite(value),
    `Expected finite number for ${label}, got ${String(value)}`,
  );
  return value;
}

function expectBoolean(value: unknown, label: string): boolean {
  assert.ok(
    typeof value === "boolean",
    `Expected boolean for ${label}, got ${typeof value}`,
  );
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `Expected array for ${label}`);
  return value;
}

function parseArchiveSync(
  raw: unknown,
  label: string,
): ArchiveSyncSnapshot | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const obj = expectRecord(raw, `${label}.archiveSync`);
  const archiveModeRaw = expectString(
    obj.archiveMode,
    `${label}.archiveSync.archiveMode`,
  );
  assert.ok(archiveModeRaw === "local_only" || archiveModeRaw === "hub");
  const stateRaw = expectString(obj.state, `${label}.archiveSync.state`);
  assert.ok(
    stateRaw === "local_only" ||
      stateRaw === "pending" ||
      stateRaw === "confirmed",
  );
  const archiveHubUrl = expectOptionalString(
    obj.archiveHubUrl,
    `${label}.archiveSync.archiveHubUrl`,
  );
  const lastSyncAt = expectOptionalString(
    obj.lastSyncAt,
    `${label}.archiveSync.lastSyncAt`,
  );
  const lastSyncError = expectOptionalString(
    obj.lastSyncError,
    `${label}.archiveSync.lastSyncError`,
  );
  return {
    archiveMode: archiveModeRaw,
    ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    state: stateRaw,
    pendingCount: expectNumber(
      obj.pendingCount,
      `${label}.archiveSync.pendingCount`,
    ),
    pendingBytes: expectNumber(
      obj.pendingBytes,
      `${label}.archiveSync.pendingBytes`,
    ),
    ...(lastSyncAt !== undefined ? { lastSyncAt } : {}),
    ...(lastSyncError !== undefined ? { lastSyncError } : {}),
  };
}

function buildIsolatedLivePath(
  currentPath: string | undefined,
  scratchRoot: string,
  verified: readonly VerifiedIsolatedHarness[],
): string {
  const candidates = [
    ...(currentPath !== undefined && currentPath.length > 0
      ? currentPath.split(path.delimiter)
      : []),
    path.dirname(process.execPath),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const entry of candidates) {
    if (entry.length > 0 && !seen.has(entry)) {
      seen.add(entry);
      unique.push(entry);
    }
  }
  return buildIsolatedVerificationPath({
    env: { ...process.env, PATH: unique.join(path.delimiter) },
    verified,
    scratchRoot,
  });
}

/**
 * Replaces non-empty secret strings in logs or serialized reports with `[REDACTED]`.
 */
export function redactSecretsFromText(
  text: string,
  secrets: readonly string[] | undefined,
): string {
  let redacted = text;
  for (const secret of secrets ?? []) {
    if (secret.length > 0) {
      redacted = redacted.replaceAll(secret, "[REDACTED]");
    }
  }
  return redacted;
}

/**
 * Executes a CLI subprocess with explicit timeout handling and secret redaction
 * if an assertion inspects or formats command diagnostics.
 */
export async function runCliSubprocess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly stdin?: string | undefined;
    readonly timeoutMs?: number | undefined;
    readonly redactSecrets?: readonly string[] | undefined;
  },
): Promise<CliExecResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const startedAt = Date.now();

  return await new Promise<CliExecResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    if (options.stdin !== undefined && child.stdin !== null) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.stdin);
    }
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timedOut = false;
    let killEscalation: ReturnType<typeof setTimeout> | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killEscalation = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000);
      killEscalation.unref();
    }, timeoutMs);
    timer.unref();

    assert.ok(
      child.stdout !== null && child.stderr !== null,
      "Expected piped stdout and stderr for CLI subprocess",
    );
    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      if (killEscalation !== undefined) {
        clearTimeout(killEscalation);
      }
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (killEscalation !== undefined) {
        clearTimeout(killEscalation);
      }
      const stdout = redactSecretsFromText(
        Buffer.concat(stdoutChunks).toString("utf8"),
        options.redactSecrets,
      );
      const stderr = redactSecretsFromText(
        Buffer.concat(stderrChunks).toString("utf8"),
        options.redactSecrets,
      );
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - startedAt,
      });
    });
  });
}

function parseCliEnvelopeRecord(
  raw: string,
  label: string,
  streamName: "stdout" | "stderr",
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `Failed to parse JSON output for ${label}: ${error instanceof Error ? error.message : String(error)}\n${streamName}=${raw}`,
      { cause: error },
    );
  }
  const record = expectRecord(parsed, label);
  assert.equal(
    record.schemaVersion,
    "3",
    `Expected schemaVersion 3 for ${label}, got ${String(record.schemaVersion)}`,
  );
  return record;
}

/**
 * Unwraps and validates the schemaVersion 3 CLI JSON output envelope (`kind: "data"`).
 */
export function parseCliDataEnvelope<T>(
  stdout: string,
  label: string,
  parser: (data: unknown) => T,
): T {
  const record = parseCliEnvelopeRecord(stdout, label, "stdout");
  assert.equal(
    record.kind,
    "data",
    `Expected kind=data for ${label}, got ${String(record.kind)}: ${stdout}`,
  );
  return parser(record.data);
}

/**
 * Unwraps and validates a schemaVersion 3 CLI structured failure JSON envelope
 * from `stderr`.
 */
export function parseCliFailureEnvelope(
  stderr: string,
  label: string,
): StarCliFailureEnvelope {
  const record = parseCliEnvelopeRecord(stderr, label, "stderr");
  assert.equal(
    record.outputMode,
    "structured",
    `Expected outputMode=structured for ${label}, got ${String(record.outputMode)}`,
  );
  const kind = expectString(record.kind, `${label}.kind`);
  assert.equal(
    kind,
    "failure",
    `Expected kind=failure for ${label}, got ${kind}`,
  );
  const variant =
    typeof record.variant === "string" ? record.variant : undefined;
  return {
    kind: "failure",
    ...(variant !== undefined ? { variant } : {}),
    data: expectRecord(record.data, `${label}.data`),
  };
}

/**
 * Unwraps and validates a schemaVersion 3 CLI `usageFailure` JSON envelope from
 * `stderr`.
 */
export function parseCliUsageFailureEnvelope(
  stderr: string,
  label: string,
): StarCliUsageFailureEnvelope {
  const record = parseCliEnvelopeRecord(stderr, label, "stderr");
  assert.equal(
    record.kind,
    "usageFailure",
    `Expected kind=usageFailure for ${label}, got ${String(record.kind)}`,
  );
  const command = expectString(record.command, `${label}.command`);
  const usage = expectString(record.usage, `${label}.usage`);
  assert.ok(
    Array.isArray(record.issues) && record.issues.length > 0,
    `${label}.issues must be a non-empty array`,
  );
  const issues = record.issues.map((issue, index) =>
    expectRecord(issue, `${label}.issues[${String(index)}]`),
  );
  assert.ok(
    Array.isArray(record.helpArgv),
    `${label}.helpArgv must be an array`,
  );
  const helpArgv = record.helpArgv.map((arg, index) =>
    expectString(arg, `${label}.helpArgv[${String(index)}]`),
  );
  return {
    kind: "usageFailure",
    command,
    issues,
    usage,
    helpArgv,
  };
}

export function parseDoctorOutput(stdout: string): StarDoctorData {
  return parseCliDataEnvelope(stdout, "star doctor", (raw) =>
    doctorResponseSchema.parse(raw),
  );
}

export function parseGcOutput(stdout: string, label = "star gc"): GcResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    gcResponseSchema.parse(raw),
  );
}

export function parseModelsOutput(stdout: string): StarModelsData {
  return parseCliDataEnvelope(stdout, "star models", (raw) => {
    const obj = expectRecord(raw, "star models.data");
    const archiveHubUrl = expectOptionalString(
      obj.archiveHubUrl,
      "models.archiveHubUrl",
    );
    return {
      nodeId: expectString(obj.nodeId, "models.nodeId"),
      archiveMode: expectString(obj.archiveMode, "models.archiveMode"),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
      harnesses: expectArray(obj.harnesses, "models.harnesses").map((item) =>
        harnessHealthSchema.parse(item),
      ),
      models: expectArray(obj.models, "models.models").map((item) =>
        catalogModelSchema.parse(item),
      ),
    };
  });
}

export function parseCreateOutput(stdout: string): StarCreateData {
  return parseCliDataEnvelope(stdout, "star create", (raw) => {
    const obj = expectRecord(raw, "star create.data");
    const archiveHubUrl = expectOptionalString(
      obj.archiveHubUrl,
      "create.archiveHubUrl",
    );
    return {
      sessionId: expectString(obj.sessionId, "create.sessionId"),
      lifecycle: expectString(obj.lifecycle, "create.lifecycle"),
      summaryStatus: expectString(obj.summaryStatus, "create.summaryStatus"),
      workspace: workspaceSchema.parse(obj.workspace),
      archiveMode: expectString(obj.archiveMode, "create.archiveMode"),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    };
  });
}

export function parseSendOutput(stdout: string, label: string): StarSendData {
  return parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = expectRecord(raw, `${label}.data`);
    const archiveHubUrl = expectOptionalString(
      obj.archiveHubUrl,
      `${label}.archiveHubUrl`,
    );
    return {
      sessionId: expectString(obj.sessionId, `${label}.sessionId`),
      turnId: expectString(obj.turnId, `${label}.turnId`),
      status: expectString(obj.status, `${label}.status`),
      workspace: workspaceSchema.parse(obj.workspace),
      archiveMode: expectString(obj.archiveMode, `${label}.archiveMode`),
      ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    };
  });
}

export function parseWaitOutput(stdout: string, label: string): WaitResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    waitResponseSchema.parse(raw),
  );
}

export function parseSessionStatusOutput(
  stdout: string,
  label: string,
): StarSessionStatusData {
  return parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = expectRecord(raw, `${label}.data`);
    assert.equal(obj.kind, "session", `Expected session status for ${label}`);
    const archiveSync = parseArchiveSync(obj.archiveSync, label);
    return {
      kind: "session",
      session: agentSessionSchema.parse(obj.session),
      ...(obj.latestTurn !== undefined
        ? { latestTurn: turnSchema.parse(obj.latestTurn) }
        : {}),
      toolCallsCount: expectNumber(
        obj.toolCallsCount,
        `${label}.toolCallsCount`,
      ),
      transcriptGapsCount: expectNumber(
        obj.transcriptGapsCount,
        `${label}.transcriptGapsCount`,
      ),
      ...(archiveSync !== undefined ? { archiveSync } : {}),
    };
  });
}

export function parseTurnStatusOutput(
  stdout: string,
  label: string,
): TurnStatusResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    turnStatusResponseSchema.parse(raw),
  );
}

export function parseListOutput(
  stdout: string,
  label = "star list",
): SessionListResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    sessionListResponseSchema.parse(raw),
  );
}

export function parseTurnsPageOutput(
  stdout: string,
  label: string,
): TurnsPageResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    turnsPageResponseSchema.parse(raw),
  );
}

export function parseToolsPageOutput(
  stdout: string,
  label: string,
): ToolsPageResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    toolsPageResponseSchema.parse(raw),
  );
}

export function parseToolDetailOutput(
  stdout: string,
  label: string,
): ToolCallDetailResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    toolCallDetailResponseSchema.parse(raw),
  );
}

export function parseTranscriptPageOutput(
  stdout: string,
  label: string,
): TranscriptPageResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    transcriptPageResponseSchema.parse(raw),
  );
}

export function parseLedgerPageOutput(
  stdout: string,
  label: string,
): LedgerPageResponse {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    ledgerPageResponseSchema.parse(raw),
  );
}

export function parseEntryOutput(
  stdout: string,
  label: string,
): TranscriptRecord {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    transcriptRecordSchema.parse(raw),
  );
}

export function parseInterruptOutput(
  stdout: string,
  label: string,
): StarInterruptData {
  return parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = expectRecord(raw, `${label}.data`);
    return {
      turnId: expectString(obj.turnId, `${label}.turnId`),
      sessionId: expectString(obj.sessionId, `${label}.sessionId`),
      status: expectString(obj.status, `${label}.status`),
    };
  });
}

export function parseCloseOutput(stdout: string, label: string): StarCloseData {
  return parseCliDataEnvelope(stdout, label, (raw) =>
    closeReceiptSchema.parse(raw),
  );
}

export function parseAttachmentDownloadOutput(
  stdout: string,
  label: string,
): StarHubAttachmentDownloadData {
  return parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = expectRecord(raw, `${label}.data`);
    return {
      attachmentId: expectString(obj.attachmentId, `${label}.attachmentId`),
      outPath: expectString(obj.outPath, `${label}.outPath`),
      byteLength: expectNumber(obj.byteLength, `${label}.byteLength`),
      sha256: expectString(obj.sha256, `${label}.sha256`),
    };
  });
}

export function parseExportSummaryOutput(
  stdout: string,
  label: string,
): StarHubExportSummaryData {
  return parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = expectRecord(raw, `${label}.data`);
    const rawPaths = expectArray(
      obj.attachmentPaths,
      `${label}.attachmentPaths`,
    );
    const countsObj = expectRecord(
      obj.recordCountsByType,
      `${label}.recordCountsByType`,
    );
    const recordCountsByType: Record<string, number> = {};
    for (const [k, v] of Object.entries(countsObj)) {
      recordCountsByType[k] = expectNumber(
        v,
        `${label}.recordCountsByType.${k}`,
      );
    }
    return {
      outDir: expectString(obj.outDir, `${label}.outDir`),
      archivePath: expectString(obj.archivePath, `${label}.archivePath`),
      exportKind: expectString(obj.exportKind, `${label}.exportKind`),
      recordsCount: expectNumber(obj.recordsCount, `${label}.recordsCount`),
      recordCountsByType,
      gapsCount: expectNumber(obj.gapsCount, `${label}.gapsCount`),
      complete: Boolean(obj.complete),
      inlineAttachmentsDownloaded: expectNumber(
        obj.inlineAttachmentsDownloaded,
        `${label}.inlineAttachmentsDownloaded`,
      ),
      externalReferencesCount: expectNumber(
        obj.externalReferencesCount,
        `${label}.externalReferencesCount`,
      ),
      totalAttachmentBytes: expectNumber(
        obj.totalAttachmentBytes,
        `${label}.totalAttachmentBytes`,
      ),
      attachmentPaths: rawPaths.map((item, idx) =>
        expectString(item, `${label}.attachmentPaths[${String(idx)}]`),
      ),
    };
  });
}

/**
 * Splits `star logs` output into non-empty trimmed lines.
 */
export function parseMilestoneLogLines(stdout: string): readonly string[] {
  return stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Parses a structured JSONL `logs` stream emitted by either `star logs` or
 * `star-hub logs`, asserting v3 `stream` header, `milestone` records, and
 * `streamSuccess` terminal count.
 */
export function parseMilestoneLogStream(
  stdout: string,
  label: string,
): {
  readonly headerCount: number;
  readonly events: readonly MilestoneEvent[];
  readonly streamSuccessCount: number;
  readonly lastKind: string | undefined;
} {
  const events: MilestoneEvent[] = [];
  const lines = parseMilestoneLogLines(stdout);
  let headerCount = 0;
  let streamSuccessCount = 0;
  let lastKind: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const raw: unknown = JSON.parse(line);
    const obj = expectRecord(raw, `${label}[${String(index)}]`);
    const kind = expectString(obj.kind, `${label}[${String(index)}].kind`);
    lastKind = kind;
    if (kind === "stream") {
      assert.equal(
        obj.schemaVersion,
        "3",
        `${label}[${String(index)}].schemaVersion`,
      );
      headerCount += 1;
      continue;
    }
    if (kind === "record") {
      assert.equal(
        obj.variant,
        "milestone",
        `${label}[${String(index)}].variant`,
      );
      events.push(milestoneEventSchema.parse(obj.data));
      continue;
    }
    if (kind === "streamSuccess") {
      streamSuccessCount += 1;
      continue;
    }
    assert.fail(`${label}[${String(index)}] unexpected stream kind '${kind}'`);
  }
  return { headerCount, events, streamSuccessCount, lastKind };
}

/**
 * Parses `star logs` NDJSON milestone records (`data` or raw objects).
 */
export function parseMilestoneLogEvents(
  stdout: string,
  label: string,
): readonly MilestoneEvent[] {
  const events: MilestoneEvent[] = [];
  const lines = parseMilestoneLogLines(stdout);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const raw: unknown = JSON.parse(line);
    const obj = expectRecord(raw, `${label}[${String(index)}]`);
    if (obj.kind === "record") {
      events.push(milestoneEventSchema.parse(obj.data));
      continue;
    }
    if (typeof obj.milestoneId === "string") {
      events.push(milestoneEventSchema.parse(obj));
    }
  }
  return events;
}

async function seedIsolatedGitRepo(repoDir: string): Promise<string> {
  await mkdir(repoDir, { recursive: true });
  const runGit = async (args: readonly string[]): Promise<CliExecResult> => {
    const result = await runCliSubprocess("git", args, {
      cwd: repoDir,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: repoDir,
        GIT_CONFIG_NOSYSTEM: "1",
      },
      timeoutMs: 20_000,
    });
    assert.equal(
      result.exitCode,
      0,
      `git ${args.join(" ")} failed in ${repoDir}: ${result.stderr || result.stdout}`,
    );
    return result;
  };

  await runGit(["init", "--initial-branch=main"]);
  await runGit(["config", "user.name", "Star E2E Acceptance"]);
  await runGit(["config", "user.email", "e2e-acceptance@example.invalid"]);
  await writeFile(
    path.join(repoDir, "README.md"),
    "# Isolated Acceptance Repo\n",
    "utf8",
  );
  await runGit(["add", "README.md"]);
  await runGit(["commit", "-m", "chore: seed isolated acceptance repo"]);
  const revParse = await runGit(["rev-parse", "HEAD"]);
  return revParse.stdout.trim();
}

/**
 * Creates an isolated temporary Git repository, daemon state paths, short UNIX
 * IPC socket path (< 96 bytes), and mode-specific environment variables.
 */
export async function createIsolatedNodeContext(
  options: {
    readonly hub: RunningHub;
    readonly syncIntervalMs?: number;
    readonly initialHubMode?: "env" | "unconfigured";
  } & (
    | { readonly mode: "fake"; readonly fakeBinDir: string }
    | {
        readonly mode: "live";
        readonly verified: readonly VerifiedIsolatedHarness[];
      }
  ),
): Promise<IsolatedNodeContext> {
  // Keep root prefix short so Unix domain socket paths always remain under 96 UTF-8 bytes.
  const rootDir = await mkdtemp(path.join(tmpdir(), "stn-"));
  const repoDir = path.join(rootDir, "repo");
  const stateDir = path.join(rootDir, "state");
  const worktreesDir = path.join(rootDir, "wt");
  const socketPath = path.join(rootDir, "d.sock");
  const hubHomeDir = path.join(rootDir, "hub-home");
  const nodeId = `node-e2e-${options.mode}-${randomBytes(3).toString("hex")}`;
  let preserveOnCleanup = false;

  try {
    await Promise.all([
      mkdir(stateDir, { recursive: true }),
      mkdir(worktreesDir, { recursive: true }),
      mkdir(hubHomeDir, { recursive: true }),
    ]);
    const originHeadSha = await seedIsolatedGitRepo(repoDir);

    const starEnv: Record<string, string> = {};
    if (options.mode === "live") {
      for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !isStrippedEnvKey(key)) {
          starEnv[key] = value;
        }
      }
      starEnv.PATH = buildIsolatedLivePath(
        process.env.PATH,
        rootDir,
        options.verified,
      );
      // agy can query account quota even when its executable is absent.
      if (!options.verified.some((item) => item.harness === "agy")) {
        starEnv.STAR_DISABLE_AGY_QUOTA = "1";
      } else {
        for (const key of ["STAR_AGY_APP_DATA_DIR", "STAR_AGY_GEMINI_DIR"]) {
          const value = process.env[key];
          if (value !== undefined) starEnv[key] = value;
        }
      }
    } else {
      assert.ok(
        options.fakeBinDir.length > 0,
        "fakeBinDir is required when mode === 'fake'",
      );
      const fakeHomeDir = path.join(rootDir, "fake-home");
      await Promise.all([
        mkdir(path.join(fakeHomeDir, ".config"), { recursive: true }),
        mkdir(path.join(fakeHomeDir, ".local", "share"), { recursive: true }),
        mkdir(path.join(fakeHomeDir, ".codex"), { recursive: true }),
      ]);
      starEnv.PATH = [
        options.fakeBinDir,
        path.dirname(process.execPath),
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
      ].join(path.delimiter);
      starEnv.HOME = fakeHomeDir;
      starEnv.XDG_CONFIG_HOME = path.join(fakeHomeDir, ".config");
      starEnv.XDG_DATA_HOME = path.join(fakeHomeDir, ".local", "share");
      starEnv.CODEX_HOME = path.join(fakeHomeDir, ".codex");
      starEnv.MINIMAX_DATA_DIR = path.join(fakeHomeDir, "minimax-data");
    }

    starEnv.STAR_STATE_DIR = stateDir;
    starEnv.STAR_SOCKET_PATH = socketPath;
    starEnv.STAR_WORKTREES_DIR = worktreesDir;
    starEnv.STAR_HUB_SYNC_INTERVAL_MS = String(options.syncIntervalMs ?? 200);
    if (options.initialHubMode !== "unconfigured") {
      starEnv.STAR_NODE_NAME = nodeId;
      starEnv.STAR_HUB_INGEST_URL = options.hub.baseUrl;
      starEnv.STAR_HUB_INGEST_TOKEN = options.hub.ingestToken;
    }

    // star-hub gets an empty home without ambient tokens; tests pass explicit --hub-url and --token.
    const starHubEnv: Record<string, string> = {
      PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/local/bin${path.delimiter}/usr/bin${path.delimiter}/bin`,
      HOME: hubHomeDir,
      XDG_CONFIG_HOME: path.join(hubHomeDir, ".config"),
      XDG_DATA_HOME: path.join(hubHomeDir, ".local", "share"),
    };

    return {
      rootDir,
      repoDir,
      originHeadSha,
      stateDir,
      worktreesDir,
      socketPath,
      hubHomeDir,
      nodeId,
      starEnv,
      starHubEnv,
      setPreserveOnCleanup: (preserve: boolean) => {
        preserveOnCleanup = preserve;
      },
      isPreserved: () => preserveOnCleanup,
      cleanup: async () => {
        if (preserveOnCleanup) {
          return;
        }
        await rm(rootDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(rootDir, { recursive: true, force: true });
    throw error;
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForPidExit(
  pid: number,
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return !isPidAlive(pid);
}

/**
 * Queries read-only daemon diagnostics via `star doctor` and asserts exit 0.
 */
export async function readDoctorSnapshot(options: {
  readonly starBinPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly refresh?: boolean;
  readonly timeoutMs?: number;
  readonly redactSecrets?: readonly string[];
}): Promise<StarDoctorData> {
  const args =
    options.refresh === true ? ["doctor"] : ["doctor", "--no-refresh"];
  const result = await runCliSubprocess(options.starBinPath, args, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? 60_000,
    redactSecrets: options.redactSecrets,
  });
  assert.equal(
    result.timedOut,
    false,
    `${args.join(" ")} timed out: ${result.stderr || result.stdout}`,
  );
  assert.equal(
    result.exitCode,
    0,
    `${args.join(" ")} failed (exit=${String(result.exitCode)}): ${result.stderr || result.stdout}`,
  );
  return parseDoctorOutput(result.stdout);
}

/**
 * Verifies managed workers and `--keep-worktree` preservation via explicit
 * `star doctor --no-refresh` -> `star gc --idle-ms 0` ->
 * `star doctor --no-refresh` before sending SIGTERM to the daemon PID.
 */
export async function stopStarDaemonCleanly(options: {
  readonly starBinPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly knownPid?: number;
  readonly expectedRetainedWorktrees?: readonly ExpectedRetainedWorktree[];
  readonly redactSecrets?: readonly string[];
}): Promise<PreCleanupCheckResult> {
  const doctorBefore = await readDoctorSnapshot({
    starBinPath: options.starBinPath,
    cwd: options.cwd,
    env: options.env,
    refresh: false,
    timeoutMs: 60_000,
    ...(options.redactSecrets !== undefined
      ? { redactSecrets: options.redactSecrets }
      : {}),
  });
  assert.ok(
    doctorBefore.diagnostics !== undefined,
    "Expected running daemon diagnostics in star doctor before stop",
  );
  const pid = options.knownPid ?? doctorBefore.diagnostics.pid;
  if (options.knownPid !== undefined) {
    assert.equal(
      doctorBefore.diagnostics.pid,
      options.knownPid,
      `Expected daemon PID ${String(options.knownPid)}, got ${String(doctorBefore.diagnostics.pid)}`,
    );
  }
  const managedPidsBeforeGc =
    doctorBefore.diagnostics.workerPool.managedProcesses.map(
      (proc) => proc.pid,
    );

  const gcRes = await runCliSubprocess(
    options.starBinPath,
    ["gc", "--idle-ms", "0"],
    {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 30_000,
      redactSecrets: options.redactSecrets,
    },
  );
  assert.equal(
    gcRes.timedOut,
    false,
    `star gc --idle-ms 0 timed out: ${gcRes.stderr || gcRes.stdout}`,
  );
  assert.equal(
    gcRes.exitCode,
    0,
    `star gc --idle-ms 0 failed (exit=${String(gcRes.exitCode)}): ${gcRes.stderr || gcRes.stdout}`,
  );
  const gcData = parseGcOutput(gcRes.stdout, "star gc --idle-ms 0");

  for (const expected of options.expectedRetainedWorktrees ?? []) {
    assert.ok(
      gcData.retainedWorktreePaths.includes(expected.worktreePath),
      `Expected --keep-worktree path '${expected.worktreePath}' in retainedWorktreePaths, got ${JSON.stringify(gcData.retainedWorktreePaths)}`,
    );
    assert.equal(
      gcData.removedWorktreePaths.includes(expected.worktreePath),
      false,
      `Kept worktree path '${expected.worktreePath}' must not appear in removedWorktreePaths`,
    );
    const dirStat = await stat(expected.worktreePath);
    assert.equal(
      dirStat.isDirectory(),
      true,
      `Expected kept worktree directory to remain intact on disk: ${expected.worktreePath}`,
    );
    for (const expectedFile of expected.expectedFiles ?? []) {
      const fullPath = path.join(
        expected.worktreePath,
        expectedFile.relativePath,
      );
      const content = await readFile(fullPath, "utf8");
      for (const required of expectedFile.requiredSubstrings ?? []) {
        assert.ok(
          content.includes(required),
          `Expected preserved file '${fullPath}' to retain '${required}'`,
        );
      }
    }
  }

  const doctorAfter = await readDoctorSnapshot({
    starBinPath: options.starBinPath,
    cwd: options.cwd,
    env: options.env,
    refresh: false,
    timeoutMs: 60_000,
    ...(options.redactSecrets !== undefined
      ? { redactSecrets: options.redactSecrets }
      : {}),
  });
  assert.ok(
    doctorAfter.diagnostics !== undefined,
    "Expected running daemon diagnostics in star doctor after gc",
  );
  assert.deepStrictEqual(
    doctorAfter.diagnostics.workerPool.managedProcesses,
    [],
    `Expected workerPool.managedProcesses to be empty after star gc --idle-ms 0, got ${JSON.stringify(doctorAfter.diagnostics.workerPool.managedProcesses)}`,
  );

  const pidsToConfirmDead = [
    ...new Set([...managedPidsBeforeGc, ...gcData.evictedWorkerPids]),
  ];
  for (const workerPid of pidsToConfirmDead) {
    assert.equal(
      isPidAlive(workerPid),
      false,
      `Managed/evicted worker PID ${String(workerPid)} must no longer be alive after star gc --idle-ms 0`,
    );
  }

  if (isPidAlive(pid)) {
    const stopRes = await runCliSubprocess(
      options.starBinPath,
      ["daemon", "stop"],
      {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: 30_000,
        redactSecrets: options.redactSecrets,
      },
    );
    assert.equal(
      stopRes.timedOut,
      false,
      `star daemon stop timed out: ${stopRes.stderr || stopRes.stdout}`,
    );
    assert.equal(
      stopRes.exitCode,
      0,
      `star daemon stop failed (exit=${String(stopRes.exitCode)}): ${stopRes.stderr || stopRes.stdout}`,
    );
    const stopData = parseCliDataEnvelope(
      stopRes.stdout,
      "star daemon stop",
      (raw) => {
        const obj = expectRecord(raw, "star daemon stop.data");
        return {
          stopped: expectBoolean(obj.stopped, "daemonStop.stopped"),
          alreadyStopped: expectBoolean(
            obj.alreadyStopped,
            "daemonStop.alreadyStopped",
          ),
        };
      },
    );
    assert.equal(
      stopData.stopped,
      true,
      `Expected star daemon stop to confirm stopped=true, got ${JSON.stringify(stopData)}`,
    );
    const exited = await waitForPidExit(pid, 10_000);
    assert.equal(
      exited,
      true,
      `Star daemon PID ${String(pid)} did not exit cleanly after star daemon stop`,
    );
  }

  return {
    daemonPid: pid,
    managedPidsBeforeGc,
    gcOk: true,
    evictedWorkerCount: gcData.evictedWorkerCount,
    evictedWorkerPids: gcData.evictedWorkerPids,
    retainedWorktreePaths: gcData.retainedWorktreePaths,
    removedWorktreePaths: gcData.removedWorktreePaths,
    keptWorktreesVerifiedOnDisk: true,
    evictedPidsDead: true,
    managedProcessesAfterGc:
      doctorAfter.diagnostics.workerPool.managedProcesses.length,
  };
}

/**
 * Verifies the original temporary Git repository stays at its seed commit with
 * zero untracked or modified working-tree entries after `--worktree` execution.
 */
export async function assertGitRepoUnmodified(
  repoDir: string,
  expectedHeadSha: string,
): Promise<void> {
  const [headRes, statusRes] = await Promise.all([
    runCliSubprocess("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: repoDir,
      },
      timeoutMs: 10_000,
    }),
    runCliSubprocess("git", ["status", "--porcelain"], {
      cwd: repoDir,
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: repoDir,
      },
      timeoutMs: 10_000,
    }),
  ]);
  assert.equal(headRes.exitCode, 0, headRes.stderr);
  assert.equal(statusRes.exitCode, 0, statusRes.stderr);
  assert.equal(
    headRes.stdout.trim(),
    expectedHeadSha,
    "Original temporary Git repository HEAD must not change after worktree session",
  );
  assert.equal(
    statusRes.stdout.trim(),
    "",
    `Original temporary Git repository must stay clean, found:\n${statusRes.stdout}`,
  );
}

/**
 * Waits until `star status <sessionId>` reports `archiveSync.state === "confirmed"`
 * and `pendingCount === 0` for every requested session ID.
 */
export async function waitForSessionsArchiveConfirmed(options: {
  readonly starBinPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly sessionIds: readonly string[];
  readonly timeoutMs?: number;
  readonly redactSecrets?: readonly string[];
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const deadline = Date.now() + timeoutMs;
  let lastSummary = "no status probe completed";

  while (Date.now() < deadline) {
    let allConfirmed = true;
    const states: string[] = [];

    for (const sessionId of options.sessionIds) {
      const result = await runCliSubprocess(
        options.starBinPath,
        ["status", sessionId],
        {
          cwd: options.cwd,
          env: options.env,
          timeoutMs: 20_000,
          redactSecrets: options.redactSecrets,
        },
      );
      if (result.exitCode !== 0) {
        allConfirmed = false;
        states.push(`${sessionId}=exit(${String(result.exitCode)})`);
        continue;
      }
      const data = parseSessionStatusOutput(
        result.stdout,
        `status ${sessionId}`,
      );
      const sync = data.archiveSync;
      const syncState = sync?.state ?? "missing";
      const pending = sync?.pendingCount ?? -1;
      states.push(
        `${sessionId}=${syncState}(pending=${String(pending)}${sync?.lastSyncError !== undefined ? `,err=${sync.lastSyncError}` : ""})`,
      );
      if (sync?.state !== "confirmed" || sync.pendingCount !== 0) {
        allConfirmed = false;
      }
    }

    lastSummary = states.join("; ");
    if (allConfirmed) {
      return;
    }

    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
  }

  throw new Error(
    `Timed out waiting for Hub archive confirmation (${String(timeoutMs)}ms): ${lastSummary}`,
  );
}
