import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  hubDiagnosticsSchema,
  hubDispatchedPageResponseSchema,
  hubExecutionEventsPageResponseSchema,
  hubGraphTicketsPageResponseSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  hubTurnDetailResponseSchema,
  ledgerPageResponseSchema,
  sessionListResponseSchema,
  sessionStateFactSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnsPageResponseSchema,
  worktreeReclamationFactSchema,
  type ArchiveExportRecordType,
  type ArchiveFact,
} from "@star/protocol";

import { installCliPackages, type InstalledClis } from "./cli-install.ts";
import {
  assertGitRepoUnmodified,
  createIsolatedNodeContext,
  isPidAlive,
  parseAttachmentDownloadOutput,
  parseCliDataEnvelope,
  parseCliFailureEnvelope,
  parseCliUsageFailureEnvelope,
  parseCloseOutput,
  parseCreateOutput,
  parseDoctorOutput,
  parseEntryOutput,
  parseExportSummaryOutput,
  parseLedgerPageOutput,
  parseListOutput,
  parseMilestoneLogStream,
  parseModelsOutput,
  parseSendOutput,
  parseSessionStatusOutput,
  parseToolDetailOutput,
  parseTranscriptPageOutput,
  parseTurnStatusOutput,
  parseWaitOutput,
  runCliSubprocess,
  stopStarDaemonCleanly,
  waitForPidExit,
  waitForSessionsArchiveConfirmed,
  type CliExecResult,
  type IsolatedNodeContext,
} from "./cli-runner.ts";
import {
  FAKE_ACP_ATTACHMENT_BYTES,
  FAKE_ACP_ATTACHMENT_NAME,
  FAKE_ACP_HARNESS_VERSION,
  FAKE_ACP_MODEL,
  FAKE_ACP_PROVIDER,
  installFakeAcpBinaries,
} from "./fake-acp-harness.ts";
import {
  type HubImages,
  startIsolatedHubCompose,
  type RunningHub,
} from "./hub-compose.ts";
import {
  moveAndVerifyOfflineArchiveExport,
  moveAndVerifyOfflineExport,
} from "./verify-export.ts";

type InstalledStarClient = {
  getDaemonStatus(): Promise<{
    readonly running: boolean;
    readonly pid?: number;
    readonly nodeId?: string;
    readonly config: {
      readonly archiveMode: string;
      readonly archiveHubUrl?: string;
    };
  }>;
  startDaemon(): Promise<{
    readonly running: boolean;
    readonly pid?: number;
    readonly nodeId?: string;
    readonly config: {
      readonly archiveMode: string;
      readonly archiveHubUrl?: string;
    };
  }>;
  restartDaemon(): Promise<{
    readonly running: boolean;
    readonly pid?: number;
  }>;
  doctor(input?: { readonly refresh?: boolean }): Promise<{
    readonly ok: boolean;
    readonly daemonRunning?: boolean;
    readonly snapshotAvailable?: boolean;
    readonly diagnostics?: { readonly pid: number };
  }>;
  createSession(input: {
    readonly harness: string;
    readonly model: string;
    readonly workspace: "worktree" | "inherit";
    readonly cwd?: string;
    readonly allowNestedDispatch?: boolean;
  }): Promise<{
    readonly session: {
      readonly sessionId: string;
      readonly archiveMode?: string;
      readonly archiveHubUrl?: string;
      readonly allowNestedDispatch?: boolean;
    };
    readonly archiveNotice?: {
      readonly code: string;
      readonly message: string;
      readonly queued: boolean;
      readonly callerHubUrl?: string;
      readonly nodeHubUrl?: string;
    };
  }>;
  invokeAndWait(input: {
    readonly harness: string;
    readonly model: string;
    readonly workspace: "worktree" | "inherit";
    readonly cwd?: string;
    readonly prompt: string;
  }): Promise<{
    readonly session: {
      readonly sessionId: string;
      readonly summaryStatus: string;
      readonly archiveMode?: string;
      readonly archiveHubUrl?: string;
    };
    readonly turn: { readonly turnId: string; readonly status: string };
    readonly wait: { readonly satisfied: boolean };
    readonly archiveNotice?: {
      readonly code: string;
      readonly message: string;
      readonly queued: boolean;
      readonly callerHubUrl?: string;
      readonly nodeHubUrl?: string;
    };
  }>;
  waitForTurns(input: {
    readonly ids: readonly string[];
    readonly mode?: "all" | "any";
  }): Promise<{
    readonly satisfied: boolean;
    readonly turns: readonly {
      readonly turnId: string;
      readonly status: string;
      readonly hasTranscriptGap?: boolean;
      readonly observedTarget?: { readonly nativeSessionId?: string };
    }[];
  }>;
  getSessionStatus(input: { readonly sessionId: string }): Promise<{
    readonly kind: "session";
    readonly session: {
      readonly sessionId: string;
      readonly workspace: { readonly worktreePath?: string };
      readonly observedTarget?: { readonly nativeSessionId?: string };
    };
    readonly latestTurn?: {
      readonly turnId: string;
      readonly observedTarget?: { readonly nativeSessionId?: string };
    };
    readonly toolCallsCount: number;
    readonly transcriptGapsCount: number;
    readonly archiveSync?: {
      readonly state: string;
      readonly archiveMode: string;
      readonly archiveHubUrl?: string;
    };
  }>;
  listTranscript(input: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<{
    readonly items: readonly {
      readonly entryId: string;
      readonly kind: string;
      readonly turnId?: string;
      readonly attachment?: { readonly attachmentId: string };
    }[];
    readonly nextCursor?: string;
  }>;
  getTranscriptEntry(input: {
    readonly entryId: string;
    readonly sessionId?: string;
  }): Promise<{
    readonly entryId: string;
    readonly kind: string;
    readonly contentText?: string;
  }>;
  getAttachment(input: { readonly attachmentId: string }): Promise<{
    readonly bytes: Uint8Array;
    readonly sha256: string;
  }>;
  listLedger(input: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly limit?: number;
    readonly cursor?: string;
  }): Promise<{
    readonly sessionId: string;
    readonly turnId?: string;
    readonly items: readonly {
      readonly ledgerId: string;
      readonly turnId: string;
      readonly totalTokens?: number;
    }[];
    readonly nextCursor?: string;
  }>;
  listSessions(input?: {
    readonly allRepos?: boolean;
    readonly includeClosed?: boolean;
  }): Promise<{
    readonly items: readonly { readonly sessionId: string }[];
  }>;
  closeSession(input: {
    readonly sessionId: string;
    readonly keepWorktree?: boolean;
  }): Promise<{
    readonly session: { readonly lifecycle: string };
    readonly worktreeRetained: boolean;
  }>;
};

type InstalledStarSdkFactory = (options: {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stateDir?: string;
  readonly socketPath?: string;
}) => InstalledStarClient;

type InstalledTicketsClient = {
  initGraph(input: {
    readonly configPath?: string;
    readonly ticketsDir: string;
    readonly completedStatuses: readonly string[];
  }): Promise<{
    readonly ticketGraphId: string;
    readonly configPath: string;
    readonly historyRecorded: boolean;
  }>;
  checkGraph(input?: { readonly configPath?: string }): Promise<{
    readonly ok: boolean;
    readonly ticketGraphId: string;
    readonly ticketCount: number;
    readonly skippedMarkdownCount: number;
    readonly issues: readonly { readonly code: string }[];
  }>;
  listTickets(input?: {
    readonly configPath?: string;
    readonly filter?: "all" | "unblocked" | "blocked";
    readonly status?: string;
  }): Promise<{
    readonly ticketGraphId: string;
    readonly items: readonly {
      readonly id: string;
      readonly status: string;
      readonly filePath: string;
      readonly blockedBy: readonly string[];
      readonly unfinishedDirectPrerequisites: readonly string[];
    }[];
  }>;
  updateTicketStatus(input: {
    readonly configPath?: string;
    readonly ticketIds: readonly string[];
    readonly status: string;
  }): Promise<{
    readonly ticketGraphId: string;
    readonly items: readonly {
      readonly ticketId: string;
      readonly fileState: string;
      readonly historyState: string;
      readonly statusBefore?: string;
      readonly statusAfter?: string;
    }[];
    readonly archiveStatus?: {
      readonly archiveMode: string;
      readonly queued: boolean;
    };
  }>;
  updateTicketDeps(input: {
    readonly configPath?: string;
    readonly ticketId: string;
    readonly blockedBy: readonly string[];
  }): Promise<{
    readonly ticketGraphId: string;
    readonly fileWritten: boolean;
    readonly historyRecorded: boolean;
  }>;
  listHistory(input?: {
    readonly configPath?: string;
    readonly ticketGraphId?: string;
    readonly ticketId?: string;
    readonly includeContent?: boolean;
  }): Promise<{
    readonly items: readonly { readonly archiveMode: string }[];
  }>;
  syncGraph(input?: { readonly configPath?: string }): Promise<{
    readonly ticketGraphId: string;
    readonly completeness: string;
    readonly manifestTicketIds?: readonly string[];
    readonly historyRecorded: boolean;
    readonly archiveStatus?: {
      readonly archiveMode: string;
      readonly queued: boolean;
    };
  }>;
};

type InstalledStarSdkModule = {
  readonly createRootStarClient: InstalledStarSdkFactory;
  readonly createStarClient: InstalledStarSdkFactory;
  readonly createStarTicketsClient: (options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly stateDir?: string;
    readonly socketPath?: string;
  }) => InstalledTicketsClient;
  readonly isStarClientError: (
    error: unknown,
  ) => error is Error & { readonly category: string; readonly code: string };
};

function asObjectRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  assert.ok(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `Expected object for ${label}`,
  );
  return value as Record<string, unknown>;
}

async function snapshotDirectoryTree(
  rootDir: string,
): Promise<ReadonlyMap<string, string>> {
  const snapshot = new Map<string, string>();
  const walk = async (currentDir: string): Promise<void> => {
    for (const entry of await readdir(currentDir, { withFileTypes: true })) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else {
        snapshot.set(
          path.relative(rootDir, fullPath),
          await readFile(fullPath, "utf8"),
        );
      }
    }
  };
  await walk(rootDir);
  return snapshot;
}

async function seedSentinelAgentConfigs(
  homeDir: string,
): Promise<ReadonlyMap<string, string>> {
  const files: readonly [string, string][] = [
    [".codex/config.toml", 'model = "gpt-5-codex"\n'],
    [".claude/settings.json", '{"theme":"dark"}\n'],
    [".gemini/settings.json", '{"selectedAuthType":"oauth"}\n'],
    [".agents/skills/sentinel/SKILL.md", "# Sentinel Skill\n"],
    [".config/opencode/opencode.json", '{"provider":{}}\n'],
  ];
  for (const [relPath, content] of files) {
    const absPath = path.join(homeDir, relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    await writeFile(absPath, content, "utf8");
  }
  return await snapshotDirectoryTree(homeDir);
}

function assertHubForbiddenWithoutTokenLeak(options: {
  readonly result: {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly ingestToken: string;
  readonly readToken: string;
}): void {
  assert.equal(options.result.exitCode, 1);
  assert.equal(options.result.stdout, "");
  assert.equal(
    options.result.stderr.includes(options.ingestToken),
    false,
    "star-hub 403 stderr must not leak ingest token plaintext",
  );
  assert.equal(
    options.result.stderr.includes(options.readToken),
    false,
    "star-hub 403 stderr must not leak read token plaintext",
  );
  const parsed = asObjectRecord(
    JSON.parse(options.result.stderr),
    "star-hub 403 stderr",
  );
  assert.equal(parsed.schemaVersion, "3");
  assert.equal(parsed.kind, "failure");
  assert.equal(parsed.variant, "requestFailed");
  const data = asObjectRecord(parsed.data, "star-hub 403 stderr.data");
  assert.equal(data.code, "FORBIDDEN");
  assert.equal(data.statusCode, 403);
  if (typeof data.message !== "string") {
    assert.fail("Expected string message in star-hub 403 stderr.data");
  }
  assert.match(data.message, /403/u);
  assert.match(data.message, /read-only/iu);
}

async function loadInstalledStarSdk(
  installDir: string,
): Promise<InstalledStarSdkModule> {
  const resolver = createRequire(path.join(installDir, "package.json"));
  const rootEntryPath = resolver.resolve("@boringparts/star");
  const clientEntryPath = resolver.resolve("@boringparts/star/client");
  const ticketsEntryPath = resolver.resolve("@boringparts/star/tickets");
  const [resolvedRoot, resolvedClient, resolvedTickets] = await Promise.all([
    import(pathToFileURL(rootEntryPath).href) as Promise<unknown>,
    import(pathToFileURL(clientEntryPath).href) as Promise<unknown>,
    import(pathToFileURL(ticketsEntryPath).href) as Promise<unknown>,
  ]);
  const rootMod = asObjectRecord(resolvedRoot, "@boringparts/star");
  const clientMod = asObjectRecord(resolvedClient, "@boringparts/star/client");
  const ticketsMod = asObjectRecord(
    resolvedTickets,
    "@boringparts/star/tickets",
  );
  assert.equal(typeof rootMod.createStarClient, "function");
  assert.equal(typeof rootMod.isStarClientError, "function");
  assert.equal(typeof rootMod.StarClientError, "function");
  assert.equal(typeof clientMod.createStarClient, "function");
  assert.equal(typeof clientMod.isStarClientError, "function");
  assert.equal(typeof clientMod.StarClientError, "function");
  assert.equal(typeof ticketsMod.createStarTicketsClient, "function");
  assert.equal(rootMod.createStarClient, clientMod.createStarClient);
  assert.equal(rootMod.isStarClientError, clientMod.isStarClientError);
  assert.equal(rootMod.StarClientError, clientMod.StarClientError);
  return {
    createRootStarClient: rootMod.createStarClient as InstalledStarSdkFactory,
    createStarClient: clientMod.createStarClient as InstalledStarSdkFactory,
    createStarTicketsClient:
      ticketsMod.createStarTicketsClient as InstalledStarSdkModule["createStarTicketsClient"],
    isStarClientError:
      clientMod.isStarClientError as InstalledStarSdkModule["isStarClientError"],
  };
}

const QEMU_BINFMT_HUB_PID1_PATTERN =
  /^\/usr\/bin\/qemu-(?:aarch64|x86_64)(?:-static)? \S*\/node node dist\/server\.js$/u;

/**
 * Verifies that container PID 1 executes `node dist/server.js` directly or via
 * QEMU user-mode binfmt emulation without wrapping in a shell or package manager.
 */
export function assertPid1RunsHubServer(cmdline: string, label: string): void {
  if (
    cmdline === "node dist/server.js" ||
    QEMU_BINFMT_HUB_PID1_PATTERN.test(cmdline)
  ) {
    return;
  }
  assert.fail(
    `Expected ${label} PID 1 to execute 'node dist/server.js' directly or under QEMU binfmt emulation, got '${cmdline}'`,
  );
}

function assertWorkspaceHasNoLiveGitFields(
  workspace: object,
  label: string,
): void {
  assert.equal(
    "headCommit" in workspace,
    false,
    `${label}.workspace must not expose legacy headCommit`,
  );
  assert.equal(
    "dirty" in workspace,
    false,
    `${label}.workspace must not expose legacy dirty`,
  );
}

function assertNoSessionArchiveSyncFields(value: object, label: string): void {
  assert.equal(
    "archiveSync" in value,
    false,
    `${label} must not expose redundant archiveSync`,
  );
  assert.equal(
    "archiveSyncBySessionId" in value,
    false,
    `${label} must not expose redundant archiveSyncBySessionId`,
  );
}

function assertRawEnvelopeNoArchiveSync(stdout: string, label: string): void {
  parseCliDataEnvelope(stdout, label, (raw) => {
    const obj = asObjectRecord(raw, `${label}.data`);
    assertNoSessionArchiveSyncFields(obj, label);
    return obj;
  });
}

async function runGitCommand(
  cwd: string,
  args: readonly string[],
): Promise<string> {
  const result = await runCliSubprocess("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
    },
    timeoutMs: 20_000,
  });
  assert.equal(
    result.exitCode,
    0,
    `git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`,
  );
  return result.stdout.trim();
}

async function waitForFileToAppear(
  filePath: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Timed out waiting for marker file '${filePath}'`);
}

function assertUsageFailureEnvelope(
  result: CliExecResult,
  label: string,
): void {
  assert.equal(
    result.exitCode,
    2,
    `${label} expected exit 2 usageFailure, got ${String(result.exitCode)}: ${result.stderr || result.stdout}`,
  );
  assert.equal(
    result.stdout,
    "",
    `${label} stdout must be empty on usageFailure`,
  );
  const parsed = parseCliUsageFailureEnvelope(result.stderr, label);
  assert.equal(parsed.kind, "usageFailure", `${label} expected usageFailure`);
  assert.ok(parsed.issues.length > 0, `${label} expected usage issues`);
}

async function collectAllPages<TItem>(options: {
  readonly label: string;
  readonly fetchPage: (cursor: string | undefined) => Promise<{
    readonly items: readonly TItem[];
    readonly nextCursor?: string | undefined;
  }>;
}): Promise<{
  readonly pages: readonly {
    readonly items: readonly TItem[];
    readonly nextCursor?: string | undefined;
  }[];
  readonly items: readonly TItem[];
}> {
  const pages: {
    readonly items: readonly TItem[];
    readonly nextCursor?: string | undefined;
  }[] = [];
  const items: TItem[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let pageIndex = 0; pageIndex < 50; pageIndex += 1) {
    const page = await options.fetchPage(cursor);
    pages.push(page);
    items.push(...page.items);
    if (page.nextCursor === undefined) {
      return { pages, items };
    }
    assert.equal(
      seenCursors.has(page.nextCursor),
      false,
      `${options.label} repeated pagination cursor '${page.nextCursor}'`,
    );
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  throw new Error(`${options.label} exceeded maximum expected page count`);
}

async function assertV7ContractDiscovery(options: {
  readonly binPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly rootCommand: "star" | "star-hub";
  readonly sampleCommand: string;
  readonly atomicWireCommand: readonly string[];
  readonly redactSecrets: readonly string[];
}): Promise<void> {
  const run = (args: readonly string[]) =>
    runCliSubprocess(options.binPath, args, {
      cwd: options.cwd,
      env: options.env,
      redactSecrets: options.redactSecrets,
    });

  const rootRes = await run(["--schema"]);
  assert.equal(rootRes.exitCode, 0, rootRes.stderr);
  const rootDoc = asObjectRecord(
    JSON.parse(rootRes.stdout),
    `${options.rootCommand} --schema`,
  );
  assert.equal(rootDoc.schemaVersion, "7");
  assert.equal(rootDoc.kind, "directory");
  assert.equal(rootDoc.name, options.rootCommand);
  assert.equal(
    rootDoc.command,
    options.rootCommand === "star-hub" ? "starHub" : "star",
  );

  const sampleSummaryRes = await run([options.sampleCommand, "--schema"]);
  assert.equal(sampleSummaryRes.exitCode, 0, sampleSummaryRes.stderr);
  const sampleSummary = asObjectRecord(
    JSON.parse(sampleSummaryRes.stdout),
    `${options.rootCommand} ${options.sampleCommand} --schema`,
  );
  assert.equal(sampleSummary.schemaVersion, "7");
  assert.equal(sampleSummary.kind, "summary");
  assert.ok(
    Array.isArray(sampleSummary.examples) && sampleSummary.examples.length > 0,
  );
  for (const ex of sampleSummary.examples) {
    const exObj = asObjectRecord(ex, `${options.rootCommand} example`);
    assert.equal("shell" in exObj, false, "v7 example must omit legacy shell");
    assert.ok(Array.isArray(exObj.argv) && exObj.argv.length > 0);
    assert.notEqual(
      exObj.argv[0],
      options.rootCommand,
      "v7 example argv must omit root executable name",
    );
  }
  const sampleNext = Array.isArray(sampleSummary.next)
    ? sampleSummary.next
    : [];
  assert.equal(
    sampleNext.some(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "target" in item &&
        typeof item.target === "string" &&
        item.target.endsWith(":json"),
    ),
    false,
    `${options.rootCommand} ${options.sampleCommand} --schema must not advertise :json`,
  );

  const logsSummaryRes = await run(["logs", "--schema"]);
  assert.equal(logsSummaryRes.exitCode, 0, logsSummaryRes.stderr);
  const logsSummary = asObjectRecord(
    JSON.parse(logsSummaryRes.stdout),
    `${options.rootCommand} logs --schema`,
  );
  assert.equal(logsSummary.schemaVersion, "7");
  assert.equal(logsSummary.kind, "summary");
  const logsOutputs = asObjectRecord(logsSummary.outputs, "logs outputs");
  const logsModes = asObjectRecord(logsOutputs.modes, "logs modes");
  assert.deepStrictEqual(Object.keys(logsModes).toSorted(), [
    "structured",
    "text",
  ]);

  const logsRecordsRes = await run(["logs", "--schema=records:structured"]);
  assert.equal(logsRecordsRes.exitCode, 0, logsRecordsRes.stderr);
  const logsRecords = asObjectRecord(
    JSON.parse(logsRecordsRes.stdout),
    `${options.rootCommand} logs --schema=records:structured`,
  );
  assert.equal(logsRecords.schemaVersion, "7");
  assert.equal(logsRecords.kind, "records");
  assert.equal(logsRecords.mode, "structured");
  const recordsMap = asObjectRecord(logsRecords.records, "logs records");
  assert.ok("milestone" in recordsMap);

  const logsWireRes = await run(["logs", "--schema=wire:structured"]);
  assert.equal(logsWireRes.exitCode, 0, logsWireRes.stderr);
  const logsWire = asObjectRecord(
    JSON.parse(logsWireRes.stdout),
    `${options.rootCommand} logs --schema=wire:structured`,
  );
  assert.equal(logsWire.schemaVersion, "7");
  assert.equal(logsWire.kind, "wire");
  const streamWire = asObjectRecord(
    asObjectRecord(logsWire.wire, "logs wire").stream,
    "logs wire.stream",
  );
  const streamHeaderProps = asObjectRecord(
    asObjectRecord(streamWire.header, "logs wire.stream.header").properties,
    "logs wire.stream.header.properties",
  );
  assert.equal(
    asObjectRecord(streamHeaderProps.schemaVersion, "schemaVersion").const,
    "3",
  );

  const atomicWireRes = await run([
    ...options.atomicWireCommand,
    "--schema=wire:structured",
  ]);
  assert.equal(atomicWireRes.exitCode, 0, atomicWireRes.stderr);
  const atomicWire = asObjectRecord(
    JSON.parse(atomicWireRes.stdout),
    `${options.rootCommand} atomic --schema=wire:structured`,
  );
  assert.equal(atomicWire.schemaVersion, "7");
  assert.equal(atomicWire.kind, "wire");

  for (const rejectedArgs of [
    [options.sampleCommand, "--json"],
    [options.sampleCommand, "--output", "json"],
    [options.sampleCommand, "--output=json"],
    [options.sampleCommand, "--schema=success:json"],
  ]) {
    assertUsageFailureEnvelope(
      await run(rejectedArgs),
      `${options.rootCommand} ${rejectedArgs.join(" ")}`,
    );
  }
}

async function assertExportConflictAndCleanSibling(options: {
  readonly label: string;
  readonly exportDir: string;
  readonly artifactFileName?: "archive.jsonl" | "transcript.jsonl";
  readonly siblingName: string;
  readonly siblingContent: string;
  readonly expectedConflictVariant: "conflict" | "requestFailed";
  readonly runExport: () => Promise<CliExecResult>;
}): Promise<CliExecResult> {
  const artifactFileName = options.artifactFileName ?? "transcript.jsonl";
  await mkdir(options.exportDir, { recursive: true });
  const siblingPath = path.join(options.exportDir, options.siblingName);
  await writeFile(siblingPath, options.siblingContent, "utf8");

  const firstRes = await options.runExport();
  assert.equal(
    firstRes.exitCode,
    0,
    `${options.label} initial export failed: ${firstRes.stderr || firstRes.stdout}`,
  );
  assert.equal(
    await readFile(siblingPath, "utf8"),
    options.siblingContent,
    `${options.label} must preserve unrelated sibling file`,
  );

  const artifactPath = path.join(options.exportDir, artifactFileName);
  const firstArtifactBytes = await readFile(artifactPath, "utf8");

  const secondRes = await options.runExport();
  assert.equal(
    secondRes.exitCode,
    1,
    `${options.label} duplicate export must fail with exit 1`,
  );
  assert.equal(secondRes.stdout, "");
  const conflictErr = parseCliFailureEnvelope(
    secondRes.stderr,
    `${options.label} duplicate export`,
  );
  assert.equal(conflictErr.kind, "failure");
  assert.equal(conflictErr.variant, options.expectedConflictVariant);
  assert.equal(conflictErr.data.code, "EXPORT_DESTINATION_EXISTS");
  assert.equal(
    await readFile(artifactPath, "utf8"),
    firstArtifactBytes,
    `${options.label} must not overwrite existing ${artifactFileName}`,
  );
  assert.equal(
    await readFile(siblingPath, "utf8"),
    options.siblingContent,
    `${options.label} must preserve sibling file on conflict`,
  );
  return firstRes;
}

const TICKET_EXPORT_RECORD_TYPES: readonly ArchiveExportRecordType[] = [
  "ticket_graph_observation",
  "ticket_change",
];

const EXECUTION_EXPORT_RECORD_TYPES: readonly ArchiveExportRecordType[] = [
  "session",
  "session_observation",
  "worktree_reclamation",
  "turn",
  "turn_observation",
  "milestone",
  "tool_call",
  "tool_call_observation",
  "transcript_entry",
  "usage_ledger",
  "quota_snapshot",
];

type DirectiveSubprocessOutput = {
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

type ParsedDirectiveResults = {
  readonly hubEnvKeys: readonly string[];
  readonly tickets: ReadonlyArray<{
    readonly cwd: string;
    readonly outputs: readonly DirectiveSubprocessOutput[];
  }>;
  readonly nested: ReadonlyArray<{
    readonly cwd: string;
    readonly hubEnvKeys: readonly string[];
    readonly starHubResult?: DirectiveSubprocessOutput;
    readonly outputs: readonly DirectiveSubprocessOutput[];
  }>;
};

function parseDirectiveResultsFromReply(
  replyText: string | undefined,
  label: string,
): ParsedDirectiveResults {
  assert.ok(
    replyText !== undefined && replyText.length > 0,
    `${label} expected non-empty delivered reply text`,
  );
  const marker = "[DIRECTIVE_RESULTS:";
  const idx = replyText.lastIndexOf(marker);
  assert.ok(
    idx >= 0 && replyText.endsWith("]"),
    `${label} reply missing trailing [DIRECTIVE_RESULTS:...] payload: ${replyText}`,
  );
  const rawJson = replyText.slice(idx + marker.length, -1);
  return JSON.parse(rawJson) as ParsedDirectiveResults;
}

async function seedCleanGitRepo(repoDir: string): Promise<string> {
  await mkdir(repoDir, { recursive: true });
  await runGitCommand(repoDir, ["init", "--initial-branch=main"]);
  await runGitCommand(repoDir, ["config", "user.name", "Star E2E Tickets"]);
  await runGitCommand(repoDir, [
    "config",
    "user.email",
    "e2e-tickets@example.invalid",
  ]);
  await writeFile(
    path.join(repoDir, "README.md"),
    "# Cross-Tool Ticket Handoff Repo\n",
    "utf8",
  );
  await runGitCommand(repoDir, ["add", "README.md"]);
  await runGitCommand(repoDir, ["commit", "-m", "chore: seed tickets repo"]);
  return await runGitCommand(repoDir, ["rev-parse", "HEAD"]);
}

async function waitForNodeOutboxDrained(options: {
  readonly starBinPath: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly redactSecrets?: readonly string[];
}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 45_000;
  const deadline = Date.now() + timeoutMs;
  let lastSummary = "no doctor probe completed";
  while (Date.now() < deadline) {
    const res = await runCliSubprocess(
      options.starBinPath,
      ["doctor", "--no-refresh"],
      {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: 20_000,
        redactSecrets: options.redactSecrets,
      },
    );
    if (res.exitCode === 0) {
      const doctor = parseDoctorOutput(res.stdout);
      const pending = doctor.diagnostics?.outbox.pendingCount;
      const err = doctor.diagnostics?.outbox.lastSyncError;
      lastSummary = `pendingCount=${String(pending)}${err !== undefined ? `,err=${err}` : ""}`;
      if (pending === 0) {
        return;
      }
    } else {
      lastSummary = `exit=${String(res.exitCode)}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error(
    `Timed out waiting for node outbox drain (${String(timeoutMs)}ms): ${lastSummary}`,
  );
}

export async function runJointArtifactAcceptance(
  images: HubImages,
): Promise<void> {
  let clis: InstalledClis | undefined;
  let hubA: RunningHub | undefined;
  let hubB: RunningHub | undefined;
  let fakeBinDir: string | undefined;
  let nodeCtx: IsolatedNodeContext | undefined;
  let switchCtx: IsolatedNodeContext | undefined;
  let daemonPid: number | undefined;
  let switchDaemonPid: number | undefined;

  try {
    clis = await installCliPackages();
    const {
      binPath: starBinPath,
      installDir: starInstallDir,
      artifact: { version: starVersion },
    } = clis.star;
    const {
      binPath: starHubBinPath,
      installDir: starHubInstallDir,
      artifact: { version: starHubVersion },
    } = clis.starHub;
    hubA = await startIsolatedHubCompose({
      mode: "e2e",
      instanceName: "hubA",
      image: images.first,
    });
    hubB = await startIsolatedHubCompose({
      mode: "e2e",
      instanceName: "hubB",
      image: images.second,
    });
    if (process.env.STAR_VERIFY_PLATFORMS === "dual") {
      assert.equal(hubA.nodeArch, "x64");
      assert.equal(hubB.nodeArch, "arm64");
    }
    assert.notEqual(hubA.port, hubB.port);
    assert.notEqual(hubA.ingestToken, hubB.ingestToken);
    assert.notEqual(hubA.readToken, hubB.readToken);
    assert.deepStrictEqual(await readdir(hubA.composeDir), ["compose.yaml"]);
    assert.deepStrictEqual(await readdir(hubB.composeDir), ["compose.yaml"]);

    fakeBinDir = await mkdtemp(path.join(tmpdir(), "star-e2e-bins-"));
    await installFakeAcpBinaries(fakeBinDir);

    // Start cold with no ambient Hub/node env vars so setup/restart/conflict flows stay authentic.
    // Expose independently installed `star` and `star-hub` on PATH so managed fake harness
    // subprocesses invoke the real installed binaries without any privileged channel.
    nodeCtx = await createIsolatedNodeContext({
      mode: "fake",
      hub: hubA,
      fakeBinDir,
      initialHubMode: "unconfigured",
    });
    nodeCtx.starEnv.PATH = [
      path.dirname(starBinPath),
      path.dirname(starHubBinPath),
      nodeCtx.starEnv.PATH,
    ].join(path.delimiter);
    assert.equal(nodeCtx.starEnv.STAR_HUB_READ_URL, undefined);
    assert.equal(nodeCtx.starEnv.STAR_HUB_READ_TOKEN, undefined);
    const ticketsRepoDir = path.join(nodeCtx.rootDir, "tickets-repo");
    await seedCleanGitRepo(ticketsRepoDir);
    const initialHubHomeSnapshot = await seedSentinelAgentConfigs(
      nodeCtx.hubHomeDir,
    );
    const inheritWorkDir = path.join(nodeCtx.rootDir, "inherit-cwd");
    await mkdir(inheritWorkDir, { recursive: true });
    const secrets = [
      hubA.ingestToken,
      hubA.readToken,
      hubB.ingestToken,
      hubB.readToken,
    ];
    const agyProbeLogPath = path.join(nodeCtx.rootDir, "agy-probe.log");
    const scopedProbeEnv: Record<string, string> = {
      ...nodeCtx.starEnv,
      STAR_FAKE_AGY_PROBE_LOG: agyProbeLogPath,
    };
    const sdkModule = await loadInstalledStarSdk(starInstallDir);
    const rootSdk = sdkModule.createRootStarClient({
      cwd: nodeCtx.repoDir,
      env: scopedProbeEnv,
    });
    const sdk = sdkModule.createStarClient({
      cwd: nodeCtx.repoDir,
      env: scopedProbeEnv,
    });

    const sourceCondImport = await runCliSubprocess(
      process.execPath,
      [
        "--conditions=source",
        "--input-type=module",
        "-e",
        [
          'import assert from "node:assert/strict";',
          'import { createStarClient as rootCreate } from "@boringparts/star";',
          'import { createStarClient as subCreate } from "@boringparts/star/client";',
          "assert.equal(rootCreate, subCreate);",
        ].join(" "),
      ],
      { cwd: starInstallDir, env: nodeCtx.starHubEnv },
    );
    assert.equal(
      sourceCondImport.exitCode,
      0,
      `--conditions=source import failed: ${sourceCondImport.stderr}`,
    );

    const starVersionRes = await runCliSubprocess(starBinPath, ["--version"], {
      cwd: starInstallDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });
    assert.equal(starVersionRes.exitCode, 0, starVersionRes.stderr);
    assert.equal(starVersionRes.stdout.trim(), `star ${starVersion}`);
    const starHelpRes = await runCliSubprocess(starBinPath, ["--help"], {
      cwd: starInstallDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });
    assert.equal(starHelpRes.exitCode, 0, starHelpRes.stderr);
    assert.ok(starHelpRes.stdout.includes("invoke"));
    const starSchemaRes = await runCliSubprocess(starBinPath, ["--schema"], {
      cwd: starInstallDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });
    assert.equal(starSchemaRes.exitCode, 0, starSchemaRes.stderr);
    const parsedStarSchema = JSON.parse(starSchemaRes.stdout) as {
      readonly schemaVersion?: string;
      readonly kind?: string;
      readonly command?: string;
    };
    assert.equal(parsedStarSchema.schemaVersion, "7");
    assert.equal(parsedStarSchema.kind, "directory");
    assert.equal(parsedStarSchema.command, "star");

    await assertV7ContractDiscovery({
      binPath: starBinPath,
      cwd: starInstallDir,
      env: nodeCtx.starEnv,
      rootCommand: "star",
      sampleCommand: "list",
      atomicWireCommand: ["status"],
      redactSecrets: secrets,
    });

    const runStarHub = async <T>(
      targetHub: RunningHub,
      args: readonly string[],
      label: string,
      parser: (raw: unknown) => T,
    ): Promise<T> => {
      const result = await runCliSubprocess(
        starHubBinPath,
        [
          ...args,
          "--hub-url",
          targetHub.baseUrl,
          "--token",
          targetHub.readToken,
        ],
        {
          cwd: starHubInstallDir,
          env: nodeCtx!.starHubEnv,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        result.exitCode,
        0,
        `star-hub ${label} failed: ${result.stderr || result.stdout}`,
      );
      return parseCliDataEnvelope(result.stdout, `star-hub ${label}`, parser);
    };

    // 0. Container runtime evidence, /healthz, standalone star-hub discovery, and token role isolation.
    const hubVersionCli = await runCliSubprocess(
      starHubBinPath,
      ["--version"],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
      },
    );
    assert.equal(hubVersionCli.exitCode, 0, hubVersionCli.stderr);
    assert.equal(hubVersionCli.stdout, `star-hub ${starHubVersion}\n`);
    assert.equal(hubVersionCli.stderr, "");

    const hubHelpCli = await runCliSubprocess(starHubBinPath, ["--help"], {
      cwd: starHubInstallDir,
      env: nodeCtx.starHubEnv,
    });
    assert.equal(hubHelpCli.exitCode, 0, hubHelpCli.stderr);
    assert.equal(hubHelpCli.stderr, "");
    for (const cmd of [
      "nodes",
      "sessions",
      "session",
      "logs",
      "entry",
      "export",
    ]) {
      assert.ok(hubHelpCli.stdout.includes(cmd), `Missing ${cmd} in --help`);
    }

    const hubSchemaCli = await runCliSubprocess(starHubBinPath, ["--schema"], {
      cwd: starHubInstallDir,
      env: nodeCtx.starHubEnv,
    });
    assert.equal(hubSchemaCli.exitCode, 0, hubSchemaCli.stderr);
    assert.equal(hubSchemaCli.stderr, "");
    const hubSchemaDoc = asObjectRecord(
      JSON.parse(hubSchemaCli.stdout),
      "star-hub --schema",
    );
    assert.equal(hubSchemaDoc.schemaVersion, "7");
    assert.equal(hubSchemaDoc.kind, "directory");

    await assertV7ContractDiscovery({
      binPath: starHubBinPath,
      cwd: starHubInstallDir,
      env: nodeCtx.starHubEnv,
      rootCommand: "star-hub",
      sampleCommand: "sessions",
      atomicWireCommand: ["session"],
      redactSecrets: secrets,
    });
    assertUsageFailureEnvelope(
      await runCliSubprocess(
        starHubBinPath,
        ["session", "ses_example", "--limit", "10"],
        { cwd: starHubInstallDir, env: nodeCtx.starHubEnv },
      ),
      "star-hub session --limit rejected",
    );
    assertUsageFailureEnvelope(
      await runCliSubprocess(
        starHubBinPath,
        ["turn", "trn_example", "--cursor", "c_1"],
        { cwd: starHubInstallDir, env: nodeCtx.starHubEnv },
      ),
      "star-hub turn --cursor rejected",
    );

    const runtime = await hubA.inspectRuntimeEvidence();
    assert.ok(
      runtime.idOutput.includes("uid=1001(app) gid=1001(nodejs)"),
      `Unexpected hubA container UID/GID: ${runtime.idOutput}`,
    );
    assert.equal(runtime.inspectUser, "1001:1001");
    assertPid1RunsHubServer(runtime.pid1CommandLine, "hubA");
    assert.equal(runtime.sqliteExists, true, runtime.dataDirListing);
    assert.equal(runtime.healthStatus, "healthy");

    const hubBRuntime = await hubB.inspectRuntimeEvidence();
    assert.ok(
      hubBRuntime.idOutput.includes("uid=1001(app) gid=1001(nodejs)"),
      `Unexpected hubB container UID/GID: ${hubBRuntime.idOutput}`,
    );
    assert.equal(hubBRuntime.inspectUser, "1001:1001");
    assertPid1RunsHubServer(hubBRuntime.pid1CommandLine, "hubB");
    assert.equal(hubBRuntime.sqliteExists, true, hubBRuntime.dataDirListing);
    assert.equal(hubBRuntime.healthStatus, "healthy");

    const healthzRes = await fetch(`${hubA.baseUrl}/healthz`);
    assert.equal(healthzRes.status, 200);
    assert.equal(healthzRes.headers.get("x-star-archive-protocol"), "3");
    assert.deepStrictEqual(await healthzRes.json(), { status: "ok" });
    const hubBHealthzRes = await fetch(`${hubB.baseUrl}/healthz`);
    assert.equal(hubBHealthzRes.status, 200);
    assert.equal(hubBHealthzRes.headers.get("x-star-archive-protocol"), "3");
    assert.deepStrictEqual(await hubBHealthzRes.json(), { status: "ok" });

    const unauthReadRes = await fetch(`${hubA.baseUrl}/api/v2/nodes`);
    assert.equal(unauthReadRes.status, 401);
    const unauthIngestRes = await fetch(`${hubA.baseUrl}/api/v2/ingest/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthIngestRes.status, 401);

    const ingestOnReadRes = await fetch(`${hubA.baseUrl}/api/v2/nodes`, {
      headers: { authorization: `Bearer ${hubA.ingestToken}` },
    });
    assert.equal(ingestOnReadRes.status, 403);

    const readOnIngestRes = await fetch(`${hubA.baseUrl}/api/v2/ingest/batch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hubA.readToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(readOnIngestRes.status, 403);

    const hubBUnauthRes = await fetch(`${hubB.baseUrl}/api/v2/nodes`);
    assert.equal(hubBUnauthRes.status, 401);
    const hubBIngestOnReadRes = await fetch(`${hubB.baseUrl}/api/v2/nodes`, {
      headers: { authorization: `Bearer ${hubB.ingestToken}` },
    });
    assert.equal(hubBIngestOnReadRes.status, 403);
    const hubATokenOnHubBRes = await fetch(`${hubB.baseUrl}/api/v2/nodes`, {
      headers: { authorization: `Bearer ${hubA.readToken}` },
    });
    assert.equal(hubATokenOnHubBRes.status, 401);

    const wrongTokenCli = await runCliSubprocess(
      starHubBinPath,
      ["nodes", "--hub-url", hubA.baseUrl, "--token", hubA.ingestToken],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
      },
    );
    assertHubForbiddenWithoutTokenLeak({
      result: wrongTokenCli,
      ingestToken: hubA.ingestToken,
      readToken: hubA.readToken,
    });

    const wrongEnvTokenCli = await runCliSubprocess(
      starHubBinPath,
      ["sessions"],
      {
        cwd: starHubInstallDir,
        env: {
          ...nodeCtx.starHubEnv,
          STAR_HUB_READ_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.ingestToken,
        },
      },
    );
    assertHubForbiddenWithoutTokenLeak({
      result: wrongEnvTokenCli,
      ingestToken: hubA.ingestToken,
      readToken: hubA.readToken,
    });

    // 1. Cold-start passive checks must not launch daemon or create SQLite.
    const coldCliStatus = await runCliSubprocess(
      starBinPath,
      ["daemon", "status"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(coldCliStatus.exitCode, 0, coldCliStatus.stderr);
    const coldStatusPayload = parseCliDataEnvelope(
      coldCliStatus.stdout,
      "cold star daemon status",
      (raw) => {
        const obj = asObjectRecord(raw, "cold star daemon status");
        return { running: obj.running };
      },
    );
    assert.equal(coldStatusPayload.running, false);

    const coldCliDoctor = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(coldCliDoctor.exitCode, 0, coldCliDoctor.stderr);
    const coldDoctorParsed = parseDoctorOutput(coldCliDoctor.stdout);
    assert.equal(coldDoctorParsed.daemonRunning, false);
    assert.equal(coldDoctorParsed.snapshotAvailable, false);
    assert.equal(coldDoctorParsed.overallStatus, "unhealthy");
    assert.equal(coldDoctorParsed.ok, false);
    assert.equal(coldDoctorParsed.snapshotStatus, "missing_daemon_stopped");

    assert.equal((await sdk.getDaemonStatus()).running, false);
    assert.equal((await sdk.doctor({ refresh: false })).daemonRunning, false);
    assert.equal(existsSync(path.join(nodeCtx.stateDir, "star.sqlite")), false);

    // Ticket 26 Step 1: Pure local start without node config or daemon using CLI and SDK alternately.
    const ticketsSchemaRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "--schema"],
      { cwd: starInstallDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(ticketsSchemaRes.exitCode, 0, ticketsSchemaRes.stderr);
    const ticketsSchemaDoc = asObjectRecord(
      JSON.parse(ticketsSchemaRes.stdout),
      "star tickets --schema",
    );
    assert.equal(ticketsSchemaDoc.schemaVersion, "7");
    assert.equal(ticketsSchemaDoc.kind, "directory");
    assert.ok(Array.isArray(ticketsSchemaDoc.children));
    assert.deepStrictEqual(
      ticketsSchemaDoc.children
        .map((entry) => String(asObjectRecord(entry, "ticket child").name))
        .toSorted(),
      ["check", "deps", "history", "init", "list", "status", "sync"],
    );

    const ticketsSdk = sdkModule.createStarTicketsClient({
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      stateDir: nodeCtx.stateDir,
    });
    assert.deepStrictEqual(Object.keys(ticketsSdk).toSorted(), [
      "checkGraph",
      "initGraph",
      "listHistory",
      "listTickets",
      "syncGraph",
      "updateTicketDeps",
      "updateTicketStatus",
    ]);
    const initGraphRes = await runCliSubprocess(
      starBinPath,
      [
        "tickets",
        "init",
        "--completed-status",
        "done",
        "--tickets-dir",
        "issues",
      ],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(initGraphRes.exitCode, 0, initGraphRes.stderr);
    const initializedGraph = parseCliDataEnvelope(
      initGraphRes.stdout,
      "star tickets init",
      (raw) => {
        const obj = asObjectRecord(raw, "star tickets init");
        return {
          ticketGraphId: String(obj.ticketGraphId),
          historyRecorded: Boolean(obj.historyRecorded),
        };
      },
    );
    const ticketGraphId = initializedGraph.ticketGraphId;
    assert.equal(initializedGraph.historyRecorded, true);

    const issuesDir = path.join(ticketsRepoDir, "issues");
    await mkdir(issuesDir, { recursive: true });
    await writeFile(
      path.join(issuesDir, "01.md"),
      '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 01\n\nSeed explicit ticket.\n',
      "utf8",
    );
    await writeFile(
      path.join(issuesDir, "03.md"),
      '---\nid: "03"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 03\n\nManual prerequisite.\n',
      "utf8",
    );
    await writeFile(
      path.join(issuesDir, "02.md"),
      '---\nid: "02"\nstatus: "open"\nowner: hand-authored\nblocked_by: ["03"]\n---\n\n# Ticket 02\n\nDepends on 03. Ref: https://127.0.0.1:1/never\n',
      "utf8",
    );
    const plainNotesPath = path.join(issuesDir, "README-notes.md");
    await writeFile(
      plainNotesPath,
      "# Plain notes without YAML frontmatter\n",
      "utf8",
    );
    const localCheck = await ticketsSdk.checkGraph();
    assert.equal(localCheck.ok, true);
    assert.equal(localCheck.ticketGraphId, ticketGraphId);
    assert.equal(localCheck.ticketCount, 3);
    assert.equal(localCheck.skippedMarkdownCount, 1);
    await rm(plainNotesPath, { force: true });

    const missingDirProj = await mkdtemp(
      path.join(tmpdir(), "star-e2e-missing-tickets-dir-"),
    );
    try {
      const initMissingRes = await runCliSubprocess(
        starBinPath,
        [
          "tickets",
          "init",
          "--tickets-dir",
          "does-not-exist",
          "--completed-status",
          "done",
        ],
        { cwd: missingDirProj, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(initMissingRes.exitCode, 0, initMissingRes.stderr);
      await rm(path.join(missingDirProj, "does-not-exist"), {
        recursive: true,
        force: true,
      });
      const missJsonRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "check"],
        { cwd: missingDirProj, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(missJsonRes.exitCode, 1);
      const missJsonErr = parseCliFailureEnvelope(
        missJsonRes.stderr,
        "missing ticketsDir check",
      );
      assert.equal(missJsonErr.data.code, "TICKETS_DIR_NOT_FOUND");
      assert.equal(typeof missJsonErr.data.recommendedAction, "string");
      const missTextRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "check", "--output", "text"],
        { cwd: missingDirProj, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(missTextRes.exitCode, 1);
      assert.equal(
        missTextRes.stderr.includes(
          `Next: ${String(missJsonErr.data.recommendedAction)}`,
        ),
        true,
      );
    } finally {
      await rm(missingDirProj, { recursive: true, force: true });
    }

    const ticketsWithSocketSdk = sdkModule.createStarTicketsClient({
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      stateDir: nodeCtx.stateDir,
      socketPath: nodeCtx.socketPath,
    });
    const socketListCheck = await ticketsWithSocketSdk.listTickets({
      filter: "unblocked",
    });
    assert.deepStrictEqual(
      socketListCheck.items.map((item) => item.id),
      ["01", "03"],
    );
    assert.deepStrictEqual(
      (await ticketsSdk.listTickets({ filter: "unblocked" })).items.map(
        (item) => item.id,
      ),
      ["01", "03"],
    );
    const localBlocked = await ticketsSdk.listTickets({ filter: "blocked" });
    assert.deepStrictEqual(
      localBlocked.items.map((item) => item.id),
      ["02"],
    );
    assert.match(
      await readFile(localBlocked.items[0]!.filePath, "utf8"),
      /owner: hand-authored/u,
    );

    // Verify both reuse modes: copy issues/ only + init (new graphId) and copy with config (shared graphId).
    const reuseOnlyDir = await mkdtemp(
      path.join(tmpdir(), "star-e2e-reuse-issues-"),
    );
    const parallelCopyDir = await mkdtemp(
      path.join(tmpdir(), "star-e2e-parallel-copy-"),
    );
    try {
      await cp(issuesDir, path.join(reuseOnlyDir, "issues"), {
        recursive: true,
      });
      const reuseInitRes = await runCliSubprocess(
        starBinPath,
        [
          "tickets",
          "init",
          "--tickets-dir",
          "issues",
          "--completed-status",
          "resolved",
        ],
        { cwd: reuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(reuseInitRes.exitCode, 0, reuseInitRes.stderr);
      const reusedGraph = parseCliDataEnvelope(
        reuseInitRes.stdout,
        "reused tickets init",
        (raw) => {
          const obj = asObjectRecord(raw, "reused tickets init");
          return { ticketGraphId: String(obj.ticketGraphId) };
        },
      );
      assert.notEqual(reusedGraph.ticketGraphId, ticketGraphId);
      const reusedInitHistoryRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "history", "--graph", reusedGraph.ticketGraphId],
        { cwd: reuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(
        reusedInitHistoryRes.exitCode,
        0,
        reusedInitHistoryRes.stderr,
      );
      const reusedInitHistory = parseCliDataEnvelope(
        reusedInitHistoryRes.stdout,
        "reused tickets init history",
        (raw) => asObjectRecord(raw, "reused tickets init history"),
      );
      assert.ok(
        Array.isArray(reusedInitHistory.items) &&
          reusedInitHistory.items.length === 1,
      );
      const reusedInitObs = asObjectRecord(
        reusedInitHistory.items[0],
        "reused init obs",
      );
      assert.equal(reusedInitObs.operation, "init");
      assert.equal(reusedInitObs.completeness, "partial");
      assert.deepStrictEqual(reusedInitObs.items, []);
      const reusedInitDetails = asObjectRecord(
        reusedInitObs.details,
        "reused init obs.details",
      );
      assert.equal(reusedInitDetails.manifestTicketIds, undefined);

      // Leading zeros remain distinct: "01" (copied) and "1" (added) coexist with separate filePaths.
      await writeFile(
        path.join(reuseOnlyDir, "issues", "1.md"),
        '---\nid: "1"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 1\n\nNo leading zero.\n',
        "utf8",
      );
      const reusedCheckRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "check"],
        { cwd: reuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(reusedCheckRes.exitCode, 0, reusedCheckRes.stderr);
      const reusedListRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "list"],
        { cwd: reuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(reusedListRes.exitCode, 0, reusedListRes.stderr);
      const reusedList = parseCliDataEnvelope(
        reusedListRes.stdout,
        "reused tickets list",
        (raw) => asObjectRecord(raw, "reused tickets list"),
      );
      assert.ok(Array.isArray(reusedList.items));
      const reusedItems = reusedList.items.map((item) =>
        asObjectRecord(item, "reused ticket"),
      );
      assert.deepStrictEqual(
        reusedItems.map((item) => String(item.id)).toSorted(),
        ["01", "02", "03", "1"],
      );
      const item01 = reusedItems.find((item) => item.id === "01");
      const item1 = reusedItems.find((item) => item.id === "1");
      assert.ok(item01 !== undefined && item1 !== undefined);
      assert.notEqual(item01.filePath, item1.filePath);
      assert.match(
        await readFile(String(item01.filePath), "utf8"),
        /Seed explicit ticket/u,
      );
      assert.match(
        await readFile(String(item1.filePath), "utf8"),
        /No leading zero/u,
      );

      await cp(
        path.join(ticketsRepoDir, "star-tickets.json"),
        path.join(parallelCopyDir, "star-tickets.json"),
      );
      await cp(issuesDir, path.join(parallelCopyDir, "issues"), {
        recursive: true,
      });
      const parallelListRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "list"],
        { cwd: parallelCopyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(parallelListRes.exitCode, 0, parallelListRes.stderr);
      const parallelList = parseCliDataEnvelope(
        parallelListRes.stdout,
        "parallel replica list",
        (raw) => asObjectRecord(raw, "parallel replica list"),
      );
      assert.equal(parallelList.ticketGraphId, ticketGraphId);
      assert.ok(Array.isArray(parallelList.items));
      assert.deepStrictEqual(
        parallelList.items.map((item) =>
          String(asObjectRecord(item, "parallel ticket").id),
        ),
        ["01", "02", "03"],
      );
      const parallelSyncRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "sync"],
        { cwd: parallelCopyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(parallelSyncRes.exitCode, 0, parallelSyncRes.stderr);
      const sharedGraphHistoryRes = await runCliSubprocess(
        starBinPath,
        ["tickets", "history", "--graph", ticketGraphId],
        { cwd: parallelCopyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(
        sharedGraphHistoryRes.exitCode,
        0,
        sharedGraphHistoryRes.stderr,
      );
      const sharedGraphHistory = parseCliDataEnvelope(
        sharedGraphHistoryRes.stdout,
        "shared graph replica history",
        (raw) => asObjectRecord(raw, "shared graph replica history"),
      );
      assert.ok(Array.isArray(sharedGraphHistory.items));
      const observedCopyRoots = new Set(
        sharedGraphHistory.items.map((entry) =>
          String(asObjectRecord(entry, "shared hist entry").copyRoot),
        ),
      );
      assert.ok(
        observedCopyRoots.size >= 2,
        `Expected separate copyRoot histories for parallel replicas, got ${[...observedCopyRoots].join(", ")}`,
      );
    } finally {
      await rm(reuseOnlyDir, { recursive: true, force: true });
      await rm(parallelCopyDir, { recursive: true, force: true });
    }

    // Hand-write ticket 05 (Alpha draft) and unrelated ticket 09, then run a local-only sync
    // before rewriting 05 to Beta so both pre-enable versions stay recorded locally only.
    const ticket05Path = path.join(issuesDir, "05.md");
    await writeFile(
      ticket05Path,
      '---\nid: "05"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Ticket 05\n\nBODY_ALPHA_PRE_ENABLE\n',
      "utf8",
    );
    await writeFile(
      path.join(issuesDir, "09.md"),
      '---\nid: "09"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 09\n\nMentioned only in prompt prose.\n',
      "utf8",
    );
    const preEnableSync = await ticketsSdk.syncGraph();
    assert.equal(preEnableSync.completeness, "complete");
    assert.equal(preEnableSync.historyRecorded, true);
    assert.equal(preEnableSync.archiveStatus, undefined);
    assert.ok(preEnableSync.manifestTicketIds?.includes("05"));
    assert.ok(preEnableSync.manifestTicketIds?.includes("09"));

    const ticket05Alpha = await readFile(ticket05Path, "utf8");
    await writeFile(
      ticket05Path,
      ticket05Alpha.replace("BODY_ALPHA_PRE_ENABLE", "BODY_BETA_PRE_ENABLE"),
      "utf8",
    );
    const betaStatusRes = await ticketsSdk.updateTicketStatus({
      ticketIds: ["05"],
      status: "in_progress",
    });
    assert.equal(betaStatusRes.items[0]?.fileState, "written");
    assert.equal(betaStatusRes.items[0]?.historyState, "recorded");
    assert.equal(betaStatusRes.items[0]?.statusBefore, "open");
    assert.equal(betaStatusRes.items[0]?.statusAfter, "in_progress");
    assert.equal("beforeStatus" in (betaStatusRes.items[0] ?? {}), false);
    assert.equal(betaStatusRes.archiveStatus, undefined);

    const local05HistoryRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "history", "--ticket", "05", "--include-content"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(local05HistoryRes.exitCode, 0, local05HistoryRes.stderr);
    assert.ok(local05HistoryRes.stdout.includes("BODY_ALPHA_PRE_ENABLE"));
    assert.ok(local05HistoryRes.stdout.includes("BODY_BETA_PRE_ENABLE"));
    const local05History = parseCliDataEnvelope(
      local05HistoryRes.stdout,
      "local 05 history",
      (raw) => asObjectRecord(raw, "local 05 history"),
    );
    assert.ok(Array.isArray(local05History.items));
    assert.ok(local05History.items.length >= 2);
    for (let i = 0; i < local05History.items.length; i += 1) {
      const curr = asObjectRecord(local05History.items[i], "05 hist item");
      assert.equal(curr.archiveMode, "local_only");
      assert.equal("observationId" in curr, false);
      if (i > 0) {
        const prev = asObjectRecord(
          local05History.items[i - 1],
          "05 hist prev",
        );
        assert.ok(
          Date.parse(String(prev.observedAt)) >=
            Date.parse(String(curr.observedAt)),
          "Expected local tickets history ordered descending by observedAt",
        );
      }
    }

    // Confirm pure local ticket work never started the daemon or created star.sqlite.
    assert.equal((await sdk.getDaemonStatus()).running, false);
    assert.equal(existsSync(path.join(nodeCtx.stateDir, "star.sqlite")), false);
    assert.equal(existsSync(path.join(nodeCtx.stateDir, "config.json")), false);

    await runGitCommand(ticketsRepoDir, ["add", "."]);
    await runGitCommand(ticketsRepoDir, [
      "commit",
      "-m",
      "chore: commit local ticket graph pre-enable state",
    ]);

    // 2. Non-interactive setup (cold save without starting daemon) -> startDaemon -> verify catalog.
    const coldSetupRes = await runCliSubprocess(
      starBinPath,
      [
        "setup",
        "--node-name",
        nodeCtx.nodeId,
        "--hub-url",
        hubA.baseUrl,
        "--token-stdin",
      ],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubA.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(coldSetupRes.exitCode, 0, coldSetupRes.stderr);
    assert.equal(coldSetupRes.stdout.includes(hubA.ingestToken), false);
    const setupData = parseCliDataEnvelope(
      coldSetupRes.stdout,
      "cold star setup",
      (raw) => {
        const obj = asObjectRecord(raw, "cold star setup");
        return {
          saved: obj.saved,
          daemonRunning: obj.daemonRunning,
          archiveMode: obj.archiveMode,
          archiveHubUrl: obj.archiveHubUrl,
        };
      },
    );
    assert.equal(setupData.saved, true);
    assert.equal(setupData.daemonRunning, false);
    assert.equal(setupData.archiveMode, "hub");
    assert.equal(setupData.archiveHubUrl, hubA.baseUrl);
    assert.equal(existsSync(path.join(nodeCtx.stateDir, "star.sqlite")), false);

    const startedSdk = await sdk.startDaemon();
    assert.equal(startedSdk.running, true);
    assert.equal(startedSdk.nodeId, nodeCtx.nodeId);
    assert.equal(startedSdk.config.archiveHubUrl, hubA.baseUrl);
    daemonPid = startedSdk.pid;
    assert.ok(daemonPid !== undefined);

    // Ticket 26 Step 2: Enable reporting, update ticket 05 to Version Gamma, and run explicit sync.
    const ticket05Beta = await readFile(ticket05Path, "utf8");
    await writeFile(
      ticket05Path,
      ticket05Beta.replace("BODY_BETA_PRE_ENABLE", "BODY_GAMMA_POST_ENABLE"),
      "utf8",
    );
    const gammaStatusRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "status", "05", "--status", "review"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(gammaStatusRes.exitCode, 0, gammaStatusRes.stderr);
    const gammaStatus = parseCliDataEnvelope(
      gammaStatusRes.stdout,
      "star tickets status 05 gamma",
      (raw) => {
        const obj = asObjectRecord(raw, "gamma status");
        const archive = asObjectRecord(
          obj.archiveStatus,
          "gamma archiveStatus",
        );
        return {
          archiveMode: String(archive.archiveMode),
          queued: Boolean(archive.queued),
        };
      },
    );
    assert.equal(gammaStatus.archiveMode, "hub");
    assert.equal(gammaStatus.queued, true);

    const syncRes = await runCliSubprocess(starBinPath, ["tickets", "sync"], {
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });
    assert.equal(syncRes.exitCode, 0, syncRes.stderr);
    const synced = parseCliDataEnvelope(
      syncRes.stdout,
      "star tickets sync",
      (raw) => {
        const obj = asObjectRecord(raw, "tickets sync");
        const archive = asObjectRecord(obj.archiveStatus, "sync archiveStatus");
        return {
          completeness: String(obj.completeness),
          manifestTicketIds: Array.isArray(obj.manifestTicketIds)
            ? obj.manifestTicketIds.map(String)
            : [],
          archiveMode: String(archive.archiveMode),
          queued: Boolean(archive.queued),
        };
      },
    );
    assert.equal(synced.completeness, "complete");
    assert.ok(synced.manifestTicketIds.includes("05"));
    assert.ok(synced.manifestTicketIds.includes("09"));
    assert.equal(synced.archiveMode, "hub");
    assert.equal(synced.queued, true);

    // Post-enable reuse-only init (copy issues/ without config) must record partial_write on Hub A
    // rather than scanning existing tickets or claiming an empty manifest.
    const hubReuseOnlyDir = path.join(nodeCtx.rootDir, "hub-reuse-only");
    await cp(issuesDir, path.join(hubReuseOnlyDir, "issues"), {
      recursive: true,
    });
    const hubReuseInitRes = await runCliSubprocess(
      starBinPath,
      [
        "tickets",
        "init",
        "--tickets-dir",
        "issues",
        "--completed-status",
        "resolved",
      ],
      { cwd: hubReuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(hubReuseInitRes.exitCode, 0, hubReuseInitRes.stderr);
    const hubReusedGraph = parseCliDataEnvelope(
      hubReuseInitRes.stdout,
      "hub-enabled reuse-only init",
      (raw) => {
        const obj = asObjectRecord(raw, "hub-enabled reuse-only init");
        const archive = asObjectRecord(
          obj.archiveStatus,
          "hub-enabled reuse init archiveStatus",
        );
        return {
          ticketGraphId: String(obj.ticketGraphId),
          historyRecorded: Boolean(obj.historyRecorded),
          archiveMode: String(archive.archiveMode),
          queued: Boolean(archive.queued),
        };
      },
    );
    const hubReusedGraphId = hubReusedGraph.ticketGraphId;
    assert.notEqual(hubReusedGraphId, ticketGraphId);
    assert.equal(hubReusedGraph.historyRecorded, true);
    assert.equal(hubReusedGraph.archiveMode, "hub");
    assert.equal(hubReusedGraph.queued, true);
    const hubReuseLocalHistRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "history", "--graph", hubReusedGraphId],
      { cwd: hubReuseOnlyDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(hubReuseLocalHistRes.exitCode, 0, hubReuseLocalHistRes.stderr);
    const hubReuseLocalHist = parseCliDataEnvelope(
      hubReuseLocalHistRes.stdout,
      "hub-enabled reuse local history",
      (raw) => asObjectRecord(raw, "hub-enabled reuse local history"),
    );
    assert.ok(
      Array.isArray(hubReuseLocalHist.items) &&
        hubReuseLocalHist.items.length === 1,
    );
    const hubReuseLocalObs = asObjectRecord(
      hubReuseLocalHist.items[0],
      "hub-enabled reuse local obs",
    );
    assert.equal(hubReuseLocalObs.operation, "init");
    assert.equal(hubReuseLocalObs.completeness, "partial");
    assert.deepStrictEqual(hubReuseLocalObs.items, []);
    assert.equal(
      asObjectRecord(hubReuseLocalObs.details, "hub-enabled reuse details")
        .manifestTicketIds,
      undefined,
    );
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    await runGitCommand(ticketsRepoDir, ["add", "."]);
    await runGitCommand(ticketsRepoDir, [
      "commit",
      "-m",
      "chore: commit ticket 05 version gamma",
    ]);
    const ticketsRepoHeadSha = await runGitCommand(ticketsRepoDir, [
      "rev-parse",
      "HEAD",
    ]);

    // Cold running daemon with no full catalog snapshot: `doctor --no-refresh` reports unknown (ok: false).
    const coldRunningDoctorRes = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(coldRunningDoctorRes.exitCode, 0, coldRunningDoctorRes.stderr);
    const coldRunningDoctor = parseDoctorOutput(coldRunningDoctorRes.stdout);
    assert.equal(coldRunningDoctor.daemonRunning, true);
    assert.equal(coldRunningDoctor.snapshotAvailable, false);
    assert.equal(coldRunningDoctor.snapshotStatus, "missing_cold_cache");
    assert.equal(coldRunningDoctor.overallStatus, "unknown");
    assert.equal(coldRunningDoctor.ok, false);

    // Scoped `models --harness mcode` returns only mcode and must not populate a full repo snapshot.
    const scopedModelsRes = await runCliSubprocess(
      starBinPath,
      ["models", "--harness", "mcode"],
      { cwd: nodeCtx.repoDir, env: scopedProbeEnv, redactSecrets: secrets },
    );
    assert.equal(scopedModelsRes.exitCode, 0, scopedModelsRes.stderr);
    const scopedModelsData = parseModelsOutput(scopedModelsRes.stdout);
    assert.deepStrictEqual(
      scopedModelsData.harnesses.map((h) => h.harness),
      ["mcode"],
    );
    assert.ok(
      scopedModelsData.models.every((m) => m.harness === "mcode") &&
        scopedModelsData.models.some((m) => m.model === FAKE_ACP_MODEL),
    );

    const postScopedDoctorRes = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh"],
      { cwd: nodeCtx.repoDir, env: scopedProbeEnv, redactSecrets: secrets },
    );
    assert.equal(postScopedDoctorRes.exitCode, 0, postScopedDoctorRes.stderr);
    const postScopedDoctor = parseDoctorOutput(postScopedDoctorRes.stdout);
    assert.equal(postScopedDoctor.snapshotAvailable, false);
    assert.equal(postScopedDoctor.overallStatus, "unknown");
    assert.equal(postScopedDoctor.ok, false);

    const doctorRes = await runCliSubprocess(starBinPath, ["doctor"], {
      cwd: nodeCtx.repoDir,
      env: scopedProbeEnv,
      redactSecrets: secrets,
    });
    assert.equal(doctorRes.exitCode, 0, doctorRes.stderr);
    const doctorData = parseDoctorOutput(doctorRes.stdout);
    assert.equal(doctorData.ok, true);
    assert.equal(doctorData.overallStatus, "degraded");
    assert.equal(doctorData.snapshotAvailable, true);
    assert.equal(doctorData.snapshotStatus, "live");
    assert.equal(doctorData.harnessesSummary?.readyCount, 2);
    assert.equal(doctorData.harnessesSummary?.canDispatch, true);
    assert.equal(
      existsSync(agyProbeLogPath),
      true,
      "Full doctor refresh must probe agy alongside mcode",
    );
    assert.ok(doctorData.diagnostics !== undefined);
    daemonPid = doctorData.diagnostics.pid;
    assert.equal(doctorData.diagnostics.nodeId, nodeCtx.nodeId);
    assert.equal(doctorData.diagnostics.outbox.configuredHubUrl, hubA.baseUrl);
    const mcodeHealth = doctorData.diagnostics.harnesses.find(
      (item) => item.harness === "mcode",
    );
    assert.equal(mcodeHealth?.status, "ready");
    assert.equal(mcodeHealth?.version, FAKE_ACP_HARNESS_VERSION);

    // Refreshing one harness updates only that harness and keeps the full snapshot valid.
    await rm(agyProbeLogPath, { force: true });
    const scopedRefreshRes = await runCliSubprocess(
      starBinPath,
      ["models", "--harness", "mcode", "--refresh"],
      { cwd: nodeCtx.repoDir, env: scopedProbeEnv, redactSecrets: secrets },
    );
    assert.equal(scopedRefreshRes.exitCode, 0, scopedRefreshRes.stderr);
    const scopedRefreshData = parseModelsOutput(scopedRefreshRes.stdout);
    assert.deepStrictEqual(
      scopedRefreshData.harnesses.map((h) => h.harness),
      ["mcode"],
    );
    const postScopedRefreshLog = existsSync(agyProbeLogPath)
      ? await readFile(agyProbeLogPath, "utf8")
      : "";
    assert.equal(
      postScopedRefreshLog
        .split("\n")
        .filter(Boolean)
        .some((line) => line.includes("acp") || line.includes("--version")),
      false,
      `star models --harness mcode --refresh must not probe agy catalog, saw: ${postScopedRefreshLog}`,
    );
    const passiveAfterScopedRefresh = parseDoctorOutput(
      (
        await runCliSubprocess(starBinPath, ["doctor", "--no-refresh"], {
          cwd: nodeCtx.repoDir,
          env: scopedProbeEnv,
          redactSecrets: secrets,
        })
      ).stdout,
    );
    assert.equal(passiveAfterScopedRefresh.overallStatus, "degraded");
    assert.equal(passiveAfterScopedRefresh.ok, true);
    assert.equal(passiveAfterScopedRefresh.snapshotAvailable, true);
    assert.equal(passiveAfterScopedRefresh.snapshotStatus, "cached");
    assert.deepStrictEqual(
      (passiveAfterScopedRefresh.diagnostics?.harnesses ?? [])
        .map((h) => h.harness)
        .toSorted(),
      ["agy", "codex", "mcode", "opencode"],
    );
    assert.equal(passiveAfterScopedRefresh.harnessesSummary?.readyCount, 2);

    const modelsRes = await runCliSubprocess(
      starBinPath,
      ["models", "--refresh"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(modelsRes.exitCode, 0, modelsRes.stderr);
    const modelsData = parseModelsOutput(modelsRes.stdout);
    assert.equal(modelsData.archiveMode, "hub");
    assert.equal(modelsData.archiveHubUrl, hubA.baseUrl);
    assert.ok(
      modelsData.models.some(
        (m) =>
          m.harness === "mcode" &&
          m.model === FAKE_ACP_MODEL &&
          m.provider === FAKE_ACP_PROVIDER,
      ),
    );

    // 3. Cross-terminal destination conflict degrades cleanly to local_only with archiveNotice (`queued: false`).
    const conflictEnv = {
      ...nodeCtx.starEnv,
      STAR_HUB_INGEST_URL: hubB.baseUrl,
      STAR_HUB_INGEST_TOKEN: hubB.ingestToken,
    };
    const conflictCli = await runCliSubprocess(
      starBinPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "worktree",
        "--cwd",
        nodeCtx.repoDir,
      ],
      { cwd: nodeCtx.repoDir, env: conflictEnv, redactSecrets: secrets },
    );
    assert.equal(conflictCli.exitCode, 0, conflictCli.stderr);
    const conflictCliData = parseCliDataEnvelope(
      conflictCli.stdout,
      "conflict degraded create",
      (raw) => {
        const obj = asObjectRecord(raw, "conflict degraded create");
        const notice = asObjectRecord(obj.archiveNotice, "archiveNotice");
        return {
          sessionId: String(obj.sessionId),
          archiveMode: String(obj.archiveMode),
          noticeCode: String(notice.code),
          noticeQueued: Boolean(notice.queued),
        };
      },
    );
    assert.equal(conflictCliData.archiveMode, "local_only");
    assert.equal(conflictCliData.noticeCode, "ARCHIVE_DESTINATION_CONFLICT");
    assert.equal(conflictCliData.noticeQueued, false);
    await sdk.closeSession({ sessionId: conflictCliData.sessionId });

    const conflictSdk = sdkModule.createStarClient({
      cwd: nodeCtx.repoDir,
      env: conflictEnv,
    });
    const conflictSdkCreated = await conflictSdk.createSession({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "worktree",
      cwd: nodeCtx.repoDir,
    });
    assert.equal(conflictSdkCreated.session.archiveMode, "local_only");
    assert.equal(
      conflictSdkCreated.archiveNotice?.code,
      "ARCHIVE_DESTINATION_CONFLICT",
    );
    assert.equal(conflictSdkCreated.archiveNotice?.queued, false);
    await sdk.closeSession({
      sessionId: conflictSdkCreated.session.sessionId,
    });

    // Same-terminal dual-Hub isolation: query Hub B via STAR_HUB_READ_* while persisting to Hub A,
    // including when all four STAR_HUB_INGEST_* and STAR_HUB_READ_* env vars coexist in one terminal.
    const dualHubSameTerminalEnv = {
      ...nodeCtx.starEnv,
      STAR_HUB_INGEST_URL: hubA.baseUrl,
      STAR_HUB_INGEST_TOKEN: hubA.ingestToken,
      STAR_HUB_READ_URL: hubB.baseUrl,
      STAR_HUB_READ_TOKEN: hubB.readToken,
    };
    const queryHubBInSameTerminal = await runCliSubprocess(
      starHubBinPath,
      ["sessions", "--node", nodeCtx.nodeId],
      {
        cwd: starHubInstallDir,
        env: dualHubSameTerminalEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      queryHubBInSameTerminal.exitCode,
      0,
      queryHubBInSameTerminal.stderr || queryHubBInSameTerminal.stdout,
    );
    const hubBSessionsBeforeCreate = parseCliDataEnvelope(
      queryHubBInSameTerminal.stdout,
      "same-terminal Hub B sessions before create",
      (raw) => hubSessionsResponseSchema.parse(raw),
    );
    assert.equal(hubBSessionsBeforeCreate.items.length, 0);

    const starDoctorWithReadEnv = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh"],
      {
        cwd: nodeCtx.repoDir,
        env: dualHubSameTerminalEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      starDoctorWithReadEnv.exitCode,
      0,
      starDoctorWithReadEnv.stderr,
    );
    const starDoctorDualData = parseDoctorOutput(starDoctorWithReadEnv.stdout);
    assert.equal(starDoctorDualData.ok, true);
    assert.equal(
      starDoctorDualData.diagnostics?.outbox.configuredHubUrl,
      hubA.baseUrl,
    );
    assert.equal(
      starDoctorDualData.configReport?.effective.archiveHubUrl,
      hubA.baseUrl,
    );
    assert.equal(
      "hasReadToken" in (starDoctorDualData.configReport?.callerEnv ?? {}),
      false,
    );

    // 4. Cross CLI + installed SDK workflow: CLI create & send --prompt-stdin --detach -> SDK wait & inspect, plus SDK invokeAndWait -> CLI inspect.
    const createRes = await runCliSubprocess(
      starBinPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--effort",
        "medium",
        "--workspace",
        "worktree",
        "--cwd",
        nodeCtx.repoDir,
      ],
      {
        cwd: nodeCtx.repoDir,
        env: dualHubSameTerminalEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(createRes.exitCode, 0, createRes.stderr);
    const created = parseCreateOutput(createRes.stdout);
    assert.equal(created.summaryStatus, "created");
    assert.equal(created.archiveMode, "hub");
    assert.equal(created.workspace.baseCommit, nodeCtx.originHeadSha);
    assertWorkspaceHasNoLiveGitFields(created.workspace, "star create");
    const sessionId = created.sessionId;
    const worktreePath = created.workspace.worktreePath;
    assert.ok(worktreePath !== undefined, "Expected worktreePath from create");

    const turn1Prompt =
      "  ACP turn 1 [INLINE_ATTACHMENT]\n```ts\nconst rawStdinPreserved = true;\n```\nTrailing newline preserved\n";
    const send1Res = await runCliSubprocess(
      starBinPath,
      ["send", sessionId, "--prompt-stdin", "--detach"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: turn1Prompt,
        redactSecrets: secrets,
      },
    );
    assert.equal(send1Res.exitCode, 0, send1Res.stderr);
    assertRawEnvelopeNoArchiveSync(send1Res.stdout, "star send turn 1");
    const send1 = parseSendOutput(send1Res.stdout, "star send turn 1");
    assertWorkspaceHasNoLiveGitFields(send1.workspace, "star send turn 1");
    const turn1Id = send1.turnId;

    const sdkWait1 = await sdk.waitForTurns({ ids: [turn1Id], mode: "all" });
    assertNoSessionArchiveSyncFields(sdkWait1, "sdk.waitForTurns turn 1");
    assert.equal(sdkWait1.satisfied, true);
    assert.equal(sdkWait1.turns[0]?.status, "completed");

    const openStatusRes = await runCliSubprocess(
      starBinPath,
      ["status", sessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(openStatusRes.exitCode, 0, openStatusRes.stderr);
    const openSessionStatus = parseSessionStatusOutput(
      openStatusRes.stdout,
      "star status open session",
    );
    assert.equal(openSessionStatus.session.summaryStatus, "idle");
    assert.equal(openSessionStatus.session.latestTurnStatus, "completed");
    assertWorkspaceHasNoLiveGitFields(
      openSessionStatus.session.workspace,
      "star status open session",
    );

    const turn1StatusRes = await runCliSubprocess(
      starBinPath,
      ["status", turn1Id],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(turn1StatusRes.exitCode, 0, turn1StatusRes.stderr);
    const turn1Status = parseTurnStatusOutput(
      turn1StatusRes.stdout,
      "star status turn 1",
    );
    assert.equal(turn1Status.turn.promptText, turn1Prompt);

    const openListRes = await runCliSubprocess(
      starBinPath,
      [
        "list",
        "--cwd",
        nodeCtx.repoDir,
        "--harness",
        "mcode",
        "--status",
        "idle",
      ],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(openListRes.exitCode, 0, openListRes.stderr);
    const openList = parseListOutput(openListRes.stdout, "star list open idle");
    const openListItem = openList.items.find((s) => s.sessionId === sessionId);
    assert.ok(openListItem !== undefined);
    assert.equal(openListItem.summaryStatus, "idle");
    assert.equal(openListItem.latestTurnStatus, "completed");
    assertWorkspaceHasNoLiveGitFields(openListItem.workspace, "star list open");
    assertUsageFailureEnvelope(
      await runCliSubprocess(
        starBinPath,
        ["list", "--cwd", nodeCtx.repoDir, "--status", "completed"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      ),
      "star list --status completed rejected",
    );

    const sdkStatus1 = await rootSdk.getSessionStatus({ sessionId });
    assert.equal(sdkStatus1.latestTurn?.turnId, turn1Id);
    assert.ok(sdkStatus1.toolCallsCount >= 1);
    const observedNativeId = sdkStatus1.session.observedTarget?.nativeSessionId;
    assert.ok(
      observedNativeId !== undefined &&
        observedNativeId.startsWith("native-acp-"),
      `Expected nativeSessionId starting with native-acp-, got ${String(observedNativeId)}`,
    );

    const sdkTx1 = await sdk.listTranscript({ sessionId });
    const attIndex1 = sdkTx1.items.find((i) => i.attachment !== undefined);
    assert.ok(
      attIndex1?.attachment !== undefined,
      "Expected inline attachment via SDK",
    );
    const msgIndex1 = sdkTx1.items.find((i) => i.kind === "assistant_message");
    assert.ok(msgIndex1 !== undefined);
    const entry1Detail = await sdk.getTranscriptEntry({
      entryId: msgIndex1.entryId,
      sessionId,
    });
    assert.ok(entry1Detail.contentText?.includes("Fake ACP response"));
    const sdkAtt = await sdk.getAttachment({
      attachmentId: attIndex1.attachment.attachmentId,
    });
    assert.equal(
      Buffer.compare(Buffer.from(sdkAtt.bytes), FAKE_ACP_ATTACHMENT_BYTES),
      0,
    );
    const sdkLedger1 = await sdk.listLedger({ sessionId });
    assert.ok(sdkLedger1.items.some((item) => item.turnId === turn1Id));

    const dualHubSdk = sdkModule.createStarClient({
      cwd: nodeCtx.repoDir,
      env: dualHubSameTerminalEnv,
    });
    const sdkToCli = await dualHubSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: inheritWorkDir,
      prompt: "SDK-to-CLI invoke",
    });
    assertNoSessionArchiveSyncFields(sdkToCli, "sdk.invokeAndWait");
    assertNoSessionArchiveSyncFields(sdkToCli.wait, "sdk.invokeAndWait.wait");
    assert.equal(sdkToCli.turn.status, "completed");
    assert.equal(sdkToCli.session.archiveMode, "hub");
    assert.equal(sdkToCli.session.archiveHubUrl, hubA.baseUrl);
    const sdkLogsCli = await runCliSubprocess(
      starBinPath,
      ["logs", sdkToCli.session.sessionId, "--tail", "20"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(sdkLogsCli.exitCode, 0, sdkLogsCli.stderr);
    const sdkLogsParsed = parseMilestoneLogStream(
      sdkLogsCli.stdout,
      "star logs sdkToCli",
    );
    assert.equal(sdkLogsParsed.streamSuccessCount, 1);
    const sdkCloseCli = await runCliSubprocess(
      starBinPath,
      ["close", sdkToCli.session.sessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(sdkCloseCli.exitCode, 0, sdkCloseCli.stderr);

    // 5. Safe restart -> send --prompt-stdin + wait --timeout-ms (timeout without interrupt, then latch release) -> Turn 3 gaps/tools -> worktree reclamation & local/Hub query parity!
    const configPath = path.join(nodeCtx.stateDir, "config.json");
    await writeFile(configPath, "{broken-config", "utf8");

    const corruptRestartCli = await runCliSubprocess(
      starBinPath,
      ["daemon", "restart"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(corruptRestartCli.exitCode, 1);
    assert.equal(
      isPidAlive(daemonPid),
      true,
      "Healthy daemon must stay alive when restart rejects corrupt config",
    );
    await assert.rejects(
      () => sdk.restartDaemon(),
      (err) => sdkModule.isStarClientError(err),
    );
    assert.equal(isPidAlive(daemonPid), true);

    const repairSetup = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubA.baseUrl, "--token-stdin"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubA.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(repairSetup.exitCode, 0, repairSetup.stderr);

    const restartCli = await runCliSubprocess(
      starBinPath,
      ["daemon", "restart"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(restartCli.exitCode, 0, restartCli.stderr);
    const restartedData = parseCliDataEnvelope(
      restartCli.stdout,
      "star daemon restart",
      (raw) => {
        const obj = asObjectRecord(raw, "star daemon restart");
        return {
          running: obj.running,
          pid: typeof obj.pid === "number" ? obj.pid : undefined,
        };
      },
    );
    assert.equal(restartedData.running, true);
    assert.ok(
      restartedData.pid !== undefined && restartedData.pid !== daemonPid,
    );
    assert.equal(await waitForPidExit(daemonPid, 5_000), true);
    daemonPid = restartedData.pid;

    const turn2StartedFile = path.join(nodeCtx.rootDir, "turn2-started.marker");
    const turn2LatchFile = path.join(nodeCtx.rootDir, "turn2-release.latch");
    const turn2Prompt = `ACP turn 2 [STARTED_FILE:${turn2StartedFile}] [WAIT_FOR_FILE:${turn2LatchFile}]\nResumed after restart\n`;
    const send2Res = await runCliSubprocess(
      starBinPath,
      ["send", sessionId, "--prompt-stdin", "--detach"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: turn2Prompt,
        redactSecrets: secrets,
      },
    );
    assert.equal(send2Res.exitCode, 0, send2Res.stderr);
    const send2 = parseSendOutput(send2Res.stdout, "star send turn 2");
    const turn2Id = send2.turnId;

    await waitForFileToAppear(turn2StartedFile);
    const waitTimeoutRes = await runCliSubprocess(
      starBinPath,
      ["wait", turn2Id, "--timeout-ms", "400"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(waitTimeoutRes.exitCode, 1);
    assert.equal(waitTimeoutRes.stdout, "");
    const waitTimeoutErr = parseCliFailureEnvelope(
      waitTimeoutRes.stderr,
      "star wait --timeout-ms timeout",
    );
    assert.equal(waitTimeoutErr.kind, "failure");
    assert.equal(waitTimeoutErr.variant, "unsettled");
    assert.equal(waitTimeoutErr.data.satisfied, false);
    assert.equal(waitTimeoutErr.data.timedOut, true);
    assert.deepStrictEqual(waitTimeoutErr.data.pendingTurnIds, [turn2Id]);
    assert.ok(Array.isArray(waitTimeoutErr.data.turns));
    assert.equal(
      asObjectRecord(waitTimeoutErr.data.turns[0], "timedOut turn").status,
      "running",
    );

    await writeFile(turn2LatchFile, "release\n", "utf8");
    const waitResumedRes = await runCliSubprocess(
      starBinPath,
      ["wait", turn2Id, "--timeout-ms", "15000"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(waitResumedRes.exitCode, 0, waitResumedRes.stderr);
    assertRawEnvelopeNoArchiveSync(
      waitResumedRes.stdout,
      "star wait after latch release",
    );
    const waitResumed = parseWaitOutput(
      waitResumedRes.stdout,
      "star wait after latch release",
    );
    assert.equal(waitResumed.satisfied, true);
    assert.equal(waitResumed.timedOut, false);
    assert.deepStrictEqual(waitResumed.pendingTurnIds, []);
    assert.equal(waitResumed.turns[0]?.status, "completed");

    const turn3Prompt = "ACP turn 3 [CONTROLLED_GAP] [TOOL_DETAILS_GAP]\n";
    const send3Res = await runCliSubprocess(
      starBinPath,
      ["send", sessionId, "--prompt-stdin"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: turn3Prompt,
        redactSecrets: secrets,
      },
    );
    assert.equal(send3Res.exitCode, 0, send3Res.stderr);
    assertRawEnvelopeNoArchiveSync(send3Res.stdout, "star send turn 3");
    const send3 = parseSendOutput(send3Res.stdout, "star send turn 3");
    assert.equal(send3.status, "completed");
    assertWorkspaceHasNoLiveGitFields(send3.workspace, "star send turn 3");
    const turn3Id = send3.turnId;

    const statusRes = await runCliSubprocess(
      starBinPath,
      ["status", sessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(statusRes.exitCode, 0, statusRes.stderr);
    const sessionStatus = parseSessionStatusOutput(
      statusRes.stdout,
      "star status after turn 3",
    );
    assert.equal(sessionStatus.session.turnCount, 3);
    assert.equal(sessionStatus.session.summaryStatus, "idle");
    assert.equal(sessionStatus.session.latestTurnStatus, "completed");
    assert.ok(sessionStatus.toolCallsCount >= 5);
    assert.ok(sessionStatus.transcriptGapsCount >= 1);
    assert.equal(
      sessionStatus.session.observedTarget?.nativeSessionId,
      observedNativeId,
    );
    assert.equal(
      sessionStatus.latestTurn?.observedTarget?.nativeSessionId,
      observedNativeId,
    );

    // Confirm fake ACP session/resume preserved prior turn memory under the new daemon process.
    const txAfterRestart = await sdk.listTranscript({
      sessionId,
      limit: 100,
    });
    const turn2AssistantIdx = txAfterRestart.items.find(
      (i) => i.turnId === turn2Id && i.kind === "assistant_message",
    );
    assert.ok(turn2AssistantIdx !== undefined);
    const turn2AssistantDetail = await sdk.getTranscriptEntry({
      entryId: turn2AssistantIdx.entryId,
      sessionId,
    });
    assert.ok(
      turn2AssistantDetail.contentText?.includes(`[resumed:1:${turn1Prompt}]`),
      `Expected resumed native history in Turn 2 response, got: ${String(turn2AssistantDetail.contentText)}`,
    );

    const logsRes = await runCliSubprocess(
      starBinPath,
      ["logs", sessionId, "--tail", "40"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(logsRes.exitCode, 0, logsRes.stderr);
    const parsedLogsStream = parseMilestoneLogStream(
      logsRes.stdout,
      "star logs tail 40",
    );
    assert.equal(parsedLogsStream.streamSuccessCount, 1);
    const milestoneKinds = new Set(
      parsedLogsStream.events.map((item) => item.kind),
    );
    assert.ok(milestoneKinds.has("turn.accepted"));
    assert.ok(milestoneKinds.has("tool.started"));
    assert.ok(milestoneKinds.has("tool.ended"));
    assert.ok(milestoneKinds.has("transcript.gap_detected"));

    const worktreeLog = await readFile(
      path.join(worktreePath, "fake-worktree.log"),
      "utf8",
    );
    assert.ok(worktreeLog.includes(turn1Prompt));
    assert.ok(worktreeLog.includes(turn2Prompt));
    assert.ok(worktreeLog.includes(turn3Prompt));

    // Derived worktree reclamation via `star invoke --prompt-stdin`:
    // (a) commit already protected by a local branch -> preservedGitRef = refs/heads/...
    const wtBranchPrompt = "Worktree branch-protected task\nLine 2\n";
    const wtBranchInvokeRes = await runCliSubprocess(
      starBinPath,
      [
        "invoke",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "worktree",
        "--cwd",
        nodeCtx.repoDir,
        "--prompt-stdin",
      ],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: wtBranchPrompt,
        redactSecrets: secrets,
      },
    );
    assert.equal(wtBranchInvokeRes.exitCode, 0, wtBranchInvokeRes.stderr);
    assertRawEnvelopeNoArchiveSync(
      wtBranchInvokeRes.stdout,
      "invoke branch worktree",
    );
    const wtBranchInvoke = parseCliDataEnvelope(
      wtBranchInvokeRes.stdout,
      "invoke branch worktree",
      (raw) => {
        const obj = asObjectRecord(raw, "invoke branch worktree");
        return {
          sessionId: String(obj.sessionId),
          workspace: asObjectRecord(obj.workspace, "invoke branch workspace"),
        };
      },
    );
    assertWorkspaceHasNoLiveGitFields(
      wtBranchInvoke.workspace,
      "invoke branch worktree",
    );
    const wtBranchSessionId = wtBranchInvoke.sessionId;
    const wtBranchPath = String(wtBranchInvoke.workspace.worktreePath);
    await runGitCommand(wtBranchPath, ["checkout", "-B", "wt-protected-test"]);
    await runGitCommand(wtBranchPath, ["add", "fake-worktree.log"]);
    await runGitCommand(wtBranchPath, [
      "commit",
      "-m",
      "test: branch-protected worktree commit",
    ]);
    const wtBranchCommitSha = await runGitCommand(wtBranchPath, [
      "rev-parse",
      "HEAD",
    ]);
    const wtBranchCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", wtBranchSessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(wtBranchCloseRes.exitCode, 0, wtBranchCloseRes.stderr);
    const wtBranchClosed = parseCloseOutput(
      wtBranchCloseRes.stdout,
      "close branch-protected worktree",
    );
    assert.equal(wtBranchClosed.worktreeRetained, false);
    assert.equal(existsSync(wtBranchPath), false);
    assert.equal(wtBranchClosed.reclamation?.commitHash, wtBranchCommitSha);
    assert.equal(
      wtBranchClosed.reclamation?.preservedGitRef,
      "refs/heads/wt-protected-test",
    );
    assertWorkspaceHasNoLiveGitFields(
      wtBranchClosed.session.workspace,
      "close branch-protected worktree",
    );

    // (b) detached HEAD commit not reachable from any refs/heads/* -> preservedGitRef = refs/star/sessions/<id>
    const wtDetachedInvokeRes = await runCliSubprocess(
      starBinPath,
      [
        "invoke",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "worktree",
        "--cwd",
        nodeCtx.repoDir,
        "--prompt-stdin",
      ],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: "Worktree detached-commit task\n",
        redactSecrets: secrets,
      },
    );
    assert.equal(wtDetachedInvokeRes.exitCode, 0, wtDetachedInvokeRes.stderr);
    const wtDetachedInvoke = parseCliDataEnvelope(
      wtDetachedInvokeRes.stdout,
      "invoke detached worktree",
      (raw) => {
        const obj = asObjectRecord(raw, "invoke detached worktree");
        return {
          sessionId: String(obj.sessionId),
          workspace: asObjectRecord(obj.workspace, "invoke detached workspace"),
        };
      },
    );
    const wtDetachedSessionId = wtDetachedInvoke.sessionId;
    const wtDetachedPath = String(wtDetachedInvoke.workspace.worktreePath);
    await runGitCommand(wtDetachedPath, ["add", "fake-worktree.log"]);
    await runGitCommand(wtDetachedPath, [
      "commit",
      "-m",
      "test: detached worktree commit",
    ]);
    const wtDetachedCommitSha = await runGitCommand(wtDetachedPath, [
      "rev-parse",
      "HEAD",
    ]);
    const wtDetachedCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", wtDetachedSessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(wtDetachedCloseRes.exitCode, 0, wtDetachedCloseRes.stderr);
    const wtDetachedClosed = parseCloseOutput(
      wtDetachedCloseRes.stdout,
      "close detached worktree",
    );
    assert.equal(wtDetachedClosed.worktreeRetained, false);
    assert.equal(existsSync(wtDetachedPath), false);
    assert.equal(wtDetachedClosed.reclamation?.commitHash, wtDetachedCommitSha);
    assert.equal(
      wtDetachedClosed.reclamation?.preservedGitRef,
      `refs/star/sessions/${wtDetachedSessionId}`,
    );
    assert.equal(
      await runGitCommand(nodeCtx.repoDir, [
        "rev-parse",
        `refs/star/sessions/${wtDetachedSessionId}`,
      ]),
      wtDetachedCommitSha,
    );

    // Wait settlement (exit 0, satisfied: true) is distinct from turn execution success (status: "failed").
    const failedInvokeRes = await runCliSubprocess(
      starBinPath,
      [
        "invoke",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "inherit",
        "--cwd",
        inheritWorkDir,
        "--detach",
        "--prompt-stdin",
      ],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stdin: "Expected failure turn [FAIL_TURN]\n",
        redactSecrets: secrets,
      },
    );
    assert.equal(failedInvokeRes.exitCode, 0, failedInvokeRes.stderr);
    const failedInvoke = parseSendOutput(
      failedInvokeRes.stdout,
      "invoke failed turn",
    );
    const failedSessionId = failedInvoke.sessionId;
    const failedTurnId = failedInvoke.turnId;
    const failedWaitRes = await runCliSubprocess(
      starBinPath,
      ["wait", failedTurnId, "--timeout-ms", "15000"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(failedWaitRes.exitCode, 0, failedWaitRes.stderr);
    const failedWait = parseWaitOutput(
      failedWaitRes.stdout,
      "star wait failed turn settles cleanly",
    );
    assert.equal(failedWait.satisfied, true);
    assert.equal(failedWait.turns[0]?.status, "failed");
    const closeFailedRes = await runCliSubprocess(
      starBinPath,
      ["close", failedSessionId],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(closeFailedRes.exitCode, 0, closeFailedRes.stderr);

    await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);

    const closeRes = await runCliSubprocess(
      starBinPath,
      ["close", sessionId, "--keep-worktree"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(closeRes.exitCode, 0, closeRes.stderr);
    const closedData = parseCloseOutput(closeRes.stdout, "star close");
    assert.equal(closedData.worktreeRetained, true);

    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      sessionIds: [
        sessionId,
        sdkToCli.session.sessionId,
        wtBranchSessionId,
        wtDetachedSessionId,
        failedSessionId,
      ],
      redactSecrets: secrets,
    });

    // Full local vs Hub query parity for the same sessionId & turnIds after archive confirmation:
    const runStarData = async <T>(
      args: readonly string[],
      label: string,
      parser: (raw: unknown) => T,
    ): Promise<T> => {
      const result = await runCliSubprocess(starBinPath, args, {
        cwd: nodeCtx!.repoDir,
        env: nodeCtx!.starEnv,
        redactSecrets: secrets,
      });
      assert.equal(
        result.exitCode,
        0,
        `star ${label} failed: ${result.stderr || result.stdout}`,
      );
      return parseCliDataEnvelope(result.stdout, `star ${label}`, parser);
    };

    const localClosedList = await collectAllPages({
      label: "local star list --status closed",
      fetchPage: (cursor) =>
        runStarData(
          [
            "list",
            "--cwd",
            nodeCtx!.repoDir,
            "--status",
            "closed",
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "list closed page",
          (raw) => sessionListResponseSchema.parse(raw),
        ),
    });
    assert.ok(localClosedList.pages.length >= 2);
    assert.ok(localClosedList.items.some((s) => s.sessionId === sessionId));
    assert.ok(
      localClosedList.items.some((s) => s.sessionId === wtDetachedSessionId),
    );
    for (const s of localClosedList.items) {
      assert.equal(s.summaryStatus, "closed");
      if (
        s.sessionId === conflictCliData.sessionId ||
        s.sessionId === conflictSdkCreated.session.sessionId
      ) {
        assert.equal(s.turnCount, 0);
        assert.equal(s.latestTurnStatus, undefined);
      } else {
        assert.equal(s.latestTurnStatus, "completed");
      }
      assertWorkspaceHasNoLiveGitFields(
        s.workspace,
        `star list ${s.sessionId}`,
      );
    }

    const localTurnsAll = await collectAllPages({
      label: "local star turns",
      fetchPage: (cursor) =>
        runStarData(
          [
            "turns",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "turns page",
          (raw) => turnsPageResponseSchema.parse(raw),
        ),
    });
    assert.equal(localTurnsAll.pages.length, 2);
    assert.deepStrictEqual(
      localTurnsAll.items.map((t) => t.turnSeq),
      [1, 2, 3],
    );
    assert.equal(
      localTurnsAll.items.every(
        (t) =>
          !("promptText" in t) &&
          !("resultText" in t) &&
          t.hasPromptText &&
          t.hasResultText,
      ),
      true,
    );

    const hubTurnsAll = await collectAllPages({
      label: "hub star-hub turns",
      fetchPage: (cursor) =>
        runStarHub(
          hubA!,
          [
            "turns",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "turns page",
          (raw) => turnsPageResponseSchema.parse(raw),
        ),
    });
    assert.equal(hubTurnsAll.pages.length, 2);
    assert.deepStrictEqual(hubTurnsAll.items, localTurnsAll.items);

    const localToolsAll = await collectAllPages({
      label: "local star tools",
      fetchPage: (cursor) =>
        runStarData(
          [
            "tools",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "tools page",
          (raw) => toolsPageResponseSchema.parse(raw),
        ),
    });
    assert.ok(localToolsAll.pages.length >= 3);
    assert.ok(localToolsAll.items.length >= 5);
    const hubToolsAll = await collectAllPages({
      label: "hub star-hub tools",
      fetchPage: (cursor) =>
        runStarHub(
          hubA!,
          [
            "tools",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "tools page",
          (raw) => toolsPageResponseSchema.parse(raw),
        ),
    });
    assert.deepStrictEqual(
      hubToolsAll.items.map((tc) => ({
        toolCallId: tc.toolCallId,
        turnId: tc.turnId,
        parentToolCallId: tc.parentToolCallId,
        childToolCallIds: tc.childToolCallIds,
        status: tc.status,
        completeness: tc.completeness,
      })),
      localToolsAll.items.map((tc) => ({
        toolCallId: tc.toolCallId,
        turnId: tc.turnId,
        parentToolCallId: tc.parentToolCallId,
        childToolCallIds: tc.childToolCallIds,
        status: tc.status,
        completeness: tc.completeness,
      })),
    );

    const tcTurn1 = localToolsAll.items.find((tc) => tc.turnId === turn1Id);
    const tcTurn3Parent = localToolsAll.items.find(
      (tc) => tc.turnId === turn3Id && tc.childToolCallIds.length > 0,
    );
    const tcTurn3Child = localToolsAll.items.find(
      (tc) => tc.turnId === turn3Id && tc.parentToolCallId !== undefined,
    );
    const tcTurn3Unlinked = localToolsAll.items.find(
      (tc) => tc.turnId === turn3Id && tc.toolCallId.endsWith("-unlinked"),
    );
    assert.ok(tcTurn1 !== undefined);
    assert.ok(tcTurn3Parent !== undefined);
    assert.ok(tcTurn3Child !== undefined);
    assert.ok(tcTurn3Unlinked !== undefined);

    const localTc1Detail = parseToolDetailOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["tool", turn1Id, tcTurn1.toolCallId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local star tool turn1",
    );
    const hubTc1Detail = await runStarHub(
      hubA,
      ["tool", turn1Id, tcTurn1.toolCallId],
      "hub star-hub tool turn1",
      (raw) => toolCallDetailResponseSchema.parse(raw),
    );
    assert.equal(localTc1Detail.input.state, "present");
    assert.equal(localTc1Detail.output.state, "present");
    assert.equal(localTc1Detail.result.hasKnownGap, false);
    assert.ok(localTc1Detail.transcriptEntryIds.length >= 2);
    assert.equal(hubTc1Detail.input.state, "present");
    assert.equal(hubTc1Detail.output.state, "present");
    assert.deepStrictEqual(
      hubTc1Detail.transcriptEntryIds,
      localTc1Detail.transcriptEntryIds,
    );

    const localTc3ChildDetail = parseToolDetailOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["tool", turn3Id, tcTurn3Child.toolCallId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local star tool turn3 child",
    );
    const hubTc3ChildDetail = await runStarHub(
      hubA,
      ["tool", turn3Id, tcTurn3Child.toolCallId],
      "hub star-hub tool turn3 child",
      (raw) => toolCallDetailResponseSchema.parse(raw),
    );
    assert.equal(localTc3ChildDetail.output.state, "truncated");
    assert.equal(localTc3ChildDetail.result.hasTruncation, true);
    assert.equal(hubTc3ChildDetail.output.state, "truncated");
    assert.equal(hubTc3ChildDetail.result.hasTruncation, true);

    const localTc3UnlinkedDetail = parseToolDetailOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["tool", sessionId, tcTurn3Unlinked.toolCallId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local star tool turn3 unlinked",
    );
    const hubTc3UnlinkedDetail = await runStarHub(
      hubA,
      ["tool", sessionId, tcTurn3Unlinked.toolCallId],
      "hub star-hub tool turn3 unlinked",
      (raw) => toolCallDetailResponseSchema.parse(raw),
    );
    assert.equal(localTc3UnlinkedDetail.input.state, "present");
    assert.equal(localTc3UnlinkedDetail.output.state, "unlinked");
    assert.equal(hubTc3UnlinkedDetail.input.state, "present");
    assert.equal(hubTc3UnlinkedDetail.output.state, "unlinked");

    for (const mismatchResult of [
      await runCliSubprocess(
        starBinPath,
        ["tool", turn1Id, tcTurn3Child.toolCallId],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      ),
      await runCliSubprocess(
        starHubBinPath,
        [
          "tool",
          turn1Id,
          tcTurn3Child.toolCallId,
          "--hub-url",
          hubA.baseUrl,
          "--token",
          hubA.readToken,
        ],
        {
          cwd: starHubInstallDir,
          env: nodeCtx.starHubEnv,
          redactSecrets: secrets,
        },
      ),
    ]) {
      assert.equal(mismatchResult.exitCode, 1);
      const mismatchErr = parseCliFailureEnvelope(
        mismatchResult.stderr,
        "tool turn mismatch",
      );
      assert.equal(mismatchErr.variant, "conflict");
      assert.equal(mismatchErr.data.code, "TOOL_CALL_TURN_MISMATCH");
    }

    const localLedgerAll = await collectAllPages({
      label: "local star ledger",
      fetchPage: (cursor) =>
        runStarData(
          [
            "ledger",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "ledger page",
          (raw) => ledgerPageResponseSchema.parse(raw),
        ),
    });
    assert.equal(localLedgerAll.pages.length, 2);
    assert.equal(localLedgerAll.items.length, 3);
    const hubLedgerAll = await collectAllPages({
      label: "hub star-hub ledger",
      fetchPage: (cursor) =>
        runStarHub(
          hubA!,
          [
            "ledger",
            sessionId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "ledger page",
          (raw) => ledgerPageResponseSchema.parse(raw),
        ),
    });
    assert.equal(hubLedgerAll.pages.length, 2);
    assert.deepStrictEqual(
      hubLedgerAll.items.map((l) => l.ledgerId),
      localLedgerAll.items.map((l) => l.ledgerId),
    );
    const localTurn1Ledger = parseLedgerPageOutput(
      (
        await runCliSubprocess(starBinPath, ["ledger", turn1Id], {
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        })
      ).stdout,
      "local star ledger turn1",
    );
    const hubTurn1Ledger = await runStarHub(
      hubA,
      ["ledger", turn1Id],
      "hub star-hub ledger turn1",
      (raw) => ledgerPageResponseSchema.parse(raw),
    );
    assert.equal(localTurn1Ledger.items.length, 1);
    assert.equal(localTurn1Ledger.items[0]?.turnId, turn1Id);
    assert.deepStrictEqual(
      hubTurn1Ledger.items.map((l) => l.ledgerId),
      localTurn1Ledger.items.map((l) => l.ledgerId),
    );

    const localTranscriptAll = await collectAllPages({
      label: "local star transcript",
      fetchPage: (cursor) =>
        runStarData(
          [
            "transcript",
            sessionId,
            "--limit",
            "3",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "transcript page",
          (raw) => transcriptPageResponseSchema.parse(raw),
        ),
    });
    assert.ok(localTranscriptAll.pages.length >= 2);
    assert.equal(
      localTranscriptAll.items.every(
        (item) => !("contentText" in item) && !("nativePayload" in item),
      ),
      true,
    );
    const hubTranscriptAll = await collectAllPages({
      label: "hub star-hub transcript",
      fetchPage: (cursor) =>
        runStarHub(
          hubA!,
          [
            "transcript",
            sessionId,
            "--limit",
            "3",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "transcript page",
          (raw) => transcriptPageResponseSchema.parse(raw),
        ),
    });
    assert.deepStrictEqual(
      hubTranscriptAll.items.map((e) => ({
        entryId: e.entryId,
        sequence: e.sequence,
        kind: e.kind,
        completeness: e.completeness,
      })),
      localTranscriptAll.items.map((e) => ({
        entryId: e.entryId,
        sequence: e.sequence,
        kind: e.kind,
        completeness: e.completeness,
      })),
    );

    const localTurn1TranscriptFlag = parseTranscriptPageOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["transcript", sessionId, "--turn", turn1Id],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local star transcript --turn",
    );
    const hubTurn1Transcript = await runStarHub(
      hubA,
      ["transcript", turn1Id],
      "hub star-hub transcript turn1",
      (raw) => transcriptPageResponseSchema.parse(raw),
    );
    assert.deepStrictEqual(
      hubTurn1Transcript.items.map((e) => e.entryId),
      localTurn1TranscriptFlag.items.map((e) => e.entryId),
    );

    const localAssistantIdx = localTranscriptAll.items.find(
      (e) => e.kind === "assistant_message",
    );
    const localGapIdx = localTranscriptAll.items.find((e) => e.kind === "gap");
    const localAttIdx = localTranscriptAll.items.find(
      (e) => e.kind === "attachment",
    );
    assert.ok(localAssistantIdx !== undefined);
    assert.ok(localGapIdx !== undefined);
    assert.ok(localAttIdx?.attachment !== undefined);
    const localAssistantEntry = parseEntryOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["entry", localAssistantIdx.entryId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local star entry assistant",
    );
    const localGapEntry = parseEntryOutput(
      (
        await runCliSubprocess(starBinPath, ["entry", localGapIdx.entryId], {
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        })
      ).stdout,
      "local star entry gap",
    );
    assert.equal(localGapEntry.completeness, "missing_gap");
    const localAttDownloadPath = path.join(nodeCtx.rootDir, "local-att.bin");
    const localAttRes = await runCliSubprocess(
      starBinPath,
      [
        "attachment",
        localAttIdx.attachment.attachmentId,
        "--out",
        localAttDownloadPath,
      ],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localAttRes.exitCode, 0, localAttRes.stderr);
    const localAttMeta = parseAttachmentDownloadOutput(
      localAttRes.stdout,
      "local star attachment",
    );
    assert.equal(
      Buffer.compare(
        await readFile(localAttDownloadPath),
        FAKE_ACP_ATTACHMENT_BYTES,
      ),
      0,
    );
    assert.ok(localAssistantEntry.contentText?.includes("Fake ACP response"));
    assert.ok(localAttMeta.sha256.length > 0);

    // Capture local `star logs` streams across session (including session.created/session.closed),
    // turn-scoped, --tail, and --after-seq slices to compare 1:1 against `star-hub logs` after daemon stop.
    const localSessionLogsAllRes = await runCliSubprocess(
      starBinPath,
      ["logs", sessionId, "--after-seq", "0"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(
      localSessionLogsAllRes.exitCode,
      0,
      localSessionLogsAllRes.stderr,
    );
    const localSessionLogsAll = parseMilestoneLogStream(
      localSessionLogsAllRes.stdout,
      "local star logs session --after-seq 0",
    );
    assert.equal(localSessionLogsAll.streamSuccessCount, 1);
    assert.equal(localSessionLogsAll.lastKind, "streamSuccess");
    assert.ok(
      localSessionLogsAll.events.some(
        (m) => m.kind === "session.created" && m.turnId === undefined,
      ),
    );
    assert.ok(
      localSessionLogsAll.events.some(
        (m) => m.kind === "session.closed" && m.turnId === undefined,
      ),
    );

    const localTurn1LogsRes = await runCliSubprocess(
      starBinPath,
      ["logs", turn1Id, "--after-seq", "0"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localTurn1LogsRes.exitCode, 0, localTurn1LogsRes.stderr);
    const localTurn1Logs = parseMilestoneLogStream(
      localTurn1LogsRes.stdout,
      "local star logs turn1",
    );
    assert.equal(localTurn1Logs.streamSuccessCount, 1);
    assert.equal(
      localTurn1Logs.events.every((m) => m.turnId === turn1Id),
      true,
    );

    const localLogsTailRes = await runCliSubprocess(
      starBinPath,
      ["logs", sessionId, "--tail", "3"],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localLogsTailRes.exitCode, 0, localLogsTailRes.stderr);
    const localLogsTail = parseMilestoneLogStream(
      localLogsTailRes.stdout,
      "local star logs --tail 3",
    );
    assert.equal(localLogsTail.streamSuccessCount, 1);
    assert.equal(localLogsTail.events.length, 3);

    const resumeSeqBoundary = localTurn1Logs.events.at(-1)!.sequence;
    const localLogsResumeRes = await runCliSubprocess(
      starBinPath,
      ["logs", sessionId, "--after-seq", String(resumeSeqBoundary)],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localLogsResumeRes.exitCode, 0, localLogsResumeRes.stderr);
    const localLogsResume = parseMilestoneLogStream(
      localLogsResumeRes.stdout,
      "local star logs --after-seq",
    );
    assert.equal(localLogsResume.streamSuccessCount, 1);
    assert.equal(
      localLogsResume.events.every((m) => m.sequence > resumeSeqBoundary),
      true,
    );

    const queryHubBAfterConfirm = await runCliSubprocess(
      starHubBinPath,
      ["sessions", "--node", nodeCtx.nodeId],
      {
        cwd: starHubInstallDir,
        env: dualHubSameTerminalEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      queryHubBAfterConfirm.exitCode,
      0,
      queryHubBAfterConfirm.stderr || queryHubBAfterConfirm.stdout,
    );
    const hubBSessionsAfterConfirm = parseCliDataEnvelope(
      queryHubBAfterConfirm.stdout,
      "same-terminal Hub B sessions after Hub A confirm",
      (raw) => hubSessionsResponseSchema.parse(raw),
    );
    assert.equal(hubBSessionsAfterConfirm.items.length, 0);

    // 6. Local-only canary isolation: stays exportable locally and never reaches Hub A or Hub B.
    const canaryMarker = `CANARY-${randomBytes(6).toString("hex")}`;
    const localCanary = await conflictSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: inheritWorkDir,
      prompt: `local canary ${canaryMarker}`,
    });
    assert.equal(localCanary.turn.status, "completed");
    assert.equal(
      localCanary.archiveNotice?.code,
      "ARCHIVE_DESTINATION_CONFLICT",
    );
    assert.equal(localCanary.archiveNotice?.queued, false);
    const localCanaryStatus = await sdk.getSessionStatus({
      sessionId: localCanary.session.sessionId,
    });
    assert.equal(localCanaryStatus.archiveSync?.archiveMode, "local_only");
    assert.equal(localCanaryStatus.archiveSync?.state, "local_only");
    await sdk.closeSession({ sessionId: localCanary.session.sessionId });

    const localCanaryExportDir = path.join(
      nodeCtx.rootDir,
      "local-canary-export",
    );
    const localCanaryExport = await runCliSubprocess(
      starBinPath,
      [
        "export",
        "--session",
        localCanary.session.sessionId,
        "--out",
        localCanaryExportDir,
      ],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localCanaryExport.exitCode, 0, localCanaryExport.stderr);
    const canaryJsonl = await readFile(
      path.join(localCanaryExportDir, "transcript.jsonl"),
      "utf8",
    );
    assert.ok(canaryJsonl.includes(canaryMarker));

    // Ticket 26 Step 3: Prompt-only handoff, nested dispatch, 4 tickets in one turn,
    // cross-session identical toolCallId, shared worktree retention & last-release reclamation.
    const outerCreateRes = await runCliSubprocess(
      starBinPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "worktree",
        "--cwd",
        ticketsRepoDir,
        "--allow-nested-dispatch",
      ],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(outerCreateRes.exitCode, 0, outerCreateRes.stderr);
    const outerCreated = parseCliDataEnvelope(
      outerCreateRes.stdout,
      "outer allow-nested-dispatch create",
      (raw) => {
        const obj = asObjectRecord(raw, "outer create");
        const ws = asObjectRecord(obj.workspace, "outer workspace");
        return {
          sessionId: String(obj.sessionId),
          allowNestedDispatch: Boolean(obj.allowNestedDispatch),
          archiveMode: String(obj.archiveMode),
          archiveHubUrl: String(obj.archiveHubUrl),
          worktreePath: String(ws.worktreePath),
        };
      },
    );
    assert.equal(outerCreated.allowNestedDispatch, true);
    assert.equal(outerCreated.archiveMode, "hub");
    assert.equal(outerCreated.archiveHubUrl, hubA.baseUrl);
    const outerSessionId = outerCreated.sessionId;
    const outerWorktreePath = outerCreated.worktreePath;
    const sharedToolCallId = "shared-tool-call-01";

    // Pre-write sample tickets 10-13 in outerWorktreePath so outerTurn1 updates all 4 in one status call.
    const outerIssuesDir = path.join(outerWorktreePath, "issues");
    await mkdir(outerIssuesDir, { recursive: true });
    await writeFile(
      path.join(outerIssuesDir, "10.md"),
      '---\nid: "10"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 10\n\nTicket 1 of 4 updated by outerTurn1.\n',
      "utf8",
    );
    await writeFile(
      path.join(outerIssuesDir, "11.md"),
      '---\nid: "11"\nstatus: "open"\nblocked_by: ["10"]\n---\n\n# Ticket 11\n\nTicket 2 of 4 updated by outerTurn1.\n',
      "utf8",
    );
    await writeFile(
      path.join(outerIssuesDir, "12.md"),
      '---\nid: "12"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 12\n\nTicket 3 of 4 updated by outerTurn1.\n',
      "utf8",
    );
    await writeFile(
      path.join(outerIssuesDir, "13.md"),
      '---\nid: "13"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 13\n\nTicket 4 of 4 updated by outerTurn1.\n',
      "utf8",
    );
    const childTicketReadDirective = `[RUN_STAR_TICKETS:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [{ args: ["list"] }],
    })}]`;
    const childNestedProbeDirective = `[RUN_NESTED_DISPATCH:${JSON.stringify({
      cwd: outerWorktreePath,
      starHubArgs: [
        "nodes",
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.ingestToken,
      ],
      commands: [
        {
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            FAKE_ACP_MODEL,
            "--workspace",
            "inherit",
            "--cwd",
            outerWorktreePath,
          ],
        },
      ],
    })}]`;
    const childPrompt = [
      `Read-only review of ticket 09 in ${outerWorktreePath}; do not edit any tickets.`,
      `[TOOL_CALL_ID:${sharedToolCallId}]`,
      childTicketReadDirective,
      childNestedProbeDirective,
    ].join("\n");

    const outerTicketsDirective = `[RUN_STAR_TICKETS:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [
        { args: ["status", "10", "11", "12", "13", "--status", "in_progress"] },
      ],
    })}]`;
    const outerNestedDirective = `[RUN_NESTED_DISPATCH:${JSON.stringify({
      cwd: outerWorktreePath,
      starHubArgs: [
        "nodes",
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.ingestToken,
      ],
      commands: [
        {
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            FAKE_ACP_MODEL,
            "--workspace",
            "inherit",
            "--cwd",
            outerWorktreePath,
            "--detach",
            "--prompt-stdin",
          ],
          stdin: childPrompt,
        },
      ],
    })}]`;
    const outerTurn1Prompt = [
      "Handoff: move tickets 10, 11, 12, and 13 to in_progress and dispatch a read-only child review session.",
      "Context mention only: ticket 09 is unrelated and must not be modified.",
      "[INLINE_ATTACHMENT]",
      "[TOOL_CALL_ID:outer-write-tool-call-01]",
      outerTicketsDirective,
      outerNestedDirective,
    ].join("\n");

    const outerSend1Res = await runCliSubprocess(
      starBinPath,
      ["send", outerSessionId, "--prompt-stdin", "--detach"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: outerTurn1Prompt,
        redactSecrets: secrets,
      },
    );
    assert.equal(outerSend1Res.exitCode, 0, outerSend1Res.stderr);
    assertRawEnvelopeNoArchiveSync(outerSend1Res.stdout, "outer send turn 1");
    const outerSend1 = parseSendOutput(
      outerSend1Res.stdout,
      "outer send turn 1",
    );
    const outerTurn1Id = outerSend1.turnId;

    const outerWait1Res = await runCliSubprocess(
      starBinPath,
      ["wait", outerTurn1Id, "--timeout-ms", "60000"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(outerWait1Res.exitCode, 0, outerWait1Res.stderr);
    assertRawEnvelopeNoArchiveSync(outerWait1Res.stdout, "outer wait turn 1");
    const outerWait1 = parseWaitOutput(
      outerWait1Res.stdout,
      "outer wait turn 1",
    );
    assert.equal(outerWait1.satisfied, true);
    const outerTurn1 = outerWait1.turns[0]!;
    assert.equal(outerTurn1.status, "completed");
    assert.equal(outerTurn1.replyDeliveryStatus, "delivered");

    const outerDirectives = parseDirectiveResultsFromReply(
      outerTurn1.resultText,
      "outerTurn1 directives",
    );
    assert.deepStrictEqual(outerDirectives.hubEnvKeys, []);
    assert.equal(outerDirectives.tickets.length, 1);
    assert.equal(
      outerDirectives.tickets[0]!.outputs[0]!.exitCode,
      0,
      outerDirectives.tickets[0]!.outputs[0]!.stderr,
    );
    assert.equal(outerDirectives.nested.length, 1);
    assert.deepStrictEqual(outerDirectives.nested[0]!.hubEnvKeys, []);
    assert.equal(outerDirectives.nested[0]!.starHubResult?.exitCode, 1);
    assert.match(
      outerDirectives.nested[0]!.starHubResult?.stderr ?? "",
      /MANAGED_RECURSION_FORBIDDEN/u,
    );
    const childInvokeOutput = outerDirectives.nested[0]!.outputs[0]!;
    assert.equal(childInvokeOutput.exitCode, 0, childInvokeOutput.stderr);
    const childInvoked = parseCliDataEnvelope(
      childInvokeOutput.stdout,
      "nested child invoke",
      (raw) => {
        const obj = asObjectRecord(raw, "child invoke");
        const origin = asObjectRecord(
          obj.dispatchOrigin,
          "child dispatchOrigin",
        );
        return {
          sessionId: String(obj.sessionId),
          turnId: String(obj.turnId),
          allowNestedDispatch: Boolean(obj.allowNestedDispatch),
          originSessionId: String(origin.sessionId),
          originTurnId: String(origin.turnId),
        };
      },
    );
    const childSessionId = childInvoked.sessionId;
    const childTurnId = childInvoked.turnId;
    assert.equal(childInvoked.allowNestedDispatch, false);
    assert.equal(childInvoked.originSessionId, outerSessionId);
    assert.equal(childInvoked.originTurnId, outerTurn1Id);

    const childWaitRes = await runCliSubprocess(
      starBinPath,
      ["wait", childTurnId, "--timeout-ms", "60000"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(childWaitRes.exitCode, 0, childWaitRes.stderr);
    assertRawEnvelopeNoArchiveSync(childWaitRes.stdout, "child wait turn 1");
    const childWait = parseWaitOutput(childWaitRes.stdout, "child wait turn 1");
    assert.equal(childWait.satisfied, true);
    const childTurn1 = childWait.turns[0]!;
    assert.equal(childTurn1.status, "completed");
    assert.equal(childTurn1.replyDeliveryStatus, "delivered");

    const childDirectives = parseDirectiveResultsFromReply(
      childTurn1.resultText,
      "childTurn1 directives",
    );
    assert.deepStrictEqual(childDirectives.hubEnvKeys, []);
    assert.equal(
      childDirectives.tickets[0]!.outputs[0]!.exitCode,
      0,
      childDirectives.tickets[0]!.outputs[0]!.stderr,
    );
    assert.equal(childDirectives.nested[0]!.starHubResult?.exitCode, 1);
    assert.match(
      childDirectives.nested[0]!.starHubResult?.stderr ?? "",
      /MANAGED_RECURSION_FORBIDDEN/u,
    );
    assert.equal(childDirectives.nested[0]!.outputs[0]!.exitCode, 1);
    assert.match(
      childDirectives.nested[0]!.outputs[0]!.stderr,
      /MANAGED_RECURSION_FORBIDDEN/u,
    );

    // Same outer session runs a read-only review turn reusing `shared-tool-call-01` across sessions.
    const outerReviewSendRes = await runCliSubprocess(
      starBinPath,
      ["send", outerSessionId, "--prompt-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: [
          "Read-only review turn on outer session; mention ticket 09 without writing any tickets.",
          `[TOOL_CALL_ID:${sharedToolCallId}]`,
        ].join("\n"),
        redactSecrets: secrets,
      },
    );
    assert.equal(outerReviewSendRes.exitCode, 0, outerReviewSendRes.stderr);
    assertRawEnvelopeNoArchiveSync(
      outerReviewSendRes.stdout,
      "outer read-only review turn",
    );
    const outerReview = parseSendOutput(
      outerReviewSendRes.stdout,
      "outer read-only review turn",
    );
    assert.equal(outerReview.status, "completed");
    const outerReviewTurnId = outerReview.turnId;

    // Separate turn running `star tickets sync` must not be attributed as writing tickets 09-13.
    const outerSyncDirective = `[RUN_STAR_TICKETS:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [{ args: ["sync"] }],
    })}]`;
    const outerSyncSendRes = await runCliSubprocess(
      starBinPath,
      ["send", outerSessionId, "--prompt-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: [
          "Sync ticket graph snapshot only; do not modify any tickets.",
          outerSyncDirective,
        ].join("\n"),
        redactSecrets: secrets,
      },
    );
    assert.equal(outerSyncSendRes.exitCode, 0, outerSyncSendRes.stderr);
    assertRawEnvelopeNoArchiveSync(outerSyncSendRes.stdout, "outer sync turn");
    const outerSyncSend = parseSendOutput(
      outerSyncSendRes.stdout,
      "outer sync turn",
    );
    assert.equal(outerSyncSend.status, "completed");
    const outerSyncTurnId = outerSyncSend.turnId;
    const outerSyncWaitRes = await runCliSubprocess(
      starBinPath,
      ["wait", outerSyncTurnId, "--timeout-ms", "60000"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(outerSyncWaitRes.exitCode, 0, outerSyncWaitRes.stderr);
    assertRawEnvelopeNoArchiveSync(outerSyncWaitRes.stdout, "outer sync wait");
    const outerSyncWait = parseWaitOutput(
      outerSyncWaitRes.stdout,
      "outer sync wait",
    );
    const outerSyncDirectives = parseDirectiveResultsFromReply(
      outerSyncWait.turns[0]?.resultText,
      "outerSyncTurn directives",
    );
    assert.equal(
      outerSyncDirectives.tickets[0]!.outputs[0]!.exitCode,
      0,
      outerSyncDirectives.tickets[0]!.outputs[0]!.stderr,
    );

    // Ordinary managed session (NO --allow-nested-dispatch) writes ticket 17 on its own exclusive
    // harness worker; ticketChangeOrigin MUST still be recorded and archived, while nested star
    // session control remains forbidden with recommendedAction matching Next:.
    await writeFile(
      path.join(outerIssuesDir, "17.md"),
      '---\nid: "17"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 17\n\nORDINARY_SESSION_WRITE_17\n',
      "utf8",
    );
    const ordinaryCreateRes = await runCliSubprocess(
      starBinPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "inherit",
        "--cwd",
        outerWorktreePath,
      ],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(ordinaryCreateRes.exitCode, 0, ordinaryCreateRes.stderr);
    const ordinaryCreated = parseCliDataEnvelope(
      ordinaryCreateRes.stdout,
      "ordinary managed create",
      (raw) => {
        const obj = asObjectRecord(raw, "ordinary create");
        return {
          sessionId: String(obj.sessionId),
          allowNestedDispatch: Boolean(obj.allowNestedDispatch),
        };
      },
    );
    assert.equal(ordinaryCreated.allowNestedDispatch, false);
    const ordinarySessionId = ordinaryCreated.sessionId;
    const ordinaryWriteDirective = `[RUN_STAR_TICKETS:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [{ args: ["status", "17", "--status", "in_progress"] }],
    })}]`;
    const ordinaryNestedDirective = `[RUN_NESTED_DISPATCH:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [
        {
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            FAKE_ACP_MODEL,
            "--workspace",
            "inherit",
            "--cwd",
            outerWorktreePath,
          ],
        },
      ],
    })}]`;
    const ordinarySendRes = await runCliSubprocess(
      starBinPath,
      ["send", ordinarySessionId, "--prompt-stdin", "--detach"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: [
          "Ordinary managed session writes ticket 17 without --allow-nested-dispatch.",
          ordinaryWriteDirective,
          ordinaryNestedDirective,
        ].join("\n"),
        redactSecrets: secrets,
      },
    );
    assert.equal(ordinarySendRes.exitCode, 0, ordinarySendRes.stderr);
    const ordinaryTurnId = parseSendOutput(
      ordinarySendRes.stdout,
      "ordinary managed write send",
    ).turnId;
    const ordinaryWaitRes = await runCliSubprocess(
      starBinPath,
      ["wait", ordinaryTurnId, "--timeout-ms", "60000"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(ordinaryWaitRes.exitCode, 0, ordinaryWaitRes.stderr);
    const ordinaryWait = parseWaitOutput(
      ordinaryWaitRes.stdout,
      "ordinary managed write wait",
    );
    const ordinaryDirectives = parseDirectiveResultsFromReply(
      ordinaryWait.turns[0]?.resultText,
      "ordinaryWriteTurn directives",
    );
    assert.equal(
      ordinaryDirectives.tickets[0]!.outputs[0]!.exitCode,
      0,
      ordinaryDirectives.tickets[0]!.outputs[0]!.stderr,
    );
    const ordinaryNestedErr = parseCliFailureEnvelope(
      ordinaryDirectives.nested[0]!.outputs[0]!.stderr,
      "ordinary nested forbidden",
    );
    assert.equal(ordinaryNestedErr.data.code, "MANAGED_RECURSION_FORBIDDEN");
    assert.equal(
      typeof ordinaryNestedErr.data.recommendedAction,
      "string",
      "Expected recommendedAction string on MANAGED_RECURSION_FORBIDDEN",
    );
    assert.match(
      ordinaryNestedErr.data.recommendedAction as string,
      /star tickets/u,
    );
    assert.match(
      ordinaryNestedErr.data.recommendedAction as string,
      /--allow-nested-dispatch/u,
    );
    const ordinaryCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", ordinarySessionId],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(ordinaryCloseRes.exitCode, 0, ordinaryCloseRes.stderr);
    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      sessionIds: [ordinarySessionId],
      redactSecrets: secrets,
    });

    // Close outer session FIRST: worktree must be retained as `shared_in_use` while child is active.
    await assertGitRepoUnmodified(ticketsRepoDir, ticketsRepoHeadSha);
    const outerCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", outerSessionId],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(outerCloseRes.exitCode, 0, outerCloseRes.stderr);
    const outerClosed = parseCloseOutput(
      outerCloseRes.stdout,
      "close outer session while child active",
    );
    assert.equal(outerClosed.worktreeRetained, true);
    assert.equal(outerClosed.worktreeRetainedReason, "shared_in_use");
    assert.equal(existsSync(outerWorktreePath), true);

    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      sessionIds: [outerSessionId, childSessionId],
      redactSecrets: secrets,
    });
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    // Ticket 26 Step 4: Active pause (--no-hub), paused ticket write vs queued session continuation,
    // all three HUB_SWITCH_BLOCKED reasons, Hub outage, and per-fact recovery.
    const pauseSetupRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--no-hub"],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(pauseSetupRes.exitCode, 0, pauseSetupRes.stderr);
    const pauseSummary = parseCliDataEnvelope(
      pauseSetupRes.stdout,
      "star setup --no-hub pause summary",
      (raw) => {
        const obj = asObjectRecord(raw, "pause summary");
        return {
          paused: Boolean(obj.paused),
          archiveMode: String(obj.archiveMode),
          retainedHubUrl: String(obj.retainedHubUrl),
          activeArchivedSessionIds: Array.isArray(obj.activeArchivedSessionIds)
            ? obj.activeArchivedSessionIds.map(String)
            : [],
          retainedArchivedWorktreeSessionIds: Array.isArray(
            obj.retainedArchivedWorktreeSessionIds,
          )
            ? obj.retainedArchivedWorktreeSessionIds.map(String)
            : [],
        };
      },
    );
    assert.equal(pauseSummary.paused, true);
    assert.equal(pauseSummary.archiveMode, "local_only");
    assert.equal(pauseSummary.retainedHubUrl, hubA.baseUrl);
    assert.ok(pauseSummary.activeArchivedSessionIds.includes(childSessionId));
    assert.ok(
      pauseSummary.retainedArchivedWorktreeSessionIds.includes(outerSessionId),
    );

    // Pre-write pause samples (14, 15) and outage sample (16) before updating them via status.
    await writeFile(
      path.join(outerIssuesDir, "14.md"),
      '---\nid: "14"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 14\n\nPAUSE_ONLY_LOCAL_14\n',
      "utf8",
    );
    await writeFile(
      path.join(outerIssuesDir, "15.md"),
      '---\nid: "15"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 15\n\nPAUSE_FROM_ARCHIVED_SESSION_15\n',
      "utf8",
    );
    await writeFile(
      path.join(outerIssuesDir, "16.md"),
      '---\nid: "16"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 16\n\nOUTAGE_QUEUED_16\n',
      "utf8",
    );

    const create14PausedRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "status", "14", "--status", "in_progress"],
      {
        cwd: outerWorktreePath,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(create14PausedRes.exitCode, 0, create14PausedRes.stderr);
    const created14 = parseCliDataEnvelope(
      create14PausedRes.stdout,
      "status 14 during pause",
      (raw) => {
        const obj = asObjectRecord(raw, "status 14");
        return {
          hasArchiveStatus: obj.archiveStatus !== undefined,
        };
      },
    );
    assert.equal(created14.hasArchiveStatus, false);
    const local14History = parseCliDataEnvelope(
      (
        await runCliSubprocess(
          starBinPath,
          ["tickets", "history", "--ticket", "14"],
          {
            cwd: outerWorktreePath,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local 14 history",
      (raw) => asObjectRecord(raw, "local 14 history"),
    );
    assert.ok(
      Array.isArray(local14History.items) && local14History.items.length >= 1,
    );
    assert.equal(
      asObjectRecord(local14History.items[0], "14 hist item").archiveMode,
      "local_only",
    );

    // Existing Hub A session continues queueing during --no-hub pause, while a ticket written
    // inside that turn stays local_only (neither ticket nor ticketChangeOrigin goes to Hub).
    const childPauseWriteDirective = `[RUN_STAR_TICKETS:${JSON.stringify({
      cwd: outerWorktreePath,
      commands: [{ args: ["status", "15", "--status", "in_progress"] }],
    })}]`;
    const childPauseSendRes = await runCliSubprocess(
      starBinPath,
      ["send", childSessionId, "--prompt-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: `Paused follow-up on archived child session.\n${childPauseWriteDirective}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(childPauseSendRes.exitCode, 0, childPauseSendRes.stderr);
    const childPauseSend = parseSendOutput(
      childPauseSendRes.stdout,
      "child pause follow-up send",
    );
    assert.equal(childPauseSend.status, "completed");
    const childPauseTurnId = childPauseSend.turnId;
    const childPauseWait = parseWaitOutput(
      (
        await runCliSubprocess(
          starBinPath,
          ["wait", childPauseTurnId, "--timeout-ms", "30000"],
          { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
        )
      ).stdout,
      "child pause turn wait",
    );
    const childPauseDirectives = parseDirectiveResultsFromReply(
      childPauseWait.turns[0]?.resultText,
      "childPauseTurn directives",
    );
    assert.equal(childPauseDirectives.tickets[0]!.outputs[0]!.exitCode, 0);
    const ticket15Archive = parseCliDataEnvelope(
      childPauseDirectives.tickets[0]!.outputs[0]!.stdout,
      "ticket 15 during pause",
      (raw) => {
        const obj = asObjectRecord(raw, "ticket 15");
        return {
          hasArchiveStatus: obj.archiveStatus !== undefined,
        };
      },
    );
    assert.equal(ticket15Archive.hasArchiveStatus, false);
    const local15History = parseCliDataEnvelope(
      (
        await runCliSubprocess(
          starBinPath,
          ["tickets", "history", "--ticket", "15"],
          {
            cwd: outerWorktreePath,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          },
        )
      ).stdout,
      "local 15 history",
      (raw) => asObjectRecord(raw, "local 15 history"),
    );
    assert.ok(
      Array.isArray(local15History.items) && local15History.items.length >= 1,
    );
    assert.equal(
      asObjectRecord(local15History.items[0], "15 hist item").archiveMode,
      "local_only",
    );

    // Blocker 1: pending outbox entries block switching to Hub B.
    const blockedPendingRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(blockedPendingRes.exitCode, 1);
    const blockedPendingErr = parseCliFailureEnvelope(
      blockedPendingRes.stderr,
      "HUB_SWITCH_BLOCKED pending",
    );
    assert.equal(blockedPendingErr.data.code, "HUB_SWITCH_BLOCKED");
    assert.ok(
      typeof blockedPendingErr.data.pendingOutboxCount === "number" &&
        blockedPendingErr.data.pendingOutboxCount > 0,
      `Expected pendingOutboxCount > 0, got ${JSON.stringify(blockedPendingErr.data)}`,
    );

    // Same-Hub token refresh resumes Hub A immediately without waiting for active sessions to close.
    const resumeHubARes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubA.baseUrl, "--token-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubA.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(resumeHubARes.exitCode, 0, resumeHubARes.stderr);
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    // Hub A outage: session turn and ticket write continue locally, queue, then recover per-fact.
    const hubAOutageStop = await hubA.stopGracefully(15);
    assert.equal(hubAOutageStop.exitCode, 0);

    const childOutageSendRes = await runCliSubprocess(
      starBinPath,
      ["send", childSessionId, "--prompt-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: "Outage follow-up turn queued while Hub A is stopped.\n",
        redactSecrets: secrets,
      },
    );
    assert.equal(childOutageSendRes.exitCode, 0, childOutageSendRes.stderr);
    const childOutageSend = parseSendOutput(
      childOutageSendRes.stdout,
      "child outage turn",
    );
    assert.equal(childOutageSend.status, "completed");
    const childOutageTurnId = childOutageSend.turnId;

    const create16OutageRes = await runCliSubprocess(
      starBinPath,
      ["tickets", "status", "16", "--status", "in_progress"],
      {
        cwd: outerWorktreePath,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(create16OutageRes.exitCode, 0, create16OutageRes.stderr);
    const created16 = parseCliDataEnvelope(
      create16OutageRes.stdout,
      "status 16 during outage",
      (raw) => {
        const obj = asObjectRecord(raw, "status 16");
        const archive = asObjectRecord(obj.archiveStatus, "status 16 archive");
        return {
          archiveMode: String(archive.archiveMode),
          queued: Boolean(archive.queued),
        };
      },
    );
    assert.equal(created16.archiveMode, "hub");
    assert.equal(created16.queued, true);

    const outageDoctor = parseDoctorOutput(
      (
        await runCliSubprocess(starBinPath, ["doctor", "--no-refresh"], {
          cwd: ticketsRepoDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        })
      ).stdout,
    );
    assert.ok((outageDoctor.diagnostics?.outbox.pendingCount ?? 0) > 0);

    await hubA.restart();
    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      sessionIds: [childSessionId],
      redactSecrets: secrets,
    });
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    // Blocker 2: open archived session blocks Hub switch even when pending outbox is 0.
    const blockedOpenRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(blockedOpenRes.exitCode, 1);
    const blockedOpenErr = parseCliFailureEnvelope(
      blockedOpenRes.stderr,
      "HUB_SWITCH_BLOCKED open session",
    );
    assert.equal(blockedOpenErr.data.code, "HUB_SWITCH_BLOCKED");
    assert.equal(blockedOpenErr.data.pendingOutboxCount, 0);
    assert.ok(
      Array.isArray(blockedOpenErr.data.openSessionIds) &&
        blockedOpenErr.data.openSessionIds.includes(childSessionId),
      `Expected openSessionIds to include ${childSessionId}, got ${JSON.stringify(blockedOpenErr.data)}`,
    );

    // Commit all worktree changes (tickets plus fake-worktree.log) so last-release reclamation
    // preserves detached HEAD cleanly instead of retaining a dirty workspace.
    await runGitCommand(outerWorktreePath, ["add", "-A"]);
    await runGitCommand(outerWorktreePath, [
      "commit",
      "-m",
      "chore: commit tickets written in outer worktree",
    ]);
    const outerCommittedSha = await runGitCommand(outerWorktreePath, [
      "rev-parse",
      "HEAD",
    ]);

    // Close child session LAST: triggers last-release reclamation of outer worktree and emits
    // an independent `worktree_reclamation` fact for outerSessionId.
    const childCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", childSessionId],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(childCloseRes.exitCode, 0, childCloseRes.stderr);
    assert.equal(
      existsSync(outerWorktreePath),
      false,
      `Expected outer worktree '${outerWorktreePath}' to be reclaimed on last release; close stdout=${childCloseRes.stdout}`,
    );
    assert.equal(
      await runGitCommand(ticketsRepoDir, [
        "rev-parse",
        `refs/star/sessions/${outerSessionId}`,
      ]),
      outerCommittedSha,
    );
    await assertGitRepoUnmodified(ticketsRepoDir, ticketsRepoHeadSha);

    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      sessionIds: [outerSessionId, childSessionId],
      redactSecrets: secrets,
    });
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    // Blocker 3: a non-final retained archived worktree (dirty_workspace) blocks Hub switch
    // even with 0 pending and 0 open sessions, whereas finalized explicit_keep `sessionId` does not.
    const dirtyRetainedCreateRes = await runCliSubprocess(
      starBinPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_ACP_MODEL,
        "--workspace",
        "worktree",
        "--cwd",
        ticketsRepoDir,
      ],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(
      dirtyRetainedCreateRes.exitCode,
      0,
      dirtyRetainedCreateRes.stderr,
    );
    const dirtyRetained = parseCreateOutput(dirtyRetainedCreateRes.stdout);
    const dirtyRetainedSessionId = dirtyRetained.sessionId;
    const dirtyRetainedPath = dirtyRetained.workspace.worktreePath;
    assert.ok(dirtyRetainedPath !== undefined);
    await writeFile(
      path.join(dirtyRetainedPath, "uncommitted-blocker.txt"),
      "keep this dirty worktree pending reclamation\n",
      "utf8",
    );
    const dirtyRetainedCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", dirtyRetainedSessionId],
      { cwd: ticketsRepoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(
      dirtyRetainedCloseRes.exitCode,
      0,
      dirtyRetainedCloseRes.stderr,
    );
    const dirtyRetainedClosed = parseCloseOutput(
      dirtyRetainedCloseRes.stdout,
      "close dirty retained worktree",
    );
    assert.equal(dirtyRetainedClosed.worktreeRetained, true);
    assert.equal(dirtyRetainedClosed.worktreeRetainedReason, "dirty_workspace");
    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      sessionIds: [dirtyRetainedSessionId],
      redactSecrets: secrets,
    });
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: ticketsRepoDir,
      env: nodeCtx.starEnv,
      redactSecrets: secrets,
    });

    const blockedWorktreeRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: ticketsRepoDir,
        env: nodeCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(blockedWorktreeRes.exitCode, 1);
    const blockedWorktreeErr = parseCliFailureEnvelope(
      blockedWorktreeRes.stderr,
      "HUB_SWITCH_BLOCKED retained worktree",
    );
    assert.equal(blockedWorktreeErr.data.code, "HUB_SWITCH_BLOCKED");
    assert.equal(blockedWorktreeErr.data.pendingOutboxCount, 0);
    assert.deepStrictEqual(blockedWorktreeErr.data.openSessionIds, []);
    assert.ok(
      Array.isArray(blockedWorktreeErr.data.pendingWorktreeSessionIds) &&
        blockedWorktreeErr.data.pendingWorktreeSessionIds.includes(
          dirtyRetainedSessionId,
        ),
      `Expected pendingWorktreeSessionIds to include ${dirtyRetainedSessionId}, got ${JSON.stringify(blockedWorktreeErr.data)}`,
    );
    assert.equal(
      blockedWorktreeErr.data.pendingWorktreeSessionIds.includes(sessionId),
      false,
      `Finalized explicit_keep session ${sessionId} must not block Hub switch once confirmed`,
    );

    // 7. Unblocked Hub switch (Hub A -> Hub B -> --no-hub pause) including a shared worktree
    //    closed with explicit --keep-worktree (unblocked without deleting the directory) plus
    //    duplicate close and post-switch --workspace inherit reuse isolation.
    switchCtx = await createIsolatedNodeContext({
      mode: "fake",
      hub: hubA,
      fakeBinDir,
      initialHubMode: "unconfigured",
    });
    const switchInheritDir = path.join(switchCtx.rootDir, "inherit-cwd");
    await mkdir(switchInheritDir, { recursive: true });
    const switchSetupA = await runCliSubprocess(
      starBinPath,
      [
        "setup",
        "--node-name",
        switchCtx.nodeId,
        "--hub-url",
        hubA.baseUrl,
        "--token-stdin",
      ],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        stdin: `${hubA.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(switchSetupA.exitCode, 0, switchSetupA.stderr);
    const switchSdk = sdkModule.createStarClient({
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
    });
    const switchStarted = await switchSdk.startDaemon();
    switchDaemonPid = switchStarted.pid;

    const sesSwitchA = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: switchInheritDir,
      prompt: "Hub A clean session before switch",
    });
    await switchSdk.closeSession({ sessionId: sesSwitchA.session.sessionId });

    // Shared worktree with explicit --keep-worktree: creator closes first -> shared user exits ->
    // Hub A confirms terminal explicit_keep fact -> switch to Hub B succeeds without deleting dir.
    const sharedKeepCreator = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "worktree",
      cwd: switchCtx.repoDir,
      prompt: "Shared explicit-keep creator turn",
    });
    const sharedKeepCreatorId = sharedKeepCreator.session.sessionId;
    const sharedKeepCreatorStatus = await switchSdk.getSessionStatus({
      sessionId: sharedKeepCreatorId,
    });
    const sharedKeepWorktreePath =
      sharedKeepCreatorStatus.session.workspace.worktreePath;
    assert.ok(sharedKeepWorktreePath !== undefined);

    const sharedKeepUser = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: sharedKeepWorktreePath,
      prompt: "Shared explicit-keep user turn",
    });
    const sharedKeepUserId = sharedKeepUser.session.sessionId;

    const sharedKeepCreatorCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", sharedKeepCreatorId, "--keep-worktree"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      sharedKeepCreatorCloseRes.exitCode,
      0,
      sharedKeepCreatorCloseRes.stderr,
    );
    const sharedKeepCreatorClosed = parseCloseOutput(
      sharedKeepCreatorCloseRes.stdout,
      "close shared explicit-keep creator first",
    );
    assert.equal(sharedKeepCreatorClosed.worktreeRetained, true);
    assert.equal(
      sharedKeepCreatorClosed.worktreeRetainedReason,
      "shared_in_use",
    );
    assert.match(
      sharedKeepCreatorClosed.worktreeRetainedDetail ?? "",
      new RegExp(
        `still in use by active session.*${sharedKeepUserId}.*explicit_keep`,
        "u",
      ),
    );
    assert.equal(sharedKeepCreatorClosed.reclamation, undefined);
    assert.equal(existsSync(sharedKeepWorktreePath), true);
    const sharedKeepStatusInUseText = await runCliSubprocess(
      starBinPath,
      ["status", sharedKeepCreatorId, "--output", "text"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(sharedKeepStatusInUseText.exitCode, 0);
    assert.equal(
      sharedKeepStatusInUseText.stdout.includes(
        "WorktreeRetainedReason: shared_in_use",
      ),
      true,
    );
    assert.equal(
      sharedKeepStatusInUseText.stdout.includes("WorktreeRetainedDetail:"),
      true,
    );
    assert.equal(
      sharedKeepStatusInUseText.stdout.includes("LatestReply:"),
      true,
    );

    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      redactSecrets: secrets,
    });
    const sharedKeepHubAReclWhileInUse = await runStarHub(
      hubA,
      [
        "execution-events",
        "--kind",
        "worktree_reclamation",
        "--session",
        sharedKeepCreatorId,
      ],
      "shared explicit-keep premature reclamation check",
      (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
    );
    assert.deepStrictEqual(sharedKeepHubAReclWhileInUse.items, []);
    const blockedSharedKeepRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(blockedSharedKeepRes.exitCode, 1);
    const blockedSharedKeepErr = parseCliFailureEnvelope(
      blockedSharedKeepRes.stderr,
      "HUB_SWITCH_BLOCKED shared explicit-keep still in use",
    );
    assert.equal(blockedSharedKeepErr.data.code, "HUB_SWITCH_BLOCKED");
    assert.ok(
      Array.isArray(blockedSharedKeepErr.data.openSessionIds) &&
        blockedSharedKeepErr.data.openSessionIds.includes(sharedKeepUserId),
    );
    assert.ok(
      Array.isArray(blockedSharedKeepErr.data.pendingWorktreeSessionIds) &&
        blockedSharedKeepErr.data.pendingWorktreeSessionIds.includes(
          sharedKeepCreatorId,
        ),
    );

    const sharedKeepUserCloseRes = await runCliSubprocess(
      starBinPath,
      ["close", sharedKeepUserId],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      sharedKeepUserCloseRes.exitCode,
      0,
      sharedKeepUserCloseRes.stderr,
    );
    assert.equal(existsSync(sharedKeepWorktreePath), true);

    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      sessionIds: [
        sesSwitchA.session.sessionId,
        sharedKeepCreatorId,
        sharedKeepUserId,
      ],
      redactSecrets: secrets,
    });
    await waitForNodeOutboxDrained({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      redactSecrets: secrets,
    });

    const sharedKeepHubARecl = await runStarHub(
      hubA,
      [
        "execution-events",
        "--kind",
        "worktree_reclamation",
        "--session",
        sharedKeepCreatorId,
      ],
      "shared explicit-keep reclamation on Hub A",
      (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
    );
    const sharedKeepFinalFact = sharedKeepHubARecl.items.find(
      (item) =>
        item.factType === "worktree_reclamation" &&
        item.payload.outcome === "retained" &&
        item.payload.final === true &&
        item.payload.retentionReason === "explicit_keep",
    );
    assert.ok(
      sharedKeepFinalFact !== undefined,
      `Expected final explicit_keep worktree_reclamation fact on Hub A for ${sharedKeepCreatorId}, got ${JSON.stringify(sharedKeepHubARecl.items)}`,
    );
    const sharedKeepHubAFactsBeforeSwitch = await runStarHub(
      hubA,
      ["execution-events", "--session", sharedKeepCreatorId, "--limit", "100"],
      "shared explicit-keep Hub A events before switch",
      (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
    );
    const sharedKeepHubAFactCountBeforeSwitch =
      sharedKeepHubAFactsBeforeSwitch.items.length;

    const switchHubB = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(switchHubB.exitCode, 0, switchHubB.stderr);
    assert.equal(
      existsSync(sharedKeepWorktreePath),
      true,
      "Retained worktree directory must remain on disk after switching to Hub B",
    );
    const sharedKeepStatusFinalText = await runCliSubprocess(
      starBinPath,
      ["status", sharedKeepCreatorId, "--output", "text"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(sharedKeepStatusFinalText.exitCode, 0);
    assert.equal(
      sharedKeepStatusFinalText.stdout.includes(
        "WorktreeRetainedReason: explicit_keep",
      ),
      true,
    );
    // Immediately after switching to Hub B, star doctor must scope outbox counts strictly to Hub B
    // (0 pending and 0 acked — no leaked Hub A ackedCount) with no redundant mirror fields.
    const docAfterSwitchRes = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(docAfterSwitchRes.exitCode, 0, docAfterSwitchRes.stderr);
    const docAfterSwitch = parseDoctorOutput(docAfterSwitchRes.stdout);
    assert.equal(
      docAfterSwitch.diagnostics?.outbox.configuredHubUrl,
      hubB.baseUrl,
    );
    assert.equal(docAfterSwitch.diagnostics?.outbox.pendingCount, 0);
    assert.equal(docAfterSwitch.diagnostics?.outbox.ackedCount, 0);
    assert.equal("archiveSummary" in docAfterSwitch, false);
    assert.equal("harnesses" in (docAfterSwitch.harnessesSummary ?? {}), false);
    const docAfterSwitchTextRes = await runCliSubprocess(
      starBinPath,
      ["doctor", "--no-refresh", "--output", "text"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(docAfterSwitchTextRes.exitCode, 0);
    assert.equal(
      docAfterSwitchTextRes.stdout.includes("ConfigCallerEnv: unset"),
      true,
    );
    assert.equal(docAfterSwitchTextRes.stdout.includes("OutboxSync:"), false);

    // Duplicate closes on the already-finalized retained worktree stay no-ops without new archive records.
    for (const dupArgs of [
      ["close", sharedKeepCreatorId],
      ["close", sharedKeepCreatorId, "--keep-worktree"],
    ]) {
      const dupCloseRes = await runCliSubprocess(starBinPath, dupArgs, {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      });
      assert.equal(dupCloseRes.exitCode, 0, dupCloseRes.stderr);
      assert.equal(existsSync(sharedKeepWorktreePath), true);
    }

    // Reusing the retained directory with --workspace inherit after switching decouples from old tree records.
    const postSwitchReuse = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: sharedKeepWorktreePath,
      prompt: "Post-switch inherit reuse on kept directory",
    });
    assert.equal(postSwitchReuse.session.archiveMode, "hub");
    assert.equal(postSwitchReuse.session.archiveHubUrl, hubB.baseUrl);
    await switchSdk.closeSession({
      sessionId: postSwitchReuse.session.sessionId,
    });
    assert.equal(existsSync(sharedKeepWorktreePath), true);

    // Existing Hub A session retains its original archive destination after switching default hub.
    const existingStatusAfterSwitch = await switchSdk.getSessionStatus({
      sessionId: sesSwitchA.session.sessionId,
    });
    assert.equal(existingStatusAfterSwitch.archiveSync?.archiveMode, "hub");
    assert.equal(
      existingStatusAfterSwitch.archiveSync?.archiveHubUrl,
      hubA.baseUrl,
    );

    const sesHubB = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: switchInheritDir,
      prompt: "Hub B primary destination turn",
    });
    await switchSdk.closeSession({ sessionId: sesHubB.session.sessionId });
    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      sessionIds: [sesHubB.session.sessionId],
      redactSecrets: secrets,
    });

    const pauseHubB = await hubB.stopGracefully(15);
    assert.equal(pauseHubB.exitCode, 0);

    const ephemRecoverySes = await switchSdk.invokeAndWait({
      harness: "mcode",
      model: FAKE_ACP_MODEL,
      workspace: "inherit",
      cwd: switchInheritDir,
      prompt: "Hub B recovery catch-up turn [INLINE_ATTACHMENT]",
    });
    await switchSdk.closeSession({
      sessionId: ephemRecoverySes.session.sessionId,
    });

    const noHubRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--no-hub"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(noHubRes.exitCode, 0, noHubRes.stderr);
    const noHubData = parseCliDataEnvelope(
      noHubRes.stdout,
      "star setup --no-hub pause Hub B",
      (raw) => {
        const obj = asObjectRecord(raw, "star setup --no-hub pause Hub B");
        return {
          paused: Boolean(obj.paused),
          retainedHubUrl:
            typeof obj.retainedHubUrl === "string"
              ? obj.retainedHubUrl
              : undefined,
        };
      },
    );
    assert.equal(noHubData.paused, true);
    assert.equal(noHubData.retainedHubUrl, hubB.baseUrl);
    const ephemPausedStatus = await switchSdk.getSessionStatus({
      sessionId: ephemRecoverySes.session.sessionId,
    });
    assert.equal(ephemPausedStatus.archiveSync?.archiveHubUrl, hubB.baseUrl);
    assert.equal(ephemPausedStatus.archiveSync?.state, "pending");

    const pausedDoc = parseDoctorOutput(
      (
        await runCliSubprocess(starBinPath, ["doctor"], {
          cwd: switchCtx.repoDir,
          env: switchCtx.starEnv,
          redactSecrets: secrets,
        })
      ).stdout,
    );
    assert.equal(pausedDoc.diagnostics?.outbox.paused, true);
    assert.equal(pausedDoc.diagnostics?.outbox.configuredHubUrl, undefined);
    assert.equal(pausedDoc.diagnostics?.outbox.pendingCount, 0);
    assert.equal(pausedDoc.diagnostics?.outbox.pendingBytes, 0);
    assert.equal(pausedDoc.diagnostics?.outbox.ackedCount, 0);
    assert.equal(pausedDoc.diagnostics?.outbox.sync, undefined);

    await hubB.restart();
    const resumeHubBRes = await runCliSubprocess(
      starBinPath,
      ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
      {
        cwd: switchCtx.repoDir,
        env: switchCtx.starEnv,
        stdin: `${hubB.ingestToken}\n`,
        redactSecrets: secrets,
      },
    );
    assert.equal(resumeHubBRes.exitCode, 0, resumeHubBRes.stderr);
    const resumeHubBData = parseCliDataEnvelope(
      resumeHubBRes.stdout,
      "star setup resume Hub B",
      (raw) => {
        const obj = asObjectRecord(raw, "star setup resume Hub B");
        return {
          appliedToDaemon: obj.appliedToDaemon,
          archiveMode: obj.archiveMode,
          archiveHubUrl: obj.archiveHubUrl,
          paused: obj.paused,
        };
      },
    );
    assert.equal(resumeHubBData.appliedToDaemon, true);
    assert.equal(resumeHubBData.archiveMode, "hub");
    assert.equal(resumeHubBData.archiveHubUrl, hubB.baseUrl);
    assert.equal(resumeHubBData.paused, false);

    await waitForSessionsArchiveConfirmed({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      sessionIds: [
        postSwitchReuse.session.sessionId,
        ephemRecoverySes.session.sessionId,
      ],
      redactSecrets: secrets,
    });

    await stopStarDaemonCleanly({
      starBinPath,
      cwd: switchCtx.repoDir,
      env: switchCtx.starEnv,
      ...(switchDaemonPid !== undefined ? { knownPid: switchDaemonPid } : {}),
      expectedRetainedWorktrees: [
        {
          worktreePath: sharedKeepWorktreePath,
        },
      ],
      redactSecrets: secrets,
    });
    switchDaemonPid = undefined;
    assert.equal(existsSync(sharedKeepWorktreePath), true);

    const hubASessionsCheck = await runStarHub(
      hubA,
      ["sessions", "--node", switchCtx.nodeId],
      "hubA switch node sessions isolation",
      (raw) => hubSessionsResponseSchema.parse(raw),
    );
    const hubBSessionsCheck = await runStarHub(
      hubB,
      ["sessions", "--node", switchCtx.nodeId],
      "hubB sessions verification",
      (raw) => hubSessionsResponseSchema.parse(raw),
    );
    const hubASids = new Set(hubASessionsCheck.items.map((s) => s.sessionId));
    const hubBSids = new Set(hubBSessionsCheck.items.map((s) => s.sessionId));
    assert.equal(hubASids.has(sesSwitchA.session.sessionId), true);
    assert.equal(hubASids.has(sharedKeepCreatorId), true);
    assert.equal(hubASids.has(sharedKeepUserId), true);
    assert.equal(hubASids.has(postSwitchReuse.session.sessionId), false);
    assert.equal(hubASids.has(sesHubB.session.sessionId), false);
    assert.equal(hubASids.has(localCanary.session.sessionId), false);
    assert.equal(hubBSids.has(sharedKeepCreatorId), false);
    assert.equal(hubBSids.has(sharedKeepUserId), false);
    assert.equal(hubBSids.has(postSwitchReuse.session.sessionId), true);
    assert.equal(hubBSids.has(sesHubB.session.sessionId), true);
    assert.equal(hubBSids.has(ephemRecoverySes.session.sessionId), true);
    assert.equal(hubBSids.has(localCanary.session.sessionId), false);

    const sharedKeepHubAFactsAfterSwitch = await runStarHub(
      hubA,
      ["execution-events", "--session", sharedKeepCreatorId, "--limit", "100"],
      "shared explicit-keep Hub A events after switch",
      (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
    );
    assert.equal(
      sharedKeepHubAFactsAfterSwitch.items.length,
      sharedKeepHubAFactCountBeforeSwitch,
      "Hub A must not receive appended records for finalized explicit-keep worktree after switch",
    );
    const sharedKeepHubBFacts = await runStarHub(
      hubB,
      ["execution-events", "--session", sharedKeepCreatorId, "--limit", "100"],
      "shared explicit-keep Hub B events isolation",
      (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
    );
    assert.deepStrictEqual(sharedKeepHubBFacts.items, []);

    // Verify hubB runtime identity after restart, full detail queries, and offline export.
    const hubBRestartedRuntime = await hubB.inspectRuntimeEvidence();
    assert.equal(hubBRestartedRuntime.healthStatus, "healthy");
    assert.equal(hubBRestartedRuntime.sqliteExists, true);

    const hubBPrimaryDetail = await runStarHub(
      hubB,
      ["session", sesHubB.session.sessionId],
      "hubB primary session detail after restart",
      (raw) => hubSessionDetailResponseSchema.parse(raw),
    );
    assert.equal(hubBPrimaryDetail.turnsCount, 1);

    const hubBRecoveryDetail = await runStarHub(
      hubB,
      ["session", ephemRecoverySes.session.sessionId],
      "hubB recovery session detail after restart",
      (raw) => hubSessionDetailResponseSchema.parse(raw),
    );
    assert.equal(hubBRecoveryDetail.turnsCount, 1);
    const hubBRecoveryTranscript = await runStarHub(
      hubB,
      ["transcript", ephemRecoverySes.session.sessionId, "--limit", "500"],
      "hubB recovery session transcript after restart",
      (raw) => transcriptPageResponseSchema.parse(raw),
    );
    assert.ok(
      hubBRecoveryTranscript.items.some((entry) => entry.kind === "attachment"),
    );

    const hubBExportDir = path.join(nodeCtx.rootDir, "hub-b-export");
    const hubBMovedExportDir = path.join(
      nodeCtx.rootDir,
      "hub-b-export-relocated",
    );
    const hubBExportRes = await runCliSubprocess(
      starHubBinPath,
      [
        "export",
        "--out",
        hubBExportDir,
        "--node",
        switchCtx.nodeId,
        "--hub-url",
        hubB.baseUrl,
        "--token",
        hubB.readToken,
      ],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      hubBExportRes.exitCode,
      0,
      hubBExportRes.stderr || hubBExportRes.stdout,
    );
    const hubBExportSummary = parseExportSummaryOutput(
      hubBExportRes.stdout,
      "hubB star-hub export",
    );
    assert.equal(hubBExportSummary.inlineAttachmentsDownloaded, 1);

    const hubBVerifiedExport = await moveAndVerifyOfflineExport({
      exportDir: hubBExportDir,
      movedExportDir: hubBMovedExportDir,
      expectedSessionIds: [
        sesHubB.session.sessionId,
        ephemRecoverySes.session.sessionId,
      ],
      expectedAttachmentContents: new Map([
        [FAKE_ACP_ATTACHMENT_NAME, FAKE_ACP_ATTACHMENT_BYTES],
      ]),
    });
    assert.equal(hubBVerifiedExport.verifiedAttachments.length, 1);
    assert.ok(
      hubBVerifiedExport.records.some(
        (record) =>
          record.recordType === "transcript_entry" &&
          record.sessionId === sesHubB.session.sessionId &&
          record.contentText?.includes("Hub B primary destination turn"),
      ),
    );
    assert.ok(
      hubBVerifiedExport.records.some(
        (record) =>
          record.recordType === "transcript_entry" &&
          record.sessionId === ephemRecoverySes.session.sessionId &&
          record.contentText?.includes("Hub B recovery catch-up turn"),
      ),
    );

    // 8. Artifact-level STAR_MANAGED=1 checks on installed CLI, star-hub CLI, and SDK with zero side effects.
    const untouchedManagedState = path.join(
      nodeCtx.rootDir,
      "never-managed-state",
    );
    const untouchedManagedSock = path.join(nodeCtx.rootDir, "nm.sock");
    const untouchedManagedOut = path.join(
      nodeCtx.rootDir,
      "never-managed-export",
    );
    const managedStarEnv = {
      ...nodeCtx.starEnv,
      STAR_MANAGED: "1",
      STAR_STATE_DIR: untouchedManagedState,
      STAR_SOCKET_PATH: untouchedManagedSock,
    };
    for (const args of [
      ["--help"],
      ["daemon", "status"],
      ["models"],
      ["models", "--output", "text"],
      ["doctor"],
      ["export", "--session", sessionId, "--out", untouchedManagedOut],
    ]) {
      const mRes = await runCliSubprocess(starBinPath, args, {
        cwd: nodeCtx.repoDir,
        env: managedStarEnv,
        redactSecrets: secrets,
      });
      assert.equal(mRes.exitCode, 1);
      assert.equal(mRes.stdout, "");
      const mErr = asObjectRecord(
        JSON.parse(mRes.stderr),
        "managed star rejection",
      );
      assert.equal(mErr.schemaVersion, "3");
      assert.equal(mErr.outputMode, "structured");
      assert.equal(mErr.variant, "managedForbidden");
      assert.equal(
        asObjectRecord(mErr.data, "managed star rejection data").code,
        "MANAGED_RECURSION_FORBIDDEN",
      );
    }
    assert.throws(
      () =>
        sdkModule.createStarClient({
          cwd: nodeCtx!.repoDir,
          env: managedStarEnv,
          stateDir: untouchedManagedState,
          socketPath: untouchedManagedSock,
        }),
      (err) =>
        sdkModule.isStarClientError(err) &&
        err.code === "MANAGED_RECURSION_FORBIDDEN",
    );
    const managedHubEnv = { ...nodeCtx.starHubEnv, STAR_MANAGED: "1" };
    for (const args of [
      ["--help"],
      ["nodes", "--hub-url", hubA.baseUrl, "--token", hubA.readToken],
      [
        "nodes",
        "--output",
        "text",
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.readToken,
      ],
      [
        "export",
        "--out",
        untouchedManagedOut,
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.readToken,
      ],
    ]) {
      const mhRes = await runCliSubprocess(starHubBinPath, args, {
        cwd: starHubInstallDir,
        env: managedHubEnv,
        redactSecrets: secrets,
      });
      assert.equal(mhRes.exitCode, 1);
      assert.equal(mhRes.stdout, "");
      const mhErr = asObjectRecord(
        JSON.parse(mhRes.stderr),
        "managed star-hub rejection",
      );
      assert.equal(mhErr.schemaVersion, "3");
      assert.equal(mhErr.outputMode, "structured");
      assert.equal(mhErr.variant, "managedForbidden");
      assert.equal(
        asObjectRecord(mhErr.data, "managed star-hub rejection data").code,
        "MANAGED_RECURSION_FORBIDDEN",
      );
    }
    assert.equal(existsSync(untouchedManagedState), false);
    assert.equal(existsSync(untouchedManagedOut), false);

    // 9. Local vs Hub export parity, conflict protection, safe `star daemon stop`, Hub restart, full read queries, and offline moved check.
    const localSessionExportDir = path.join(
      nodeCtx.rootDir,
      "local-session-export",
    );
    const localExportRes = await assertExportConflictAndCleanSibling({
      label: "local star export",
      exportDir: localSessionExportDir,
      siblingName: "keep-local.txt",
      siblingContent: "preserve-me-local\n",
      expectedConflictVariant: "conflict",
      runExport: () =>
        runCliSubprocess(
          starBinPath,
          ["export", "--session", sessionId, "--out", localSessionExportDir],
          {
            cwd: nodeCtx!.repoDir,
            env: nodeCtx!.starEnv,
            redactSecrets: secrets,
          },
        ),
    });
    const localExportMeta = parseCliDataEnvelope(
      localExportRes.stdout,
      "local star export",
      (raw) => {
        const obj = asObjectRecord(raw, "local star export");
        assert.ok(Array.isArray(obj.attachmentPaths));
        return {
          recordsCount: obj.recordsCount,
          gapsCount: obj.gapsCount,
          complete: obj.complete,
          inlineAttachmentsDownloaded: obj.inlineAttachmentsDownloaded,
          attachmentPaths: obj.attachmentPaths.filter(
            (p): p is string => typeof p === "string",
          ),
        };
      },
    );
    assert.equal(localExportMeta.inlineAttachmentsDownloaded, 1);
    assert.equal(localExportMeta.complete, false);

    // Export completeness (--strict) is verified independently of turn settlement or Hub archive confirmation.
    const localStrictGapRes = await runCliSubprocess(
      starBinPath,
      [
        "export",
        "--session",
        sessionId,
        "--out",
        path.join(nodeCtx.rootDir, "local-strict-gap-export"),
        "--strict",
      ],
      { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
    );
    assert.equal(localStrictGapRes.exitCode, 1);
    const localStrictGapErr = parseCliFailureEnvelope(
      localStrictGapRes.stderr,
      "local star export --strict incomplete",
    );
    assert.equal(localStrictGapErr.variant, "conflict");
    assert.equal(localStrictGapErr.data.code, "EXPORT_INCOMPLETE");

    const preCleanupCheck = await stopStarDaemonCleanly({
      starBinPath,
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      ...(daemonPid !== undefined ? { knownPid: daemonPid } : {}),
      expectedRetainedWorktrees: [
        {
          worktreePath,
          expectedFiles: [
            {
              relativePath: "fake-worktree.log",
              requiredSubstrings: [turn1Prompt, turn2Prompt, turn3Prompt],
            },
          ],
        },
      ],
      redactSecrets: secrets,
    });
    assert.equal(preCleanupCheck.gcOk, true);
    assert.ok(preCleanupCheck.retainedWorktreePaths.includes(worktreePath));
    assert.equal(
      preCleanupCheck.removedWorktreePaths.includes(worktreePath),
      false,
    );
    assert.equal(preCleanupCheck.keptWorktreesVerifiedOnDisk, true);
    assert.equal(preCleanupCheck.evictedPidsDead, true);
    assert.equal(preCleanupCheck.managedProcessesAfterGc, 0);
    assert.ok(daemonPid !== undefined && !isPidAlive(daemonPid));

    const stopResult = await hubA.stopGracefully(15);
    assert.equal(stopResult.status, "exited");
    assert.equal(
      stopResult.exitCode,
      0,
      `Expected clean SIGTERM exit 0 from Hub container, got ${String(stopResult.exitCode)}`,
    );
    assert.equal(stopResult.oomKilled, false);
    await hubA.restart();

    const nodesResp = await runStarHub(
      hubA,
      ["nodes", "--node", nodeCtx.nodeId],
      "nodes",
      (raw) => hubNodesResponseSchema.parse(raw),
    );
    assert.equal(nodesResp.items.length, 1);
    assert.equal(nodesResp.items[0]?.nodeId, nodeCtx.nodeId);
    assert.ok(nodesResp.items[0].quotaSnapshots.length >= 1);
    assert.ok(nodesResp.items[0].transcriptGapsCount >= 1);

    const nodeDetailResp = await runStarHub(
      hubA,
      ["node", nodeCtx.nodeId],
      "node detail",
      (raw) => hubNodeDetailResponseSchema.parse(raw),
    );
    assert.equal(nodeDetailResp.nodeId, nodeCtx.nodeId);
    assert.ok(nodeDetailResp.sessionsCount >= 5);
    assert.ok(
      nodeDetailResp.harnesses.some(
        (h) =>
          h.harness === "mcode" &&
          h.status === "ready" &&
          h.version === FAKE_ACP_HARNESS_VERSION,
      ),
    );

    const modelsResp = await runStarHub(
      hubA,
      ["models", "--node", nodeCtx.nodeId, "--harness", "mcode"],
      "models",
      (raw) => hubModelsResponseSchema.parse(raw),
    );
    assert.ok(
      modelsResp.items.some(
        (item) =>
          item.harness === "mcode" &&
          item.model === FAKE_ACP_MODEL &&
          item.provider === FAKE_ACP_PROVIDER,
      ),
    );

    const sessionsAllAfterRestart = await collectAllPages({
      label: "star-hub sessions after restart",
      fetchPage: (cursor) =>
        runStarHub(
          hubA!,
          [
            "sessions",
            "--node",
            nodeCtx!.nodeId,
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          "sessions page",
          (raw) => hubSessionsResponseSchema.parse(raw),
        ),
    });
    assert.ok(sessionsAllAfterRestart.pages.length >= 2);
    const hubMainSessionItem = sessionsAllAfterRestart.items.find(
      (item) => item.sessionId === sessionId,
    );
    assert.ok(hubMainSessionItem !== undefined);
    assert.equal(hubMainSessionItem.summaryStatus, "closed");
    assert.equal(hubMainSessionItem.latestTurnStatus, "completed");

    const sessionDetailRaw = await runStarHub(
      hubA,
      ["session", sessionId],
      "session detail raw",
      (raw) => asObjectRecord(raw, "session detail raw"),
    );
    for (const removedKey of [
      "turns",
      "toolCalls",
      "transcriptEntries",
      "transcriptEntriesTotalCount",
      "nextTranscriptCursor",
      "milestones",
      "usageLedger",
    ]) {
      assert.equal(
        removedKey in sessionDetailRaw,
        false,
        `star-hub session must omit slimmed field '${removedKey}'`,
      );
    }
    const sessionDetail =
      hubSessionDetailResponseSchema.parse(sessionDetailRaw);
    assert.equal(sessionDetail.turnsCount, 3);
    assert.equal(sessionDetail.latestTurn?.turnId, turn3Id);
    assert.ok(sessionDetail.toolCallsCount >= 5);
    assert.ok(sessionDetail.transcriptGapsCount >= 1);
    assert.ok(sessionDetail.milestonesCount >= 2);
    assert.ok(sessionDetail.usageLedgerCount >= 3);
    assertWorkspaceHasNoLiveGitFields(
      sessionDetail.session.workspace,
      "star-hub session",
    );

    const hubReclaimedDetached = await runStarHub(
      hubA,
      ["session", wtDetachedSessionId],
      "reclaimed detached session detail after restart",
      (raw) => hubSessionDetailResponseSchema.parse(raw),
    );
    assert.equal(
      hubReclaimedDetached.session.workspace.reclamation?.commitHash,
      wtDetachedCommitSha,
    );
    assert.equal(
      hubReclaimedDetached.session.workspace.reclamation?.preservedGitRef,
      `refs/star/sessions/${wtDetachedSessionId}`,
    );
    assertWorkspaceHasNoLiveGitFields(
      hubReclaimedDetached.session.workspace,
      "star-hub reclaimed session",
    );

    const turnsPage = await runStarHub(
      hubA,
      ["turns", sessionId, "--limit", "2"],
      "session turns page 1",
      (raw) => turnsPageResponseSchema.parse(raw),
    );
    assert.equal(turnsPage.items.length, 2);
    assert.ok(turnsPage.nextCursor !== undefined);

    const toolsPage = await runStarHub(
      hubA,
      ["tools", sessionId, "--limit", "2"],
      "session tools page 1",
      (raw) => toolsPageResponseSchema.parse(raw),
    );
    assert.equal(toolsPage.items.length, 2);
    assert.ok(toolsPage.nextCursor !== undefined);

    const ledgerPage = await runStarHub(
      hubA,
      ["ledger", sessionId, "--limit", "2"],
      "session ledger page 1",
      (raw) => ledgerPageResponseSchema.parse(raw),
    );
    assert.equal(ledgerPage.items.length, 2);
    assert.ok(ledgerPage.nextCursor !== undefined);

    const turn1DetailRaw = await runStarHub(
      hubA,
      ["turn", turn1Id],
      "turn 1 detail raw",
      (raw) => asObjectRecord(raw, "turn 1 detail raw"),
    );
    for (const removedKey of [
      "session",
      "toolCalls",
      "transcriptEntries",
      "transcriptEntriesTotalCount",
      "nextTranscriptCursor",
      "milestones",
      "usageLedger",
    ]) {
      assert.equal(
        removedKey in turn1DetailRaw,
        false,
        `star-hub turn must omit slimmed field '${removedKey}'`,
      );
    }
    const turn1Detail = hubTurnDetailResponseSchema.parse(turn1DetailRaw);
    assert.equal(turn1Detail.turn.turnId, turn1Id);
    assert.equal(turn1Detail.turn.promptText, turn1Prompt);
    assert.equal(turn1Detail.sessionContext.sessionId, sessionId);
    assert.equal("summaryStatus" in turn1Detail.sessionContext, false);
    assert.equal("latestTurnId" in turn1Detail.sessionContext, false);
    assert.equal("latestTurnStatus" in turn1Detail.sessionContext, false);
    const turn3Detail = await runStarHub(
      hubA,
      ["turn", turn3Id],
      "turn 3 detail",
      (raw) => hubTurnDetailResponseSchema.parse(raw),
    );
    assert.equal(turn3Detail.turn.turnId, turn3Id);
    assert.equal(turn3Detail.turn.hasTranscriptGap, true);

    const postRestartToolDetail = await runStarHub(
      hubA,
      ["tool", turn3Id, tcTurn3Unlinked.toolCallId],
      "post-restart tool unlinked",
      (raw) => toolCallDetailResponseSchema.parse(raw),
    );
    assert.equal(postRestartToolDetail.input.state, "present");
    assert.equal(postRestartToolDetail.output.state, "unlinked");

    // Cross-end logs parity AFTER source daemon has stopped cleanly and Hub restarted:
    // parse both `star logs` and `star-hub logs` stdout via the exact same JSONL parser.
    const hubABaseUrl = hubA.baseUrl;
    const hubAReadToken = hubA.readToken;
    const starHubEnv = nodeCtx.starHubEnv;
    const runHubLogs = (args: readonly string[]) =>
      runCliSubprocess(
        starHubBinPath,
        ["logs", ...args, "--hub-url", hubABaseUrl, "--token", hubAReadToken],
        {
          cwd: starHubInstallDir,
          env: starHubEnv,
          redactSecrets: secrets,
        },
      );

    const hubSessionLogsAllRes = await runHubLogs([
      sessionId,
      "--after-seq",
      "0",
    ]);
    assert.equal(hubSessionLogsAllRes.exitCode, 0, hubSessionLogsAllRes.stderr);
    const hubSessionLogsAll = parseMilestoneLogStream(
      hubSessionLogsAllRes.stdout,
      "star-hub logs session --after-seq 0",
    );
    assert.equal(hubSessionLogsAll.streamSuccessCount, 1);
    assert.equal(hubSessionLogsAll.lastKind, "streamSuccess");
    assert.ok(
      hubSessionLogsAll.events.some(
        (m) => m.kind === "session.created" && m.turnId === undefined,
      ),
      "Hub logs must retain session.created without turnId",
    );
    assert.ok(
      hubSessionLogsAll.events.some(
        (m) => m.kind === "session.closed" && m.turnId === undefined,
      ),
      "Hub logs must retain session.closed without turnId",
    );
    assert.deepStrictEqual(
      hubSessionLogsAll.events,
      localSessionLogsAll.events,
    );

    const hubTurn1LogsRes = await runHubLogs([turn1Id, "--after-seq", "0"]);
    assert.equal(hubTurn1LogsRes.exitCode, 0, hubTurn1LogsRes.stderr);
    const hubTurn1Logs = parseMilestoneLogStream(
      hubTurn1LogsRes.stdout,
      "star-hub logs turn1",
    );
    assert.equal(hubTurn1Logs.streamSuccessCount, 1);
    assert.deepStrictEqual(hubTurn1Logs.events, localTurn1Logs.events);

    const hubLogsTailRes = await runHubLogs([sessionId, "--tail", "3"]);
    assert.equal(hubLogsTailRes.exitCode, 0, hubLogsTailRes.stderr);
    const hubLogsTail = parseMilestoneLogStream(
      hubLogsTailRes.stdout,
      "star-hub logs --tail 3",
    );
    assert.equal(hubLogsTail.streamSuccessCount, 1);
    assert.deepStrictEqual(hubLogsTail.events, localLogsTail.events);

    const hubLogsResumeRes = await runHubLogs([
      sessionId,
      "--after-seq",
      String(resumeSeqBoundary),
    ]);
    assert.equal(hubLogsResumeRes.exitCode, 0, hubLogsResumeRes.stderr);
    const hubLogsResume = parseMilestoneLogStream(
      hubLogsResumeRes.stdout,
      "star-hub logs --after-seq",
    );
    assert.equal(hubLogsResume.streamSuccessCount, 1);
    assert.deepStrictEqual(hubLogsResume.events, localLogsResume.events);

    const hubLogsEmptyRes = await runHubLogs([
      sessionId,
      "--after-seq",
      "999999",
    ]);
    assert.equal(hubLogsEmptyRes.exitCode, 0, hubLogsEmptyRes.stderr);
    const hubLogsEmpty = parseMilestoneLogStream(
      hubLogsEmptyRes.stdout,
      "star-hub logs empty",
    );
    assert.equal(hubLogsEmpty.events.length, 0);
    assert.equal(hubLogsEmpty.streamSuccessCount, 1);

    const hubLogsTextRes = await runHubLogs([
      sessionId,
      "--tail",
      "2",
      "--output",
      "text",
    ]);
    assert.equal(hubLogsTextRes.exitCode, 0, hubLogsTextRes.stderr);
    assert.match(hubLogsTextRes.stdout, /^\[seq=\d+\]/mu);
    assert.equal(hubLogsTextRes.stdout.includes("streamSuccess"), false);

    const hubLogsFollowRejected = await runHubLogs([sessionId, "--follow"]);
    assert.equal(hubLogsFollowRejected.exitCode, 2);
    assert.equal(hubLogsFollowRejected.stdout, "");

    const hubLogsUnknownId = await runHubLogs(["ses_unknown_e2e_999"]);
    assert.equal(hubLogsUnknownId.exitCode, 1);
    assert.equal(hubLogsUnknownId.stdout.includes("streamSuccess"), false);

    const transcriptPage = await runStarHub(
      hubA,
      ["transcript", sessionId, "--limit", "500"],
      "session transcript",
      (raw) => transcriptPageResponseSchema.parse(raw),
    );
    const assistantIndex = transcriptPage.items.find(
      (entry) => entry.kind === "assistant_message",
    );
    const gapIndex = transcriptPage.items.find((entry) => entry.kind === "gap");
    const attachmentIndex = transcriptPage.items.find(
      (entry) => entry.kind === "attachment",
    );
    assert.ok(assistantIndex !== undefined);
    assert.ok(gapIndex !== undefined);
    assert.ok(attachmentIndex?.attachment !== undefined);

    const assistantEntry = await runStarHub(
      hubA,
      ["entry", assistantIndex.entryId],
      "assistant entry",
      (raw) => transcriptRecordSchema.parse(raw),
    );
    assert.ok(assistantEntry.contentText?.includes("Fake ACP response"));

    const gapEntry = await runStarHub(
      hubA,
      ["entry", gapIndex.entryId],
      "gap entry",
      (raw) => transcriptRecordSchema.parse(raw),
    );
    assert.equal(gapEntry.completeness, "missing_gap");

    const downloadedAttPath = path.join(nodeCtx.rootDir, "dl-attachment.bin");
    const attResult = await runCliSubprocess(
      starHubBinPath,
      [
        "attachment",
        attachmentIndex.attachment.attachmentId,
        "--out",
        downloadedAttPath,
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.readToken,
      ],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(attResult.exitCode, 0, attResult.stderr || attResult.stdout);
    const dlMeta = parseAttachmentDownloadOutput(
      attResult.stdout,
      "star-hub attachment",
    );
    const dlBytes = await readFile(downloadedAttPath);
    const expectedSha = createHash("sha256")
      .update(FAKE_ACP_ATTACHMENT_BYTES)
      .digest("hex");
    assert.equal(dlMeta.sha256, expectedSha);
    assert.equal(Buffer.compare(dlBytes, FAKE_ACP_ATTACHMENT_BYTES), 0);

    const diagnosticsResp = await runStarHub(
      hubA,
      ["diagnostics"],
      "diagnostics",
      (raw) => hubDiagnosticsSchema.parse(raw),
    );
    assert.ok(diagnosticsResp.storage.sessionsCount >= 5);
    assert.ok(diagnosticsResp.storage.turnsCount >= 6);
    assert.ok(diagnosticsResp.storage.transcriptGapsCount >= 1);
    assert.ok(
      diagnosticsResp.nodes.some((item) => item.nodeId === nodeCtx!.nodeId),
    );

    const exportDir = path.join(nodeCtx.rootDir, "export-initial");
    const movedExportDir = path.join(nodeCtx.rootDir, "export-relocated");
    const exportRes = await assertExportConflictAndCleanSibling({
      label: "star-hub export",
      exportDir,
      artifactFileName: "archive.jsonl",
      siblingName: "keep-hub.txt",
      siblingContent: "preserve-me-hub\n",
      expectedConflictVariant: "requestFailed",
      runExport: () =>
        runCliSubprocess(
          starHubBinPath,
          [
            "export",
            "--out",
            exportDir,
            "--node",
            nodeCtx!.nodeId,
            "--session",
            sessionId,
            "--hub-url",
            hubA!.baseUrl,
            "--token",
            hubA!.readToken,
          ],
          {
            cwd: starHubInstallDir,
            env: nodeCtx!.starHubEnv,
            redactSecrets: secrets,
          },
        ),
    });
    const exportSummary = parseExportSummaryOutput(
      exportRes.stdout,
      "star-hub export",
    );
    assert.equal(
      exportSummary.recordCountsByType.transcript_entry,
      localExportMeta.recordsCount,
    );
    assert.equal(exportSummary.gapsCount, localExportMeta.gapsCount);
    assert.equal(exportSummary.inlineAttachmentsDownloaded, 1);

    // Zero-record filtered export succeeds and protects its empty archive.jsonl against overwrite.
    const emptyHubExportDir = path.join(nodeCtx.rootDir, "hub-empty-export");
    const emptyHubExportRes = await assertExportConflictAndCleanSibling({
      label: "star-hub empty export",
      exportDir: emptyHubExportDir,
      artifactFileName: "archive.jsonl",
      siblingName: "keep-empty.txt",
      siblingContent: "keep-empty\n",
      expectedConflictVariant: "requestFailed",
      runExport: () =>
        runCliSubprocess(
          starHubBinPath,
          [
            "export",
            "--out",
            emptyHubExportDir,
            "--session",
            sessionId,
            "--from",
            "2099-01-01T00:00:00Z",
            "--to",
            "2099-01-01T01:00:00Z",
            "--hub-url",
            hubA!.baseUrl,
            "--token",
            hubA!.readToken,
          ],
          {
            cwd: starHubInstallDir,
            env: nodeCtx!.starHubEnv,
            redactSecrets: secrets,
          },
        ),
    });
    assert.equal(
      parseExportSummaryOutput(emptyHubExportRes.stdout, "empty hub export")
        .recordsCount,
      0,
    );

    // Hub --strict fails on gap session but passes on clean branch-protected session.
    const hubStrictGapRes = await runCliSubprocess(
      starHubBinPath,
      [
        "export",
        "--out",
        path.join(nodeCtx.rootDir, "hub-strict-gap"),
        "--session",
        sessionId,
        "--strict",
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.readToken,
      ],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(hubStrictGapRes.exitCode, 1);
    assert.equal(
      parseCliFailureEnvelope(
        hubStrictGapRes.stderr,
        "star-hub export --strict incomplete",
      ).data.code,
      "EXPORT_INCOMPLETE",
    );

    const hubStrictCleanRes = await runCliSubprocess(
      starHubBinPath,
      [
        "export",
        "--out",
        path.join(nodeCtx.rootDir, "hub-strict-clean"),
        "--session",
        wtBranchSessionId,
        "--strict",
        "--hub-url",
        hubA.baseUrl,
        "--token",
        hubA.readToken,
      ],
      {
        cwd: starHubInstallDir,
        env: nodeCtx.starHubEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(hubStrictCleanRes.exitCode, 0, hubStrictCleanRes.stderr);

    const verifiedExport = await moveAndVerifyOfflineExport({
      exportDir,
      movedExportDir,
      expectedSessionIds: [sessionId],
      expectedAttachmentContents: new Map([
        [FAKE_ACP_ATTACHMENT_NAME, FAKE_ACP_ATTACHMENT_BYTES],
      ]),
    });
    assert.ok(verifiedExport.gapRecordsCount >= 1);
    assert.equal(verifiedExport.verifiedAttachments.length, 1);
    assert.ok(
      verifiedExport.records.some(
        (record) =>
          record.recordType === "transcript_entry" &&
          record.kind === "assistant_message" &&
          record.contentText?.includes("Fake ACP response"),
      ),
    );

    const localExportAttBytes = await readFile(
      path.join(localSessionExportDir, localExportMeta.attachmentPaths[0]!),
    );
    assert.equal(
      Buffer.compare(localExportAttBytes, FAKE_ACP_ATTACHMENT_BYTES),
      0,
    );

    // 10. Standalone env-var-only star-hub query & export from an empty dir with zero star daemon/harnesses/agent mutation.
    const standaloneEmptyDir = await mkdtemp(
      path.join(tmpdir(), "star-hub-env-only-"),
    );
    try {
      const legacyUrlIgnoredCli = await runCliSubprocess(
        starHubBinPath,
        ["sessions", "--node", nodeCtx.nodeId],
        {
          cwd: standaloneEmptyDir,
          env: {
            ...nodeCtx.starHubEnv,
            STAR_HUB_URL: hubA.baseUrl,
            STAR_HUB_READ_TOKEN: hubA.readToken,
          },
          redactSecrets: secrets,
        },
      );
      assert.equal(legacyUrlIgnoredCli.exitCode, 1);
      assert.match(legacyUrlIgnoredCli.stderr, /MISSING_HUB_URL/u);

      const envHubVars = {
        ...nodeCtx.starHubEnv,
        STAR_HUB_READ_URL: hubA.baseUrl,
        STAR_HUB_READ_TOKEN: hubA.readToken,
      };
      const envSessionsCli = await runCliSubprocess(
        starHubBinPath,
        ["sessions", "--node", nodeCtx.nodeId],
        {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        envSessionsCli.exitCode,
        0,
        envSessionsCli.stderr || envSessionsCli.stdout,
      );
      const envSessions = parseCliDataEnvelope(
        envSessionsCli.stdout,
        "env-only star-hub sessions",
        (raw) => hubSessionsResponseSchema.parse(raw),
      );
      assert.ok(envSessions.items.some((s) => s.sessionId === sessionId));

      const envSessionCli = await runCliSubprocess(
        starHubBinPath,
        ["session", sessionId],
        {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        envSessionCli.exitCode,
        0,
        envSessionCli.stderr || envSessionCli.stdout,
      );
      const envSessionDetail = parseCliDataEnvelope(
        envSessionCli.stdout,
        "env-only star-hub session",
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(envSessionDetail.turnsCount, 3);

      const envTranscriptCli = await runCliSubprocess(
        starHubBinPath,
        ["transcript", sessionId, "--limit", "500"],
        {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        envTranscriptCli.exitCode,
        0,
        envTranscriptCli.stderr || envTranscriptCli.stdout,
      );
      const envTranscript = parseCliDataEnvelope(
        envTranscriptCli.stdout,
        "env-only star-hub transcript",
        (raw) => transcriptPageResponseSchema.parse(raw),
      );
      const envAssistantIdx = envTranscript.items.find(
        (e) => e.kind === "assistant_message",
      );
      assert.ok(envAssistantIdx !== undefined);

      const envEntryCli = await runCliSubprocess(
        starHubBinPath,
        ["entry", envAssistantIdx.entryId],
        {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        envEntryCli.exitCode,
        0,
        envEntryCli.stderr || envEntryCli.stdout,
      );
      const envEntry = parseCliDataEnvelope(
        envEntryCli.stdout,
        "env-only star-hub entry",
        (raw) => transcriptRecordSchema.parse(raw),
      );
      assert.ok(envEntry.contentText?.includes("Fake ACP response"));

      const envExportDir = path.join(standaloneEmptyDir, "exported");
      const envExportMovedDir = path.join(
        standaloneEmptyDir,
        "exported-relocated",
      );
      const envExportCli = await runCliSubprocess(
        starHubBinPath,
        ["export", "--session", sessionId, "--out", envExportDir],
        {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        },
      );
      assert.equal(
        envExportCli.exitCode,
        0,
        envExportCli.stderr || envExportCli.stdout,
      );
      const envExportVerified = await moveAndVerifyOfflineExport({
        exportDir: envExportDir,
        movedExportDir: envExportMovedDir,
        expectedSessionIds: [sessionId],
        expectedAttachmentContents: new Map([
          [FAKE_ACP_ATTACHMENT_NAME, FAKE_ACP_ATTACHMENT_BYTES],
        ]),
      });
      assert.equal(envExportVerified.verifiedAttachments.length, 1);

      // Ticket 26 Step 5: Standalone consumer with ONLY STAR_HUB_READ_TOKEN verifies
      // node state, session close vs post-close reclamation, turn daemonVersion & replyDeliveryStatus,
      // cross-session identical toolCallId isolation, bidirectional origins, ticket graph queries,
      // and all three offline moved exports.
      const runEnvHub = async <T>(
        args: readonly string[],
        label: string,
        parser: (raw: unknown) => T,
      ): Promise<T> => {
        const res = await runCliSubprocess(starHubBinPath, args, {
          cwd: standaloneEmptyDir,
          env: envHubVars,
          redactSecrets: secrets,
        });
        assert.equal(
          res.exitCode,
          0,
          `env-only star-hub ${label} failed: ${res.stderr || res.stdout}`,
        );
        return parseCliDataEnvelope(
          res.stdout,
          `env-only star-hub ${label}`,
          parser,
        );
      };

      // Session close & independent post-close worktree_reclamation facts.
      const outerHistory = await runEnvHub(
        ["execution-events", "--session", outerSessionId, "--limit", "100"],
        "execution-events outer session",
        (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
      );
      const outerSessionFacts: Extract<
        ArchiveFact,
        { readonly factType: "session_state" | "worktree_reclamation" }
      >[] = [];
      for (const item of outerHistory.items) {
        const rawFact = {
          factId: item.factId,
          factType: item.factType,
          nodeId: item.nodeId,
          observedAt: item.observedAt,
          contentSha256: item.contentSha256,
          subject: item.subject,
          payload: item.payload,
        };
        if (item.factType === "session_state") {
          outerSessionFacts.push(sessionStateFactSchema.parse(rawFact));
        } else if (item.factType === "worktree_reclamation") {
          outerSessionFacts.push(worktreeReclamationFactSchema.parse(rawFact));
        }
      }
      const closeFact = outerSessionFacts.find(
        (
          item,
        ): item is Extract<
          (typeof outerSessionFacts)[number],
          { readonly factType: "session_state" }
        > =>
          item.factType === "session_state" &&
          item.payload.lifecycle === "closed",
      );
      const reclaimFact = outerSessionFacts.find(
        (
          item,
        ): item is Extract<
          (typeof outerSessionFacts)[number],
          { readonly factType: "worktree_reclamation" }
        > =>
          item.factType === "worktree_reclamation" &&
          item.payload.outcome === "reclaimed",
      );
      assert.ok(closeFact !== undefined, "Missing closed session_state fact");
      assert.equal(
        closeFact.payload.workspace.worktreeRetained,
        true,
        "Close fact must retain worktreeRetained=true (shared_in_use)",
      );
      assert.equal(
        closeFact.payload.workspace.worktreeRetainedReason,
        "shared_in_use",
      );
      assert.ok(
        reclaimFact !== undefined,
        "Missing independent worktree_reclamation fact",
      );
      assert.notEqual(reclaimFact.factId, closeFact.factId);
      assert.equal(reclaimFact.payload.outcome, "reclaimed");
      assert.equal(
        reclaimFact.payload.reclamation.commitHash,
        outerCommittedSha,
      );
      assert.equal(
        reclaimFact.payload.reclamation.preservedGitRef,
        `refs/star/sessions/${outerSessionId}`,
      );

      // Finalized explicit_keep worktree reclamation fact for single-session `sessionId`.
      const singleKeepEvents = await runEnvHub(
        [
          "execution-events",
          "--kind",
          "worktree_reclamation",
          "--session",
          sessionId,
        ],
        "execution-events single session explicit keep",
        (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
      );
      assert.ok(
        singleKeepEvents.items.some(
          (item) =>
            item.factType === "worktree_reclamation" &&
            item.payload.outcome === "retained" &&
            item.payload.final === true &&
            item.payload.retentionReason === "explicit_keep",
        ),
        `Expected final explicit_keep fact for ${sessionId}`,
      );

      // Turn daemonVersion, replyDeliveryStatus, and running+completed turn_observation history.
      const outerTurn1Detail = await runEnvHub(
        ["turn", outerTurn1Id],
        "turn outerTurn1",
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      assert.equal(outerTurn1Detail.turn.daemonVersion, starVersion);
      assert.equal(outerTurn1Detail.turn.replyDeliveryStatus, "delivered");
      const outerTurn1History = await runEnvHub(
        [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          outerTurn1Id,
        ],
        "execution-events outerTurn1",
        (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
      );
      const outerTurn1Statuses = new Set(
        outerTurn1History.items.map((item) => item.payload.status),
      );
      assert.ok(
        outerTurn1Statuses.has("running") &&
          outerTurn1Statuses.has("completed"),
        `Expected running and completed observations for outerTurn1, got ${[...outerTurn1Statuses].join(", ")}`,
      );

      // Cross-session identical toolCallId isolation and observation history.
      const outerSharedTool = await runEnvHub(
        ["tool", outerReviewTurnId, sharedToolCallId],
        "tool outer sharedToolCallId",
        (raw) => toolCallDetailResponseSchema.parse(raw),
      );
      const childSharedTool = await runEnvHub(
        ["tool", childTurnId, sharedToolCallId],
        "tool child sharedToolCallId",
        (raw) => toolCallDetailResponseSchema.parse(raw),
      );
      assert.equal(outerSharedTool.toolCall.sessionId, outerSessionId);
      assert.equal(outerSharedTool.toolCall.turnId, outerReviewTurnId);
      assert.equal(childSharedTool.toolCall.sessionId, childSessionId);
      assert.equal(childSharedTool.toolCall.turnId, childTurnId);
      assert.notDeepStrictEqual(
        outerSharedTool.transcriptEntryIds,
        childSharedTool.transcriptEntryIds,
      );
      const outerSharedToolHist = await runEnvHub(
        [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          outerSessionId,
          "--turn",
          outerReviewTurnId,
          "--tool-call",
          sharedToolCallId,
        ],
        "execution-events outer sharedToolCallId",
        (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
      );
      const childSharedToolHist = await runEnvHub(
        [
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          childSessionId,
          "--turn",
          childTurnId,
          "--tool-call",
          sharedToolCallId,
        ],
        "execution-events child sharedToolCallId",
        (raw) => hubExecutionEventsPageResponseSchema.parse(raw),
      );
      assert.ok(outerSharedToolHist.items.length >= 1);
      assert.ok(childSharedToolHist.items.length >= 1);
      assert.ok(
        outerSharedToolHist.items.every(
          (i) =>
            i.sessionId === outerSessionId && i.toolCallId === sharedToolCallId,
        ),
      );
      assert.ok(
        childSharedToolHist.items.every(
          (i) =>
            i.sessionId === childSessionId && i.toolCallId === sharedToolCallId,
        ),
      );

      // Bidirectional dispatchOrigin checks.
      const childSessionDetail = await runEnvHub(
        ["session", childSessionId],
        "session childSessionId",
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(
        childSessionDetail.session.dispatchOrigin?.sessionId,
        outerSessionId,
      );
      assert.equal(
        childSessionDetail.session.dispatchOrigin?.turnId,
        outerTurn1Id,
      );
      const childTurn1Detail = await runEnvHub(
        ["turn", childTurnId],
        "turn childTurnId",
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      assert.equal(
        childTurn1Detail.turn.dispatchOrigin?.sessionId,
        outerSessionId,
      );
      assert.equal(childTurn1Detail.turn.dispatchOrigin?.turnId, outerTurn1Id);
      const dispatchedFromOuterTurn = await runEnvHub(
        ["dispatched", outerTurn1Id],
        "dispatched outerTurn1",
        (raw) => hubDispatchedPageResponseSchema.parse(raw),
      );
      assert.ok(
        dispatchedFromOuterTurn.items.some(
          (i) => i.childSessionId === childSessionId && i.childArchived,
        ),
      );
      const dispatchedFromOuterSes = await runEnvHub(
        ["dispatched", outerSessionId],
        "dispatched outerSession",
        (raw) => hubDispatchedPageResponseSchema.parse(raw),
      );
      assert.ok(
        dispatchedFromOuterSes.items.some(
          (i) => i.childSessionId === childSessionId && i.childArchived,
        ),
      );

      // Bidirectional ticketChangeOrigin checks (4 tickets written; 09/14/15 excluded).
      const turnTicketChanges = await runEnvHub(
        ["tickets", "history", "--turn", outerTurn1Id],
        "tickets history outerTurn1",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.deepStrictEqual(
        turnTicketChanges.items
          .flatMap((obs) => obs.items.map((i) => i.ticketId))
          .toSorted(),
        ["10", "11", "12", "13"],
      );
      const childPauseChanges = await runEnvHub(
        ["tickets", "history", "--turn", childPauseTurnId],
        "tickets history childPauseTurn",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.equal(childPauseChanges.items.length, 0);
      const outerSyncTurnChanges = await runEnvHub(
        ["tickets", "history", "--turn", outerSyncTurnId],
        "tickets history outerSyncTurn",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.equal(outerSyncTurnChanges.items.length, 0);
      const ordinaryTurnChanges = await runEnvHub(
        ["tickets", "history", "--turn", ordinaryTurnId],
        "tickets history ordinaryTurn",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.deepStrictEqual(
        ordinaryTurnChanges.items.flatMap((obs) =>
          obs.items.map((i) => i.ticketId),
        ),
        ["17"],
      );
      assert.equal(
        ordinaryTurnChanges.items[0]?.ticketChangeOrigin?.sessionId,
        ordinarySessionId,
      );
      assert.equal(
        ordinaryTurnChanges.items[0]?.ticketChangeOrigin?.turnId,
        ordinaryTurnId,
      );
      const missingHubObsJsonRes = await runCliSubprocess(
        starHubBinPath,
        ["tickets", "observation", "obs_does_not_exist"],
        { cwd: standaloneEmptyDir, env: envHubVars, redactSecrets: secrets },
      );
      assert.equal(missingHubObsJsonRes.exitCode, 1);
      const missingHubObsErr = parseCliFailureEnvelope(
        missingHubObsJsonRes.stderr,
        "star-hub missing observation",
      );
      assert.equal(
        typeof missingHubObsErr.data.recommendedAction,
        "string",
        "Expected recommendedAction string on missing observation",
      );
      assert.match(
        missingHubObsErr.data.recommendedAction as string,
        /star-hub tickets history/u,
      );
      const missingHubObsTextRes = await runCliSubprocess(
        starHubBinPath,
        ["tickets", "observation", "obs_does_not_exist", "--output", "text"],
        { cwd: standaloneEmptyDir, env: envHubVars, redactSecrets: secrets },
      );
      assert.equal(missingHubObsTextRes.exitCode, 1);
      assert.equal(
        missingHubObsTextRes.stderr.includes(
          `Next: ${String(missingHubObsErr.data.recommendedAction)}`,
        ),
        true,
      );

      // Filtered ticket history returns only the matched item; tickets observation recovers full batch.
      const ticket10Filtered = await runEnvHub(
        ["tickets", "history", "--graph", ticketGraphId, "--ticket", "10"],
        "tickets history filtered ticket 10",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      const ticket10WriteObs = ticket10Filtered.items.find(
        (obs) => obs.ticketChangeOrigin?.turnId === outerTurn1Id,
      );
      assert.ok(
        ticket10WriteObs !== undefined,
        "Expected write observation matching ticket 10",
      );
      assert.deepStrictEqual(
        ticket10WriteObs.items.map((i) => i.ticketId),
        ["10"],
      );
      const fullBatchObs = await runEnvHub(
        [
          "tickets",
          "observation",
          ticket10WriteObs.factId,
          "--include-content",
        ],
        "tickets observation full batch context",
        (raw) => hubTicketObservationDetailResponseSchema.parse(raw),
      );
      assert.deepStrictEqual(
        fullBatchObs.items.map((i) => i.ticketId).toSorted(),
        ["10", "11", "12", "13"],
      );
      assert.ok(
        fullBatchObs.items.every(
          (i) => typeof i.content === "string" && i.content.length > 0,
        ),
      );

      // Post-enable reuse-only init observation recorded on Hub A as partial_write (no empty manifest).
      const hubReusedHistory = await runEnvHub(
        ["tickets", "history", "--graph", hubReusedGraphId],
        "tickets history hub reused graph init",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.equal(hubReusedHistory.items.length, 1);
      const hubReusedInitObs = hubReusedHistory.items[0]!;
      assert.equal(hubReusedInitObs.operation, "init");
      assert.equal(hubReusedInitObs.completeness, "partial_write");
      assert.equal(hubReusedInitObs.manifestTicketIdsCount, undefined);
      assert.equal(hubReusedInitObs.totalItemsCount, 0);
      assert.deepStrictEqual(hubReusedInitObs.items, []);
      const hubReusedInitDetail = await runEnvHub(
        ["tickets", "observation", hubReusedInitObs.factId],
        "tickets observation hub reused graph init",
        (raw) => hubTicketObservationDetailResponseSchema.parse(raw),
      );
      assert.equal(hubReusedInitDetail.completeness, "partial_write");
      assert.equal(hubReusedInitDetail.manifestTicketIds, undefined);
      assert.deepStrictEqual(hubReusedInitDetail.items, []);

      // Ticket graph queries: graphs, list, history (Version Gamma only), observations.
      const graphsPage = await runEnvHub(
        ["tickets", "graphs", "--node", nodeCtx.nodeId],
        "tickets graphs",
        (raw) => hubTicketGraphsPageResponseSchema.parse(raw),
      );
      assert.ok(
        graphsPage.items.some((g) => g.ticketGraphId === ticketGraphId),
      );
      const graphTickets = await runEnvHub(
        ["tickets", "list", ticketGraphId, "--node", nodeCtx.nodeId],
        "tickets list",
        (raw) => hubGraphTicketsPageResponseSchema.parse(raw),
      );
      const archivedTicketIds = new Set(
        graphTickets.items.map((t) => t.ticketId),
      );
      for (const expectedTid of ["05", "09", "10", "11", "12", "13", "16"]) {
        assert.ok(
          archivedTicketIds.has(expectedTid),
          `Expected archived ticket '${expectedTid}' in Hub tickets list`,
        );
      }
      assert.equal(archivedTicketIds.has("14"), false);
      assert.equal(archivedTicketIds.has("15"), false);

      const ticket05HubHistory = await runEnvHub(
        [
          "tickets",
          "history",
          "--graph",
          ticketGraphId,
          "--ticket",
          "05",
          "--include-content",
        ],
        "tickets history 05",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      const ticket05Contents = ticket05HubHistory.items
        .flatMap((obs) => obs.items.map((i) => i.content ?? ""))
        .join("\n");
      assert.ok(ticket05Contents.includes("BODY_GAMMA_POST_ENABLE"));
      assert.equal(ticket05Contents.includes("BODY_ALPHA_PRE_ENABLE"), false);
      assert.equal(ticket05Contents.includes("BODY_BETA_PRE_ENABLE"), false);

      const graphObservations = await runEnvHub(
        ["tickets", "history", "--graph", ticketGraphId],
        "tickets history graph observations",
        (raw) => hubTicketHistoryPageResponseSchema.parse(raw),
      );
      assert.ok(
        graphObservations.items.some(
          (obs) =>
            obs.operation === "sync" &&
            obs.completeness === "complete_manifest",
        ),
      );
      for (let i = 0; i < graphObservations.items.length; i += 1) {
        const obs = graphObservations.items[i]!;
        assert.equal("observationId" in obs, false);
        if (i > 0) {
          const prev = graphObservations.items[i - 1]!;
          const prevMs = Date.parse(prev.observedAt);
          const currMs = Date.parse(obs.observedAt);
          assert.ok(
            prevMs > currMs || (prevMs === currMs && prev.factId > obs.factId),
            "Expected Hub tickets history ordered descending by observedAt then factId",
          );
        }
      }

      // Export 1: Execution-window export excludes ticket records, includes read-only review turn,
      // and keeps cross-session identical toolCallIds distinct by (sessionId, toolCallId).
      const execWinExportDir = path.join(standaloneEmptyDir, "exec-win-export");
      const execWinMovedDir = path.join(
        standaloneEmptyDir,
        "exec-win-export-moved",
      );
      const execWinRes = await runCliSubprocess(
        starHubBinPath,
        ["export", "--node", nodeCtx.nodeId, "--out", execWinExportDir],
        { cwd: standaloneEmptyDir, env: envHubVars, redactSecrets: secrets },
      );
      assert.equal(
        execWinRes.exitCode,
        0,
        execWinRes.stderr || execWinRes.stdout,
      );
      const execWinVerified = await moveAndVerifyOfflineArchiveExport({
        exportDir: execWinExportDir,
        movedExportDir: execWinMovedDir,
        expectedSessionIds: [outerSessionId, childSessionId],
        expectedTurnIds: [
          outerTurn1Id,
          outerReviewTurnId,
          outerSyncTurnId,
          childTurnId,
          childPauseTurnId,
          childOutageTurnId,
        ],
        forbiddenRecordTypes: TICKET_EXPORT_RECORD_TYPES,
      });
      assert.ok(
        execWinVerified.toolCallKeys.includes(
          `${outerSessionId}\0${sharedToolCallId}`,
        ),
      );
      assert.ok(
        execWinVerified.toolCallKeys.includes(
          `${childSessionId}\0${sharedToolCallId}`,
        ),
      );

      // Export 2: Ticket-window export excludes all execution records.
      const tktWinExportDir = path.join(standaloneEmptyDir, "tkt-win-export");
      const tktWinMovedDir = path.join(
        standaloneEmptyDir,
        "tkt-win-export-moved",
      );
      const tktWinRes = await runCliSubprocess(
        starHubBinPath,
        [
          "tickets",
          "export",
          "--node",
          nodeCtx.nodeId,
          "--graph",
          ticketGraphId,
          "--out",
          tktWinExportDir,
        ],
        { cwd: standaloneEmptyDir, env: envHubVars, redactSecrets: secrets },
      );
      assert.equal(tktWinRes.exitCode, 0, tktWinRes.stderr || tktWinRes.stdout);
      const tktWinVerified = await moveAndVerifyOfflineArchiveExport({
        exportDir: tktWinExportDir,
        movedExportDir: tktWinMovedDir,
        forbiddenRecordTypes: EXECUTION_EXPORT_RECORD_TYPES,
      });
      assert.equal(tktWinVerified.verifiedAttachments.length, 0);
      assert.equal(tktWinVerified.sessionIds.length, 0);
      assert.equal(tktWinVerified.turnIds.length, 0);

      // Local CLI contract rejections on unified `star-hub tickets export`.
      for (const invalidExport of [
        {
          label: "--include-write-turns without --graph",
          args: ["--include-write-turns"],
          outDir: path.join(standaloneEmptyDir, "bad-export-no-graph"),
        },
        {
          label: "--include-write-turns with --node",
          args: [
            "--graph",
            ticketGraphId,
            "--include-write-turns",
            "--node",
            nodeCtx.nodeId,
          ],
          outDir: path.join(standaloneEmptyDir, "bad-export-with-node"),
        },
        {
          label: "--include-write-turns with --from",
          args: [
            "--graph",
            ticketGraphId,
            "--include-write-turns",
            "--from",
            "2026-01-01T00:00:00Z",
          ],
          outDir: path.join(standaloneEmptyDir, "bad-export-with-from"),
        },
        {
          label: "--include-write-turns with --to",
          args: [
            "--graph",
            ticketGraphId,
            "--include-write-turns",
            "--to",
            "2026-12-31T23:59:59Z",
          ],
          outDir: path.join(standaloneEmptyDir, "bad-export-with-to"),
        },
      ]) {
        const badRes = await runCliSubprocess(
          starHubBinPath,
          [
            "tickets",
            "export",
            ...invalidExport.args,
            "--out",
            invalidExport.outDir,
          ],
          { cwd: standaloneEmptyDir, env: envHubVars, redactSecrets: secrets },
        );
        assertUsageFailureEnvelope(
          badRes,
          `tickets export ${invalidExport.label}`,
        );
        assert.equal(
          existsSync(invalidExport.outDir),
          false,
          `${invalidExport.label} must not create outDir`,
        );
      }
      const tktWinMarkdown = tktWinVerified.records
        .filter(
          (
            r,
          ): r is Extract<
            (typeof tktWinVerified.records)[number],
            { readonly recordType: "ticket_change" }
          > => r.recordType === "ticket_change",
        )
        .map((r) => r.markdownText ?? "")
        .join("\n");
      assert.ok(tktWinMarkdown.includes("BODY_GAMMA_POST_ENABLE"));
      assert.ok(tktWinMarkdown.includes("OUTAGE_QUEUED_16"));
      assert.equal(tktWinMarkdown.includes("BODY_ALPHA_PRE_ENABLE"), false);
      assert.equal(tktWinMarkdown.includes("BODY_BETA_PRE_ENABLE"), false);
      assert.equal(tktWinMarkdown.includes("PAUSE_ONLY_LOCAL_14"), false);
      assert.equal(
        tktWinMarkdown.includes("PAUSE_FROM_ARCHIVED_SESSION_15"),
        false,
      );

      // Export 3: Per-graph export with duplicate overwrite guard (EXPORT_DESTINATION_EXISTS),
      // 4 ticket changes -> 1 turn -> >= 2 turn_observation -> 1 unique sparse usage_ledger,
      // inline attachment byte/SHA-256 verification, and exclusion of read-only review turn & ticket 09.
      const graphExportDir = path.join(standaloneEmptyDir, "graph-export");
      const graphMovedDir = path.join(standaloneEmptyDir, "graph-export-moved");
      await assertExportConflictAndCleanSibling({
        label: "star-hub tickets export --include-write-turns",
        exportDir: graphExportDir,
        artifactFileName: "archive.jsonl",
        siblingName: "keep-graph.txt",
        siblingContent: "preserve-graph-sibling\n",
        expectedConflictVariant: "requestFailed",
        runExport: () =>
          runCliSubprocess(
            starHubBinPath,
            [
              "tickets",
              "export",
              "--graph",
              ticketGraphId,
              "--include-write-turns",
              "--out",
              graphExportDir,
            ],
            {
              cwd: standaloneEmptyDir,
              env: envHubVars,
              redactSecrets: secrets,
            },
          ),
      });
      const graphVerified = await moveAndVerifyOfflineArchiveExport({
        exportDir: graphExportDir,
        movedExportDir: graphMovedDir,
        expectedAttachmentContents: new Map([
          [FAKE_ACP_ATTACHMENT_NAME, FAKE_ACP_ATTACHMENT_BYTES],
        ]),
        expectedTicketGraphDeduplication: {
          ticketGraphId,
          writeTurnId: outerTurn1Id,
          expectedTicketChangesCount: 4,
          minTurnObservationsCount: 2,
          expectedUsageLedgerCount: 1,
          requireSparseCostUnknown: true,
          excludedTurnIds: [
            outerReviewTurnId,
            outerSyncTurnId,
            childTurnId,
            childPauseTurnId,
            childOutageTurnId,
          ],
          excludedSessionIds: [childSessionId],
          excludedTicketIdsFromWriteTurn: ["09", "14", "15"],
        },
      });
      assert.equal(graphVerified.verifiedAttachments.length, 1);
      assert.equal(
        graphVerified.records.some(
          (r) =>
            r.recordType === "ticket_change" &&
            r.ticketId === "17" &&
            r.ticketChangeOrigin?.sessionId === ordinarySessionId &&
            r.ticketChangeOrigin?.turnId === ordinaryTurnId,
        ),
        true,
        "Expected ordinary managed session ticket 17 write-origin record in joint export",
      );
      assert.equal(
        graphVerified.records.some(
          (r) => r.recordType === "turn" && r.turnId === ordinaryTurnId,
        ),
        true,
        "Expected ordinary managed session turn exported via --include-write-turns",
      );
      const graphMarkdown = graphVerified.records
        .filter(
          (
            r,
          ): r is Extract<
            (typeof graphVerified.records)[number],
            { readonly recordType: "ticket_change" }
          > => r.recordType === "ticket_change",
        )
        .map((r) => r.markdownText ?? "")
        .join("\n");
      assert.ok(graphMarkdown.includes("BODY_GAMMA_POST_ENABLE"));
      assert.ok(graphMarkdown.includes("OUTAGE_QUEUED_16"));
      assert.equal(graphMarkdown.includes("BODY_ALPHA_PRE_ENABLE"), false);
      assert.equal(graphMarkdown.includes("BODY_BETA_PRE_ENABLE"), false);
      assert.equal(graphMarkdown.includes("PAUSE_ONLY_LOCAL_14"), false);
      assert.equal(
        graphMarkdown.includes("PAUSE_FROM_ARCHIVED_SESSION_15"),
        false,
      );

      assert.deepStrictEqual(
        await snapshotDirectoryTree(nodeCtx.hubHomeDir),
        initialHubHomeSnapshot,
        "Standalone star-hub usage must not modify caller Agent configuration",
      );
    } finally {
      await rm(standaloneEmptyDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }

    // 11. Local IPC protocol compatibility check via installed CLI and root/subpath SDK.
    const incompatStateDir = path.join(nodeCtx.rootDir, "incompat-state");
    const incompatSockPath = path.join(nodeCtx.rootDir, "inc.sock");
    const incompatServer = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            protocolVersion: 999,
            pid: process.pid,
            nodeId: "incompatible-e2e-node",
            daemonInstanceId: "dmn_incompatible_e2e",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      incompatServer.listen(incompatSockPath, () => resolve());
    });
    try {
      const incompatRoot = sdkModule.createRootStarClient({
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stateDir: incompatStateDir,
        socketPath: incompatSockPath,
      });
      const incompatClient = sdkModule.createStarClient({
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        stateDir: incompatStateDir,
        socketPath: incompatSockPath,
      });
      await assert.rejects(
        () => incompatRoot.getDaemonStatus(),
        (err) =>
          sdkModule.isStarClientError(err) &&
          err.category === "node_conflict" &&
          err.code === "PROTOCOL_INCOMPATIBLE",
      );
      await assert.rejects(
        () => incompatClient.startDaemon(),
        (err) =>
          sdkModule.isStarClientError(err) &&
          err.category === "node_conflict" &&
          err.code === "PROTOCOL_INCOMPATIBLE",
      );
      const incompatCliRes = await runCliSubprocess(starBinPath, ["models"], {
        cwd: nodeCtx.repoDir,
        env: {
          ...nodeCtx.starEnv,
          STAR_STATE_DIR: incompatStateDir,
          STAR_SOCKET_PATH: incompatSockPath,
        },
        redactSecrets: secrets,
      });
      assert.equal(incompatCliRes.exitCode, 1);
      assert.match(incompatCliRes.stderr, /PROTOCOL_INCOMPATIBLE/u);
      assert.equal(existsSync(incompatSockPath), true);
    } finally {
      await new Promise<void>((resolve) => {
        incompatServer.close(() => resolve());
      });
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    for (const [label, hubInstance] of [
      ["hubA", hubA],
      ["hubB", hubB],
    ] as const) {
      if (hubInstance === undefined) {
        continue;
      }
      const diagnostics = await hubInstance
        .captureDiagnostics(`${label}: ${reason}`)
        .catch(() => "");
      if (diagnostics.length > 0) {
        process.stderr.write(`${diagnostics}\n`);
      }
    }
    throw error;
  } finally {
    if (switchDaemonPid !== undefined && isPidAlive(switchDaemonPid)) {
      try {
        process.kill(switchDaemonPid, "SIGKILL");
      } catch {
        // Ignore already-exited daemon process.
      }
    }
    if (daemonPid !== undefined && isPidAlive(daemonPid)) {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        // Ignore already-exited daemon process.
      }
    }
    await switchCtx?.cleanup().catch(() => undefined);
    await nodeCtx?.cleanup().catch(() => undefined);
    if (fakeBinDir !== undefined) {
      await rm(fakeBinDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    await hubB?.cleanup().catch(() => undefined);
    await hubA?.cleanup().catch(() => undefined);
    await clis?.cleanup().catch(() => undefined);
  }
}
