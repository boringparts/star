import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { buildIsolatedPathWithoutHarnesses } from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";
import { runJourneys } from "./run-journeys.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return execFileSync(command, [...args], {
    cwd,
    ...(env !== undefined ? { env } : {}),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collectDtsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectDtsFiles(fullPath));
    } else if (entry.name.endsWith(".d.ts")) {
      results.push(fullPath);
    }
  }
  return results;
}

void test(
  "installs single packed star tarball in an empty consumer directory under Node 24.0.0 and completes session loop",
  { timeout: 180_000 },
  async () => {
    assert.equal(process.versions.node, "24.0.0");

    const sourceManifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      readonly bin: Readonly<Record<string, string>>;
      readonly version?: string;
    };
    const identity = cliCommandIdentity(sourceManifest);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "star-dist-test-"));
    try {
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");
      const consumerHome = path.join(tempRoot, "consumer-home");
      const npmCacheDir = path.join(tempRoot, "npm-cache");
      mkdirSync(unpackDir, { recursive: true });
      mkdirSync(consumerDir, { recursive: true });
      mkdirSync(consumerHome, { recursive: true });
      mkdirSync(npmCacheDir, { recursive: true });

      const tarballPath = path.join(tempRoot, "star.tgz");
      runExec("pnpm", ["pack", "--out", tarballPath], packageRoot);

      const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);
      assert.ok(entries.includes("package/dist/cli.js"));
      assert.ok(entries.includes("package/dist/main.js"));
      assert.ok(entries.includes("package/dist/daemon/entry.js"));
      assert.ok(entries.includes("package/dist/client/index.js"));
      assert.ok(entries.includes("package/dist/client/index.d.ts"));
      assert.ok(entries.includes("package/dist/tickets/index.js"));
      assert.ok(entries.includes("package/dist/tickets/index.d.ts"));
      assert.ok(entries.includes("package/dist/_protocol/index.js"));
      assert.ok(entries.includes("package/dist/_protocol/index.d.ts"));
      assert.ok(entries.includes("package/dist/_protocol/tickets.js"));
      assert.ok(entries.includes("package/dist/_protocol/tickets.d.ts"));
      assert.ok(entries.includes("package/package.json"));

      for (const entry of entries) {
        assert.equal(
          entry.startsWith("package/src/"),
          false,
          `Unexpected source entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.startsWith("package/test/"),
          false,
          `Unexpected test entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.includes("node_modules/"),
          false,
          `Unexpected node_modules entry in tarball: ${entry}`,
        );
      }

      runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);
      const packedManifest = JSON.parse(
        readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
      ) as {
        readonly name?: string;
        readonly version?: string;
        readonly private?: boolean;
        readonly license?: string;
        readonly repository?: {
          readonly type?: string;
          readonly url?: string;
          readonly directory?: string;
        };
        readonly publishConfig?: {
          readonly access?: string;
          readonly exports?: Readonly<Record<string, unknown>>;
        };
        readonly bin?: Readonly<Record<string, string>>;
        readonly types?: string;
        readonly exports?: Readonly<
          Record<
            string,
            {
              readonly source?: string;
              readonly types?: string;
              readonly default?: string;
            }
          >
        >;
        readonly engines?: { readonly node?: string };
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly optionalDependencies?: Readonly<Record<string, string>>;
        readonly peerDependencies?: Readonly<Record<string, string>>;
      };
      assert.equal(packedManifest.name, "@boringparts/star");
      assert.equal(packedManifest.version, sourceManifest.version);
      assert.equal(packedManifest.private, undefined);
      assert.equal(packedManifest.license, "MIT");
      assert.deepStrictEqual(packedManifest.repository, {
        type: "git",
        url: "git+https://github.com/boringparts/star.git",
        directory: "packages/star",
      });
      assert.equal(packedManifest.publishConfig?.access, "public");
      assert.deepStrictEqual(packedManifest.bin, {
        [identity.commandName]: "./dist/cli.js",
      });
      assert.equal(packedManifest.types, "./dist/client/index.d.ts");
      assert.equal(packedManifest.exports?.["."]?.source, undefined);
      assert.equal(
        packedManifest.exports?.["."]?.default,
        "./dist/client/index.js",
      );
      assert.equal(
        packedManifest.exports?.["."]?.types,
        "./dist/client/index.d.ts",
      );
      assert.equal(packedManifest.exports?.["./client"]?.source, undefined);
      assert.equal(
        packedManifest.exports?.["./client"]?.default,
        "./dist/client/index.js",
      );
      assert.equal(
        packedManifest.exports?.["./client"]?.types,
        "./dist/client/index.d.ts",
      );
      assert.equal(packedManifest.exports?.["./tickets"]?.source, undefined);
      assert.equal(
        packedManifest.exports?.["./tickets"]?.default,
        "./dist/tickets/index.js",
      );
      assert.equal(
        packedManifest.exports?.["./tickets"]?.types,
        "./dist/tickets/index.d.ts",
      );
      assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
      assert.equal(
        packedManifest.dependencies?.["@boringparts/cli-contract"],
        "0.8.0",
      );

      const forbiddenDtsReferencePattern =
        /\/\/\/\s*<reference\s+[^>]*types=["']node["']/u;
      const forbiddenDtsCodePattern =
        /\bNodeJS\b|\bBuffer\b|\bDaemonApi\b|\bDaemonClient\b|["']node:|@star\//u;
      const forbiddenInternalSourcePattern =
        /["'](?:\.\.?\/)+(?:src|rpc|daemon|storage|worktree|adapters|sync|cli|shared)(?:\/|\.[cm]?[jt]s["']|["'])/u;
      const relativeTsImportPattern =
        /(?:from\s+|import\s*\(\s*|import\s+)(["'])(\.\.?\/[^"']+?)(?<!\.d)\.ts\1/u;
      for (const dtsFile of collectDtsFiles(
        path.join(unpackDir, "package/dist"),
      )) {
        const dtsContent = readFileSync(dtsFile, "utf8");
        assert.equal(
          relativeTsImportPattern.test(dtsContent),
          false,
          `Relative .ts import extension found in ${dtsFile}:\n${dtsContent}`,
        );
      }
      for (const dtsFile of [
        ...collectDtsFiles(path.join(unpackDir, "package/dist/client")),
        ...collectDtsFiles(path.join(unpackDir, "package/dist/tickets")),
        ...collectDtsFiles(path.join(unpackDir, "package/dist/_protocol")),
      ]) {
        const dtsContent = readFileSync(dtsFile, "utf8");
        const dtsCode = dtsContent.replace(/\/\*[\s\S]*?\*\//gu, "");
        assert.equal(
          forbiddenDtsReferencePattern.test(dtsContent) ||
            forbiddenDtsCodePattern.test(dtsCode) ||
            forbiddenInternalSourcePattern.test(dtsCode),
          false,
          `Forbidden type leakage found in ${dtsFile}:\n${dtsContent}`,
        );
      }
      for (const dtsFile of [
        ...collectDtsFiles(path.join(unpackDir, "package/dist/client")),
        ...collectDtsFiles(path.join(unpackDir, "package/dist/tickets")),
      ]) {
        const dtsContent = readFileSync(dtsFile, "utf8");
        assert.equal(
          /@star\//u.test(dtsContent),
          false,
          `Public client declaration must not mention @star/* in ${dtsFile}:\n${dtsContent}`,
        );
      }
      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ] as const) {
        for (const [depName, specifier] of Object.entries(
          packedManifest[field] ?? {},
        )) {
          assert.equal(
            depName.startsWith("@star/"),
            false,
            `Packed ${field} must not contain workspace package ${depName}`,
          );
          assert.equal(
            specifier.startsWith("workspace:"),
            false,
            `Packed ${field}.${depName} must not contain workspace specifier ${specifier}`,
          );
        }
      }

      if (process.platform !== "win32") {
        const unpackedCliMode = statSync(
          path.join(unpackDir, "package/dist/cli.js"),
        ).mode;
        assert.notEqual(
          unpackedCliMode & 0o111,
          0,
          "dist/cli.js must be executable",
        );
      }

      writeFileSync(
        path.join(consumerDir, "package.json"),
        JSON.stringify({
          name: "isolated-cli-consumer",
          private: true,
          type: "module",
        }),
      );
      runExec(
        "npm",
        [
          "install",
          "--no-save",
          "--no-package-lock",
          "--ignore-scripts=false",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          tarballPath,
        ],
        consumerDir,
        {
          ...process.env,
          HOME: consumerHome,
          npm_config_cache: npmCacheDir,
        },
      );

      const packedBin = path.join(
        consumerDir,
        "node_modules",
        ".bin",
        identity.commandName,
      );
      assert.ok(
        existsSync(packedBin),
        `Missing installed binary: ${packedBin}`,
      );
      if (process.platform !== "win32") {
        assert.notEqual(
          statSync(packedBin).mode & 0o111,
          0,
          "Installed CLI binary must preserve executable bit",
        );
      }
      assert.equal(
        existsSync(path.join(consumerDir, "node_modules", "@star")),
        false,
        "Installed consumer node_modules must not contain any @star/* private packages",
      );
      const installedBoringParts = readdirSync(
        path.join(consumerDir, "node_modules", "@boringparts"),
      ).toSorted();
      assert.ok(
        installedBoringParts.includes("star"),
        `Expected @boringparts/star in node_modules/@boringparts, got: ${installedBoringParts.join(", ")}`,
      );
      for (const entry of installedBoringParts) {
        assert.ok(
          entry === "star" || entry === "cli-contract",
          `Unexpected package @boringparts/${entry} in isolated @boringparts/star install`,
        );
      }
      const installedCliContractManifest = JSON.parse(
        readFileSync(
          path.join(
            consumerDir,
            "node_modules",
            "@boringparts",
            "cli-contract",
            "package.json",
          ),
          "utf8",
        ),
      ) as { readonly version?: string };
      assert.equal(installedCliContractManifest.version, "0.8.0");

      // 1. Verify standalone TypeScript consumer (no @types/node, no @star/api, no @star/protocol, skipLibCheck: false).
      writeFileSync(
        path.join(consumerDir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "es2024",
              module: "nodenext",
              moduleResolution: "nodenext",
              strict: true,
              skipLibCheck: false,
              noEmit: true,
              types: [],
            },
            include: ["verify-consumer.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );
      writeFileSync(
        path.join(consumerDir, "verify-consumer.ts"),
        `import {
  createStarClient as createFromRoot,
  isStarClientError,
  StarClientError,
  type CloseReceipt,
  type CloseSessionResponse,
  type CreateSessionResult,
  type DaemonStatusResult,
  type DaemonStopBlockerReason,
  type DaemonStopResult,
  type DispatchAndWaitCallOptions,
  type DoctorInput,
  type DoctorResponse,
  type EffectiveArchiveSource,
  type ExportSessionInput,
  type ExportSessionResult,
  type GcResponse,
  type GetAttachmentBytesResult,
  type GetAttachmentFileResult,
  type GetQuotaInput,
  type HarnessQuotaState,
  type IgnoredLegacyUnknownTurn,
  type InterruptResponse,
  type InvokeAndWaitInput,
  type InvokeAndWaitResult,
  type InvokeResult,
  type LedgerPageResponse,
  type ListLedgerInput,
  type ListModelsInput,
  type ListSessionsResponse,
  type ListTranscriptInput,
  type ListTurnsInput,
  type MilestoneControlEvent,
  type MilestoneStreamFrame,
  type ModelsResponse,
  type NodeSetupAction,
  type NodeSetupInput,
  type NodeSetupResult,
  type QuotaRefreshOutcome,
  type QuotaResponse,
  type SendTurnAndWaitInput,
  type SendTurnAndWaitResult,
  type SendTurnResult,
  type SessionStatusResponse,
  type StarClient,
  type SubscribeMilestonesInput,
  type TranscriptEntryDetailResponse,
  type TranscriptPageResponse,
  type TurnStatusResponse,
  type TurnSummary,
  type TurnsPageResponse,
  type WaitForTurnsInput,
  type WaitResponse,
  type WorktreeRetentionReason,
} from "@boringparts/star";
import { createStarClient } from "@boringparts/star/client";
import {
  createStarTicketsClient,
  isStarTicketsError,
  StarTicketsError,
  type CheckTicketGraphResult,
  type InitTicketGraphResult,
  type ListTicketHistoryResult,
  type ListTicketsResult,
  type StarTicketsClient,
  type SyncTicketGraphResult,
  type TicketGraphIssue,
  type TicketHistoryGap,
  type TicketHistoryObservation,
  type TicketListFilter,
  type UpdateTicketDepsResult,
  type UpdateTicketStatusFileState,
  type UpdateTicketStatusResult,
} from "@boringparts/star/tickets";

const client: StarClient = createStarClient({ cwd: "/tmp" });
const rootClient: StarClient = createFromRoot({ cwd: "/tmp" });
const ticketsClient: StarTicketsClient = createStarTicketsClient({ cwd: "/tmp" });

async function exerciseTypes(): Promise<void> {
  const controller = new AbortController();
  const initialDaemon: DaemonStatusResult = await client.getDaemonStatus({
    signal: controller.signal,
  });
  void initialDaemon.running;
  const startedDaemon: DaemonStatusResult = await rootClient.startDaemon({
    signal: controller.signal,
  });
  void startedDaemon.nodeId;
  const restartedDaemon: DaemonStatusResult = await client.restartDaemon({
    signal: controller.signal,
  });
  void restartedDaemon.pid;
  const stopOutcome: DaemonStopResult = await rootClient.stopDaemon({
    signal: controller.signal,
  });
  const blockerReason: DaemonStopBlockerReason = "running_turn";
  const ignoredLegacy: readonly IgnoredLegacyUnknownTurn[] =
    stopOutcome.ignoredLegacyUnknownTurns;
  void blockerReason;
  void ignoredLegacy;
  const setupInput: NodeSetupInput = {
    hubUrl: "http://127.0.0.1:4310",
    ingestToken: "tok_typecheck",
  };
  const setupResult: NodeSetupResult = await client.configureNode(setupInput, {
    signal: controller.signal,
  });
  const setupAction: NodeSetupAction = setupResult.action;
  const setupSource: EffectiveArchiveSource = setupResult.effectiveSource;
  void setupAction;
  void setupSource;
  const created: CreateSessionResult = await client.createSession(
    {
      harness: "mcode",
      model: "acme/shared-model",
      workspace: "inherit",
      requestId: "req-type-create",
    },
    { signal: controller.signal },
  );
  if (created.session.summaryStatus === "created") {
    const sent: SendTurnResult = await rootClient.sendTurn({
      sessionId: created.session.sessionId,
      prompt: "hello",
      requestId: "req-type-send",
    });
    void sent.reused;
    void sent.turn.turnId;
  }
  const invoked: InvokeResult = await client.invoke({
    harness: "mcode",
    model: "acme/shared-model",
    effort: "low",
    workspace: "worktree",
    prompt: "hello",
  });
  void invoked.reused;
  const waitInput: WaitForTurnsInput = {
    ids: [invoked.session.sessionId, invoked.turn.turnId],
    mode: "all",
    timeoutMs: 5000,
  };
  const waited: WaitResponse = await client.waitForTurns(waitInput, {
    signal: controller.signal,
  });
  void waited.blockedByUnknown;
  void waited.timedOut;
  const dispatchWaitOpts: DispatchAndWaitCallOptions = {
    signal: controller.signal,
    settleSignal: controller.signal,
  };
  const sendWaitInput: SendTurnAndWaitInput = {
    sessionId: created.session.sessionId,
    prompt: "hello-and-wait",
    timeoutMs: 5000,
    interruptOnAbort: false,
  };
  const sentAndWaited: SendTurnAndWaitResult = await rootClient.sendTurnAndWait(
    sendWaitInput,
    dispatchWaitOpts,
  );
  void sentAndWaited.wait.satisfied;
  const invWaitInput: InvokeAndWaitInput = {
    harness: "mcode",
    model: "acme/shared-model",
    workspace: "inherit",
    prompt: "invoke-and-wait",
    timeoutMs: 5000,
    interruptOnAbort: true,
  };
  const invokedAndWaited: InvokeAndWaitResult = await client.invokeAndWait(
    invWaitInput,
    { signal: controller.signal },
  );
  void invokedAndWaited.wait.satisfied;
  const modelsInput: ListModelsInput = { cwd: "/tmp", refresh: false };
  const modelsResult: ModelsResponse = await client.listModels(modelsInput, {
    signal: controller.signal,
  });
  void modelsResult.observedCwd;
  const doctorInput: DoctorInput = { cwd: "/tmp", refresh: false };
  const doctorResult: DoctorResponse = await rootClient.doctor(doctorInput, {
    signal: controller.signal,
  });
  void doctorResult.harnessesSummary?.canDispatch;
  const quotaInput: GetQuotaInput = { refresh: true, harness: "codex" };
  const quotaResult: QuotaResponse = await client.getQuota(quotaInput, {
    signal: controller.signal,
  });
  const firstQuotaState: HarnessQuotaState | undefined =
    quotaResult.harnessStates[0];
  const outcomeVal: QuotaRefreshOutcome | undefined =
    firstQuotaState?.lastRefreshOutcome;
  void outcomeVal;
  void invokedAndWaited.turn.status;
  const list: ListSessionsResponse = await client.listSessions(
    { allRepos: true, includeClosed: true, limit: 20 },
    { signal: controller.signal },
  );
  const first = list.items[0];
  if (first !== undefined) {
    const ss: SessionStatusResponse = await rootClient.getSessionStatus({
      sessionId: first.sessionId,
    });
    const turnsInput: ListTurnsInput = { sessionId: first.sessionId, limit: 10 };
    const turnsPage: TurnsPageResponse = await client.listTurns(turnsInput, {
      signal: controller.signal,
    });
    const firstTurnSummary: TurnSummary | undefined = turnsPage.items[0];
    void firstTurnSummary?.hasPromptText;
    void firstTurnSummary?.hasResultText;
    void firstTurnSummary?.daemonVersion;
    void firstTurnSummary?.replyDeliveryStatus;
    void firstTurnSummary?.replyDeliveryDetail;
    void firstTurnSummary?.observationGaps;
    void invokedAndWaited.turn.daemonVersion;
    void invokedAndWaited.turn.replyDeliveryStatus;
    void invokedAndWaited.turn.observationGaps;
    if (ss.latestTurn !== undefined) {
      const ts: TurnStatusResponse = await client.getTurnStatus({
        turnId: ss.latestTurn.turnId,
      });
      const ir: InterruptResponse = await client.interrupt({
        sessionId: first.sessionId,
        turnId: ss.latestTurn.turnId,
      });
      void ts.turn.status;
      void ir.status;
    }
    const closed: CloseSessionResponse = await client.closeSession({
      sessionId: first.sessionId,
      force: false,
      keepWorktree: true,
    });
    const receipt: CloseReceipt = closed;
    const retainedReason: WorktreeRetentionReason | undefined =
      receipt.worktreeRetainedReason;
    void retainedReason;
    const txInput: ListTranscriptInput = {
      sessionId: first.sessionId,
      limit: 50,
    };
    const tx: TranscriptPageResponse = await client.listTranscript(txInput);
    const txByAny: TranscriptPageResponse = await rootClient.listTranscript({
      id: first.sessionId,
      limit: 50,
    });
    void txByAny.nextCursor;
    const firstEntry = tx.items[0];
    if (firstEntry !== undefined) {
      const detail: TranscriptEntryDetailResponse =
        await client.getTranscriptEntry({
          entryId: firstEntry.entryId,
          sessionId: first.sessionId,
        });
      void detail.contentText;
      if (firstEntry.attachment !== undefined) {
        const bytesRes: GetAttachmentBytesResult = await client.getAttachment({
          attachmentId: firstEntry.attachment.attachmentId,
        });
        const _raw: Uint8Array = bytesRes.bytes;
        void _raw;
        const fileRes: GetAttachmentFileResult = await rootClient.getAttachment({
          attachmentId: firstEntry.attachment.attachmentId,
          outputPath: "/tmp/out.bin",
        });
        void fileRes.outputPath;
      }
    }
    const ledgerInput: ListLedgerInput = {
      id: first.sessionId,
      limit: 10,
    };
    const ledger: LedgerPageResponse = await client.listLedger(ledgerInput);
    void ledger.quotaSnapshots;
    void ledger.nextCursor;
    const exportInput: ExportSessionInput = {
      sessionId: first.sessionId,
      outputDir: "/tmp/export-out",
      strict: true,
    };
    const exported: ExportSessionResult = await client.exportSession(
      exportInput,
      { signal: controller.signal },
    );
    void exported.complete;
    void exported.attachmentPaths;
    const subOpts: SubscribeMilestonesInput = {
      sessionId: first.sessionId,
      afterSeq: 0,
      tail: 10,
      follow: false,
    };
    for await (const frame of client.subscribeMilestones(subOpts, {
      signal: controller.signal,
    })) {
      const typedFrame: MilestoneStreamFrame = frame;
      if (typedFrame.kind === "control") {
        const ctrl: MilestoneControlEvent = typedFrame.control;
        void ctrl.lastSeq;
      } else {
        void typedFrame.event.sequence;
      }
    }
  }
  for await (const frame of rootClient.subscribeMilestones({ turnId: "trn_1" })) {
    void frame.kind;
  }
  const gcSummary: GcResponse = await client.gc({ idleMs: 0 });
  void gcSummary.evictedWorkerCount;
  try {
    await client.getStatus({ id: "ses_check" });
  } catch (error) {
    if (isStarClientError(error) || error instanceof StarClientError) {
      void error.category;
      void error.code;
    }
  }
  const initializedGraph: InitTicketGraphResult = await ticketsClient.initGraph({
    ticketsDir: "issues",
    completedStatuses: ["resolved"],
  });
  void initializedGraph.ticketGraphId;
  const checkedGraph: CheckTicketGraphResult = await ticketsClient.checkGraph();
  const checkedIssues: readonly TicketGraphIssue[] = checkedGraph.issues;
  void checkedIssues;
  const ticketFilter: TicketListFilter = "unblocked";
  const listedTickets: ListTicketsResult = await ticketsClient.listTickets({
    filter: ticketFilter,
    status: "open",
  });
  void listedTickets.items.length;
  const statusUpdated: UpdateTicketStatusResult =
    await ticketsClient.updateTicketStatus({
      ticketIds: ["01"],
      status: "resolved",
    });
  const statusFileState: UpdateTicketStatusFileState | undefined =
    statusUpdated.items[0]?.fileState;
  void statusFileState;
  void statusUpdated.items[0]?.error;
  void statusUpdated.items[0]?.completed;
  const depsUpdated: UpdateTicketDepsResult =
    await ticketsClient.updateTicketDeps({
      ticketId: "01",
      blockedBy: [],
    });
  void depsUpdated.blockedByAfter;
  void depsUpdated.historyRecorded;
  const maybeGap: TicketHistoryGap | undefined = depsUpdated.historyGap;
  void maybeGap;
  const historyPage: ListTicketHistoryResult = await ticketsClient.listHistory({
    ticketGraphId: initializedGraph.ticketGraphId,
    turnId: "trn_0123456789abcdef01234567",
    copyRoot: "/tmp",
    ticketId: "01",
    includeContent: true,
    limit: 10,
  });
  void historyPage.turnId;
  const firstObs: TicketHistoryObservation | undefined = historyPage.items[0];
  void firstObs?.factId;
  void firstObs?.originSessionId;
  void firstObs?.originTurnId;
  void firstObs?.originArchiveMode;
  void firstObs?.originArchiveHubUrl;
  void firstObs?.details?.manifestTicketIds;
  const syncedGraph: SyncTicketGraphResult = await ticketsClient.syncGraph();
  void syncedGraph.completeness;
  void syncedGraph.manifestTicketIds;
  void syncedGraph.gaps;
  try {
    await ticketsClient.listTickets({ filter: "unblocked" });
  } catch (error) {
    if (isStarTicketsError(error) || error instanceof StarTicketsError) {
      void error.category;
      void error.code;
    }
  }
}

void exerciseTypes;

// @ts-expect-error limit must be a number, not a string
void client.listSessions({ allRepos: true, limit: "10" });
// @ts-expect-error listTurns limit must be a number, not a string
void client.listTurns({ sessionId: "ses_1", limit: "10" });
// @ts-expect-error idleMs must be a number, not a string
void client.gc({ idleMs: "0" });
// @ts-expect-error sendTurn forbids overriding target model or harness
void client.sendTurn({ sessionId: "ses_1", prompt: "hi", model: "other" });
// @ts-expect-error createTicket was removed from StarTicketsClient
void ticketsClient.createTicket;
// @ts-expect-error showTicket was removed from StarTicketsClient
void ticketsClient.showTicket;
// @ts-expect-error sendTurn forbids overriding archiveMode on an existing session
void client.sendTurn({ sessionId: "ses_1", prompt: "hi", archiveMode: "local_only" });
// @ts-expect-error createSession requires valid workspace mode
void client.createSession({ harness: "mcode", model: "m", workspace: "invalid" });
// @ts-expect-error createSession forbids arbitrary Hub destination override
void client.createSession({ harness: "mcode", model: "m", workspace: "inherit", archiveHubUrl: "http://127.0.0.1:4310" });
// @ts-expect-error invoke forbids arbitrary Hub destination override
void client.invoke({ harness: "mcode", model: "m", workspace: "inherit", prompt: "hi", archiveHubUrl: "http://127.0.0.1:4310" });
// @ts-expect-error subscribeMilestones requires sessionId, turnId, or id
void client.subscribeMilestones({});
// @ts-expect-error waitForTurns rejects unknown mode
void client.waitForTurns({ ids: ["ses_1"], mode: "some" });
// @ts-expect-error sendTurnAndWait forbids overriding target model or harness
void client.sendTurnAndWait({ sessionId: "ses_1", prompt: "hi", model: "other" });
// Removed per-session localOnly and authOnly options must fail typechecking:
// @ts-expect-error localOnly was removed from CreateSessionInput
void client.createSession({ harness: "mcode", model: "m", workspace: "inherit", localOnly: true });
// @ts-expect-error localOnly was removed from InvokeInput
void client.invoke({ harness: "mcode", model: "m", workspace: "inherit", prompt: "hi", localOnly: true });
// @ts-expect-error localOnly was removed from InvokeAndWaitInput
void client.invokeAndWait({ harness: "mcode", model: "m", workspace: "inherit", prompt: "hi", localOnly: true });
// @ts-expect-error authOnly was removed from NodeSetupInput
void client.configureNode({ hubUrl: "http://127.0.0.1:4310", ingestToken: "tok", authOnly: true });
`,
        "utf8",
      );
      const workspaceTscBin = path.resolve(
        packageRoot,
        "..",
        "..",
        "node_modules",
        ".bin",
        "tsc",
      );
      runExec(
        workspaceTscBin,
        ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"],
        consumerDir,
      );
      writeFileSync(
        path.join(consumerDir, "tsconfig.source-condition.json"),
        JSON.stringify(
          {
            extends: "./tsconfig.json",
            compilerOptions: {
              customConditions: ["source"],
            },
          },
          null,
          2,
        ),
        "utf8",
      );
      runExec(
        workspaceTscBin,
        [
          "-p",
          "tsconfig.source-condition.json",
          "--noEmit",
          "--pretty",
          "false",
        ],
        consumerDir,
      );
      writeFileSync(
        path.join(consumerDir, "tsconfig.bundler.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "es2024",
              module: "esnext",
              moduleResolution: "bundler",
              strict: true,
              skipLibCheck: false,
              noEmit: true,
              types: [],
            },
            include: ["verify-consumer.ts"],
          },
          null,
          2,
        ),
        "utf8",
      );
      runExec(
        workspaceTscBin,
        ["-p", "tsconfig.bundler.json", "--noEmit", "--pretty", "false"],
        consumerDir,
      );

      // 2. Verify standalone JS consumer (ESM @boringparts/star & @boringparts/star/client + installed CLI coexistence + STAR_MANAGED guard).
      const runtimeWorkDir = path.join(tempRoot, "runtime-work");
      const repoDir = path.join(runtimeWorkDir, "repo");
      const stateDir = path.join(runtimeWorkDir, "state");
      const worktreesDir = path.join(runtimeWorkDir, "worktrees");
      const binDir = path.join(runtimeWorkDir, "bin");
      const sockDir = mkdtempSync(path.join(tmpdir(), "spkd-"));
      const socketPath = path.join(sockDir, "d.sock");
      const fakeConfigPath = path.join(runtimeWorkDir, "fake-config.json");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });

      try {
        runExec("git", ["init", "-q"], repoDir);
        runExec("git", ["config", "user.email", "packed@star.local"], repoDir);
        runExec("git", ["config", "user.name", "Star Packed"], repoDir);
        writeFileSync(path.join(repoDir, "README.md"), "# packed\n", "utf8");
        runExec("git", ["add", "README.md"], repoDir);
        runExec("git", ["commit", "-q", "-m", "init"], repoDir);

        installFakeAcpBinaries({
          binDir,
          configPath: fakeConfigPath,
          installMcode: true,
        });
        writeFileSync(
          fakeConfigPath,
          JSON.stringify({
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "packed-sdk-turn",
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "packed_att_1",
                    content: {
                      type: "resource",
                      resource: {
                        uri: "file:///packed.bin",
                        mimeType: "application/octet-stream",
                        blob: Buffer.from("PACKED_BYTES").toString("base64"),
                      },
                    },
                  },
                ],
                usage: {
                  inputTokens: 11,
                  outputTokens: 7,
                },
                resultText: "PACKED_SDK_RESULT",
              },
              {
                matchPrompt: "packed-gap-turn",
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "packed_gap_1",
                    omittedBytes: 128,
                    _meta: {
                      transcriptGap: true,
                      gapSummary:
                        "Controlled gap for packed export verification",
                    },
                    content: { type: "text", text: "" },
                  },
                ],
                resultText: "PACKED_GAP_RESULT",
              },
            ],
          }),
          "utf8",
        );

        const sanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          runtimeWorkDir,
        );
        const isolatedEnv: Record<string, string> = {
          PATH: [binDir, ...(sanitizedPath ? [sanitizedPath] : [])].join(
            path.delimiter,
          ),
          HOME: path.join(runtimeWorkDir, "home"),
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
          STAR_SOCKET_PATH: socketPath,
          STAR_NODE_NAME: "packed-consumer-node",
          STAR_FAKE_ACP_CONFIG: fakeConfigPath,
        };
        mkdirSync(isolatedEnv.HOME!, { recursive: true });
        const agentSentinels: readonly {
          readonly relPath: string;
          readonly content: string;
        }[] = [
          {
            relPath: path.join(".codex", "config.toml"),
            content: 'model = "sentinel-codex"\n',
          },
          {
            relPath: path.join(".config", "opencode", "opencode.json"),
            content: '{"sentinel":"opencode"}\n',
          },
          {
            relPath: path.join(".claude", "settings.json"),
            content: '{"sentinel":"claude"}\n',
          },
          {
            relPath: path.join(".gemini", "settings.json"),
            content: '{"sentinel":"gemini"}\n',
          },
          {
            relPath: path.join(".agents", "skills", "sentinel", "SKILL.md"),
            content: "---\nname: sentinel\n---\nKeep untouched.\n",
          },
        ];
        for (const sentinel of agentSentinels) {
          const fullSentinel = path.join(isolatedEnv.HOME!, sentinel.relPath);
          mkdirSync(path.dirname(fullSentinel), { recursive: true });
          writeFileSync(fullSentinel, sentinel.content, "utf8");
        }

        const versionOut = runExec(
          packedBin,
          ["--version"],
          consumerDir,
          isolatedEnv,
        );
        assert.equal(
          versionOut.trim(),
          `${identity.commandName} ${identity.version}`,
        );
        const helpOut = runExec(
          packedBin,
          ["--help"],
          consumerDir,
          isolatedEnv,
        );
        for (const expectedCmd of [
          "models",
          "create",
          "send",
          "invoke",
          "setup",
          "daemon",
          "export",
        ]) {
          assert.ok(
            helpOut.includes(expectedCmd),
            `Expected ${expectedCmd} in star --help`,
          );
        }
        assert.equal(helpOut.toLowerCase().includes("fake"), false);
        const schemaOut = JSON.parse(
          runExec(packedBin, ["--schema"], consumerDir, isolatedEnv),
        ) as {
          readonly kind?: string;
          readonly schemaVersion?: string;
          readonly command?: string;
          readonly children?: readonly { readonly command?: string }[];
        };
        assert.equal(schemaOut.kind, "directory");
        assert.equal(schemaOut.schemaVersion, "7");
        assert.equal(schemaOut.command, identity.commandName);
        assert.ok(
          schemaOut.children?.some((child) => child.command === "invoke"),
          "Expected invoke in star --schema directory",
        );

        writeFileSync(
          path.join(consumerDir, "verify-runtime.mjs"),
          `import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";

import {
  createStarClient as createRootClient,
  isStarClientError as isRootStarClientError,
  StarClientError as RootStarClientError,
} from "@boringparts/star";
import {
  createStarClient,
  isStarClientError,
  StarClientError,
} from "@boringparts/star/client";
import { createStarTicketsClient } from "@boringparts/star/tickets";

const packedBin = process.env.PACKED_BIN;
const repoDir = process.env.TEST_REPO_DIR;
const untouchedStateDir = process.env.UNTOUCHED_STATE_DIR;
const untouchedSocketPath = process.env.UNTOUCHED_SOCKET_PATH;

assert.equal(createRootClient, createStarClient);
assert.equal(isRootStarClientError, isStarClientError);
assert.equal(RootStarClientError, StarClientError);

// A. STAR_MANAGED=1 must reject both SDK and CLI with zero side effects.
assert.throws(
  () =>
    createStarClient({
      env: { ...process.env, STAR_MANAGED: "1" },
      stateDir: untouchedStateDir,
      socketPath: untouchedSocketPath,
      cwd: repoDir,
    }),
  (err) =>
    isStarClientError(err) &&
    err.category === "managed_forbidden" &&
    err.code === "MANAGED_RECURSION_FORBIDDEN",
);

for (const args of [
  ["--help"],
  ["--version"],
  ["--schema"],
  ["models"],
  ["models", "--output", "text"],
  ["doctor"],
  ["quota"],
  ["list"],
  ["status", "ses_x"],
  ["transcript", "ses_x"],
  ["entry", "ent_x"],
  ["attachment", "att_x", "--out", path.join(repoDir, "never.bin")],
  ["export", "--session", "ses_x", "--out", path.join(repoDir, "never-export")],
  ["ledger", "ses_x"],
  ["setup", "--no-hub"],
  ["daemon", "status"],
  ["daemon", "stop"],
  ["-p", "tickets"],
  ["--", "tickets", "list"],
]) {
  const res = spawnSync(packedBin, args, {
    cwd: repoDir,
    env: {
      ...process.env,
      STAR_MANAGED: "1",
      STAR_STATE_DIR: untouchedStateDir,
      STAR_SOCKET_PATH: untouchedSocketPath,
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 1, "Expected managed exit=1 for " + args.join(" "));
  assert.equal(res.stdout, "");
  const managedErr = JSON.parse(res.stderr);
  assert.equal(managedErr.schemaVersion, "3");
  assert.equal(managedErr.outputMode, "structured");
  assert.equal(managedErr.variant, "managedForbidden");
  assert.equal(managedErr.data.code, "MANAGED_RECURSION_FORBIDDEN");
  assert.equal(typeof managedErr.data.recommendedAction, "string");
  assert.equal(managedErr.data.recommendedAction.includes("star tickets"), true);
  assert.equal(managedErr.data.recommendedAction.includes("--allow-nested-dispatch"), true);
}
assert.equal(existsSync(untouchedStateDir), false);
assert.equal(existsSync(untouchedSocketPath), false);

// A1. Under STAR_MANAGED=1 without nested dispatch, packed star tickets CLI and @boringparts/star/tickets SDK both work without starting the daemon.
const managedTicketStateDir = path.join(path.dirname(repoDir), "packed-managed-tickets-state");
const managedTicketDir = path.join(path.dirname(repoDir), "packed-managed-tickets-project");
mkdirSync(managedTicketDir, { recursive: true });
const managedTicketEnv = {
  ...process.env,
  STAR_MANAGED: "1",
  STAR_STATE_DIR: managedTicketStateDir,
  STAR_SOCKET_PATH: untouchedSocketPath,
};
assert.equal(
  execFileSync(packedBin, ["tickets", "--help"], {
    cwd: managedTicketDir,
    env: managedTicketEnv,
    encoding: "utf8",
  }).includes("init"),
  true,
);
execFileSync(packedBin, ["tickets", "--schema"], {
  cwd: managedTicketDir,
  env: managedTicketEnv,
  encoding: "utf8",
});
execFileSync(
  packedBin,
  ["tickets", "init", "--tickets-dir", "issues", "--completed-status", "resolved"],
  { cwd: managedTicketDir, env: managedTicketEnv, encoding: "utf8" },
);
const managedTicketIssuesDir = path.join(managedTicketDir, "issues");
mkdirSync(managedTicketIssuesDir, { recursive: true });
writeFileSync(
  path.join(managedTicketIssuesDir, "06.md"),
  '---\\nid: "06"\\nstatus: "open"\\nblocked_by: []\\n---\\n\\n# Packed Managed Ticket\\n',
  "utf8",
);
const managedTicketsSdk = createStarTicketsClient({
  cwd: managedTicketDir,
  env: managedTicketEnv,
});
const managedTicketCliStatus = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "status", "06", "--status", "resolved"],
    { cwd: managedTicketDir, env: managedTicketEnv, encoding: "utf8" },
  ),
);
assert.equal(managedTicketCliStatus.data.items[0].completed, true);
const managedListed = await managedTicketsSdk.listTickets();
const managed06 = managedListed.items.find((item) => item.id === "06");
assert.ok(managed06 !== undefined);
assert.equal(managed06.status, "resolved");
assert.match(readFileSync(managed06.filePath, "utf8"), /Packed Managed Ticket/u);
assert.equal(existsSync(untouchedStateDir), false);
assert.equal(existsSync(untouchedSocketPath), false);
assert.equal(existsSync(path.join(managedTicketStateDir, "star.sqlite")), false);
assert.equal(existsSync(path.join(managedTicketStateDir, "config.json")), false);

// A2. Packed CLI --help / --schema contract parity (without starting daemon).
const rootHelpOut = execFileSync(packedBin, ["--help"], { cwd: repoDir, encoding: "utf8" });
assert.equal(rootHelpOut.includes("STAR_MANAGED"), true);
assert.equal(rootHelpOut.includes("star tickets"), true);
assert.equal(rootHelpOut.includes("daemon status"), true);
assert.equal(rootHelpOut.includes("doctor --no-refresh"), true);

const waitHelpOut = execFileSync(packedBin, ["wait", "--help"], { cwd: repoDir, encoding: "utf8" });
assert.equal(waitHelpOut.includes("<id...>"), true);
assert.equal(waitHelpOut.includes("<id......>"), false);
assert.equal(waitHelpOut.includes("[--all] (default: false)"), false);
assert.equal(waitHelpOut.includes("Examples"), true);

const doctorHelpOut = execFileSync(packedBin, ["doctor", "--help"], { cwd: repoDir, encoding: "utf8" });
assert.equal(doctorHelpOut.includes("default: true"), true);
const doctorSchema = JSON.parse(execFileSync(packedBin, ["doctor", "--schema=input"], { cwd: repoDir, encoding: "utf8" }));
assert.equal(doctorSchema.input.inputSchema.properties.refresh.default, true);

for (const cmd of ["create", "invoke"] ) {
  const h = execFileSync(packedBin, [cmd, "--help"], { cwd: repoDir, encoding: "utf8" });
  assert.equal(h.includes("Examples"), true);
  assert.equal(h.includes("HEAD"), true);
  assert.equal(h.includes("--local-only"), false);
  const s = JSON.parse(execFileSync(packedBin, [cmd, "--schema=input"], { cwd: repoDir, encoding: "utf8" }));
  assert.equal("localOnly" in s.input.inputSchema.properties, false);
}

const sendFailures = JSON.parse(execFileSync(packedBin, ["send", "--schema=failures:structured"], { cwd: repoDir, encoding: "utf8" }));
assert.equal("managedForbidden" in sendFailures.failures, true);

const exportHelpOut = execFileSync(packedBin, ["export", "--help"], { cwd: repoDir, encoding: "utf8" });
assert.equal(exportHelpOut.includes("Examples"), true);
const exportSchema = JSON.parse(execFileSync(packedBin, ["export", "--schema=input"], { cwd: repoDir, encoding: "utf8" }));
assert.equal(exportSchema.input.inputSchema.properties.strict.default, false);

const setupHelpOut = execFileSync(packedBin, ["setup", "--help"], { cwd: repoDir, encoding: "utf8" });
assert.equal(setupHelpOut.includes("Examples"), true);
assert.equal(setupHelpOut.includes("--auth-only"), false);
const setupSchema = JSON.parse(execFileSync(packedBin, ["setup", "--schema=input"], { cwd: repoDir, encoding: "utf8" }));
assert.equal("authOnly" in setupSchema.input.inputSchema.properties, false);

// A3. Pure local ticket graph alternating CLI and @boringparts/star/tickets SDK without node config, daemon, harnesses, or Hub.
const ticketStateDir = path.join(path.dirname(repoDir), "packed-tickets-state");
const ticketEnv = {
  ...process.env,
  STAR_STATE_DIR: ticketStateDir,
  STAR_SOCKET_PATH: untouchedSocketPath,
};
const ticketProjectDir = path.join(path.dirname(repoDir), "packed-tickets-project");
mkdirSync(ticketProjectDir, { recursive: true });
const ticketInitOut = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "init", "--tickets-dir", "issues", "--completed-status", "resolved"],
    { cwd: ticketProjectDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(ticketInitOut.kind, "data");
assert.equal(ticketInitOut.data.historyRecorded, true);
assert.match(ticketInitOut.data.ticketGraphId, /^tg_[0-9a-f]{24}$/u);

const ticketIssuesDir = path.join(ticketProjectDir, "issues");
mkdirSync(ticketIssuesDir, { recursive: true });
const ticket01Path = path.join(ticketIssuesDir, "01.md");
const ticketOnePath = path.join(ticketIssuesDir, "1.md");
writeFileSync(
  ticket01Path,
  '---\\nid: "01"\\nstatus: "open"\\nblocked_by: []\\n---\\n\\n# Packed Ticket\\n\\nUnreachable: https://127.0.0.1:1/never\\n',
  "utf8",
);
writeFileSync(
  ticketOnePath,
  '---\\nid: "1"\\nstatus: "resolved"\\nblocked_by: ["01"]\\n---\\n\\n# Unpadded One\\n',
  "utf8",
);

const ticketsSdk = createStarTicketsClient({ cwd: ticketProjectDir, env: ticketEnv });
const editedTicketText = readFileSync(ticket01Path, "utf8").replace(
  "# Packed Ticket",
  "# Packed Ticket Edited",
);
writeFileSync(ticket01Path, editedTicketText, "utf8");
const listedPackedTickets = JSON.parse(
  execFileSync(packedBin, ["tickets", "list"], {
    cwd: ticketProjectDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.deepStrictEqual(
  listedPackedTickets.data.items.map((item) => item.id),
  ["01", "1"],
);
const listedPacked01 = listedPackedTickets.data.items.find((item) => item.id === "01");
assert.ok(listedPacked01 !== undefined);
assert.equal(listedPacked01.title, "Packed Ticket Edited");
assert.equal(
  readFileSync(listedPacked01.filePath, "utf8").includes("https://127.0.0.1:1/never"),
  true,
);
assert.deepStrictEqual(listedPacked01.unfinishedDirectPrerequisites, []);
const packedUnblocked = JSON.parse(
  execFileSync(packedBin, ["tickets", "list", "--filter", "unblocked"], {
    cwd: ticketProjectDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.deepStrictEqual(
  packedUnblocked.data.items.map((item) => item.id),
  ["01"],
);
writeFileSync(
  path.join(ticketIssuesDir, "notes.md"),
  "# Plain Notes Without Frontmatter\\n",
  "utf8",
);
const packedCheck = JSON.parse(
  execFileSync(packedBin, ["tickets", "check"], {
    cwd: ticketProjectDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.equal(packedCheck.data.ok, true);
assert.equal(packedCheck.data.skippedMarkdownCount, 1);
rmSync(path.join(ticketIssuesDir, "notes.md"), { force: true });

// Missing ticketsDir must fail explicitly with TICKETS_DIR_NOT_FOUND and matching recommendedAction/Next:.
const missingTicketsDirProj = path.join(path.dirname(repoDir), "packed-missing-tickets-dir");
mkdirSync(missingTicketsDirProj, { recursive: true });
execFileSync(
  packedBin,
  ["tickets", "init", "--tickets-dir", "absent-issues", "--completed-status", "resolved"],
  { cwd: missingTicketsDirProj, env: ticketEnv, encoding: "utf8" },
);
rmSync(path.join(missingTicketsDirProj, "absent-issues"), { recursive: true, force: true });
const missingDirJsonRes = spawnSync(packedBin, ["tickets", "check"], {
  cwd: missingTicketsDirProj,
  env: ticketEnv,
  encoding: "utf8",
});
assert.equal(missingDirJsonRes.status, 1);
function parseStderrJson(raw) {
  const line = raw
    .trim()
    .split(/\\r?\\n/u)
    .findLast((candidate) => candidate.trimStart().startsWith("{"));
  assert.ok(line !== undefined, "Expected JSON line on stderr, got: " + raw);
  return JSON.parse(line);
}
const missingDirJsonErr = parseStderrJson(missingDirJsonRes.stderr);
assert.equal(missingDirJsonErr.data.code, "TICKETS_DIR_NOT_FOUND");
assert.equal(typeof missingDirJsonErr.data.recommendedAction, "string");
const missingDirTextRes = spawnSync(packedBin, ["tickets", "check", "--output", "text"], {
  cwd: missingTicketsDirProj,
  env: ticketEnv,
  encoding: "utf8",
});
assert.equal(missingDirTextRes.status, 1);
assert.equal(
  missingDirTextRes.stderr.includes("Next: " + missingDirJsonErr.data.recommendedAction),
  true,
);
rmSync(missingTicketsDirProj, { recursive: true, force: true });

// Missing graph config and missing ticket ID must expose matching recommendedAction/Next:.
const noConfigProj = path.join(path.dirname(repoDir), "packed-no-config-proj");
mkdirSync(noConfigProj, { recursive: true });
const noCfgJsonRes = spawnSync(packedBin, ["tickets", "list"], {
  cwd: noConfigProj,
  env: ticketEnv,
  encoding: "utf8",
});
assert.equal(noCfgJsonRes.status, 1);
const noCfgJsonErr = parseStderrJson(noCfgJsonRes.stderr);
assert.equal(noCfgJsonErr.data.code, "GRAPH_CONFIG_NOT_FOUND");
assert.equal(typeof noCfgJsonErr.data.recommendedAction, "string");
const noCfgTextRes = spawnSync(packedBin, ["tickets", "list", "--output", "text"], {
  cwd: noConfigProj,
  env: ticketEnv,
  encoding: "utf8",
});
assert.equal(noCfgTextRes.status, 1);
assert.equal(noCfgTextRes.stderr.includes("Next: " + noCfgJsonErr.data.recommendedAction), true);
rmSync(noConfigProj, { recursive: true, force: true });

const badTicketJsonRes = spawnSync(packedBin, ["tickets", "status", "99", "--status", "resolved"], {
  cwd: ticketProjectDir,
  env: ticketEnv,
  encoding: "utf8",
});
assert.equal(badTicketJsonRes.status, 1);
const badTicketJsonErr = parseStderrJson(badTicketJsonRes.stderr);
assert.equal(badTicketJsonErr.data.code, "TICKET_NOT_FOUND");
assert.equal(typeof badTicketJsonErr.data.recommendedAction, "string");
const badTicketTextRes = spawnSync(
  packedBin,
  ["tickets", "status", "99", "--status", "resolved", "--output", "text"],
  { cwd: ticketProjectDir, env: ticketEnv, encoding: "utf8" },
);
assert.equal(badTicketTextRes.status, 1);
assert.equal(badTicketTextRes.stderr.includes("Next: " + badTicketJsonErr.data.recommendedAction), true);

const packedSyncBefore = await ticketsSdk.syncGraph();
assert.equal(packedSyncBefore.completeness, "complete");
assert.equal("complete" in packedSyncBefore, false);
assert.equal("observationId" in packedSyncBefore, false);
assert.match(packedSyncBefore.factId ?? "", /^obs_/u);
const packedStatusOut = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "status", "01", "--status", "resolved"],
    { cwd: ticketProjectDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(packedStatusOut.data.items[0].completed, true);
assert.equal(packedStatusOut.data.items[0].statusBefore, "open");
assert.equal(packedStatusOut.data.items[0].statusAfter, "resolved");
assert.equal("beforeStatus" in packedStatusOut.data.items[0], false);
assert.equal("afterStatus" in packedStatusOut.data.items[0], false);
const packedDepsOut = JSON.parse(
  execFileSync(packedBin, ["tickets", "deps", "1", "--clear"], {
    cwd: ticketProjectDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.deepStrictEqual(packedDepsOut.data.blockedByBefore, ["01"]);
assert.deepStrictEqual(packedDepsOut.data.blockedByAfter, []);
assert.equal("beforeBlockedBy" in packedDepsOut.data, false);
assert.equal("afterBlockedBy" in packedDepsOut.data, false);
await ticketsSdk.updateTicketStatus({ ticketIds: ["01", "1"], status: "open" });
await ticketsSdk.updateTicketDeps({ ticketId: "1", blockedBy: ["01"] });
const packedMultiObsHistory = await ticketsSdk.listHistory({ includeContent: true });
const packedMultiStatusObs = packedMultiObsHistory.items.find(
  (obs) => obs.operation === "status" && obs.items.length === 2,
);
assert.ok(packedMultiStatusObs !== undefined);
assert.deepStrictEqual(
  packedMultiStatusObs.items.map((item) => item.ticketId),
  ["01", "1"],
);
assert.equal(readFileSync(ticket01Path, "utf8"), editedTicketText);

// Reuse tickets by copying issues/ only and initializing a fresh graph (independent ticketGraphId).
const packedReuseOnlyDir = path.join(path.dirname(repoDir), "packed-tickets-reuse-only");
cpSync(ticketIssuesDir, path.join(packedReuseOnlyDir, "issues"), { recursive: true });
const packedReuseInitOut = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "init", "--tickets-dir", "issues", "--completed-status", "resolved"],
    { cwd: packedReuseOnlyDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.notEqual(packedReuseInitOut.data.ticketGraphId, ticketInitOut.data.ticketGraphId);
const packedReuseListOut = JSON.parse(
  execFileSync(packedBin, ["tickets", "list"], {
    cwd: packedReuseOnlyDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.deepStrictEqual(
  packedReuseListOut.data.items.map((item) => item.id),
  ["01", "1"],
);
rmSync(packedReuseOnlyDir, { recursive: true, force: true });

// Keep parallel copy with star-tickets.json sharing the same ticketGraphId.
const packedParallelCopyDir = path.join(path.dirname(repoDir), "packed-tickets-parallel-copy");
mkdirSync(packedParallelCopyDir, { recursive: true });
cpSync(
  path.join(ticketProjectDir, "star-tickets.json"),
  path.join(packedParallelCopyDir, "star-tickets.json"),
);
cpSync(ticketIssuesDir, path.join(packedParallelCopyDir, "issues"), { recursive: true });
const packedParallelListOut = JSON.parse(
  execFileSync(packedBin, ["tickets", "list"], {
    cwd: packedParallelCopyDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.equal(packedParallelListOut.data.ticketGraphId, ticketInitOut.data.ticketGraphId);
assert.deepStrictEqual(
  packedParallelListOut.data.items.map((item) => item.id),
  ["01", "1"],
);
rmSync(packedParallelCopyDir, { recursive: true, force: true });

const packedHistoryCli = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "history", "--ticket", "01", "--include-content"],
    { cwd: ticketProjectDir, env: ticketEnv, encoding: "utf8" },
  ),
);
const packedHistorySdk = await ticketsSdk.listHistory({
  ticketId: "01",
  includeContent: true,
});
assert.deepStrictEqual(packedHistoryCli.data, packedHistorySdk);
assert.deepStrictEqual(
  packedHistorySdk.items.map((obs) => obs.operation),
  ["status", "status", "sync"],
);
rmSync(ticketProjectDir, { recursive: true, force: true });
const packedHistoryAfterDelete = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "history", "--graph", ticketInitOut.data.ticketGraphId],
    { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(
  packedHistoryAfterDelete.data.ticketGraphId,
  ticketInitOut.data.ticketGraphId,
);
assert.equal(packedHistoryAfterDelete.data.items.length, 6);
for (const obs of packedHistoryAfterDelete.data.items) {
  assert.equal("observationId" in obs, false);
  assert.match(obs.factId, /^obs_/u);
}
for (let i = 1; i < packedHistoryAfterDelete.data.items.length; i += 1) {
  const prev = Date.parse(packedHistoryAfterDelete.data.items[i - 1].observedAt);
  const curr = Date.parse(packedHistoryAfterDelete.data.items[i].observedAt);
  assert.ok(prev >= curr, "Expected descending tickets history order");
}
const legacyGraphIdRes = spawnSync(
  packedBin,
  ["tickets", "history", "--graph-id", ticketInitOut.data.ticketGraphId],
  { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
);
assert.equal(legacyGraphIdRes.status, 2);
const packedHistPage1 = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "history", "--graph", ticketInitOut.data.ticketGraphId, "--limit", "2"],
    { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(packedHistPage1.data.items.length, 2);
assert.equal(typeof packedHistPage1.data.nextCursor, "string");
const packedHistPage2 = JSON.parse(
  execFileSync(
    packedBin,
    [
      "tickets",
      "history",
      "--graph",
      ticketInitOut.data.ticketGraphId,
      "--limit",
      "2",
      "--cursor",
      packedHistPage1.data.nextCursor,
    ],
    { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(packedHistPage2.data.items.length, 2);
assert.deepStrictEqual(
  [...packedHistPage1.data.items, ...packedHistPage2.data.items].map((o) => o.factId),
  packedHistoryAfterDelete.data.items.slice(0, 4).map((o) => o.factId),
);
const ticketsWithSocketSdk = createStarTicketsClient({
  cwd: repoDir,
  stateDir: ticketStateDir,
  socketPath: untouchedSocketPath,
  env: ticketEnv,
});
const socketSdkHist = await ticketsWithSocketSdk.listHistory({
  ticketGraphId: ticketInitOut.data.ticketGraphId,
  limit: 2,
});
assert.deepStrictEqual(
  socketSdkHist.items.map((o) => o.factId),
  packedHistPage1.data.items.map((o) => o.factId),
);

// Exercise replica sync, history --replica, and tickets-dir-only re-init without starting a daemon.
const packedReplicaDir = path.join(path.dirname(repoDir), "packed-tickets-replica");
const packedReplicaSdk = createStarTicketsClient({ cwd: packedReplicaDir, env: ticketEnv });
await packedReplicaSdk.initGraph({ ticketsDir: "issues", completedStatuses: ["resolved"] });
mkdirSync(path.join(packedReplicaDir, "issues"), { recursive: true });
writeFileSync(
  path.join(packedReplicaDir, "issues", "01.md"),
  '---\\nid: "01"\\nstatus: "open"\\nblocked_by: []\\n---\\n\\n# Replica One\\n',
  "utf8",
);
const packedSyncOut = JSON.parse(
  execFileSync(packedBin, ["tickets", "sync"], {
    cwd: packedReplicaDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.equal(packedSyncOut.data.completeness, "complete");
assert.equal("complete" in packedSyncOut.data, false);
assert.equal("observationId" in packedSyncOut.data, false);
assert.deepStrictEqual(packedSyncOut.data.manifestTicketIds, ["01"]);
const packedReplicaHistory = JSON.parse(
  execFileSync(
    packedBin,
    [
      "tickets",
      "history",
      "--graph",
      packedSyncOut.data.ticketGraphId,
      "--replica",
      packedReplicaDir,
    ],
    { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(packedReplicaHistory.data.copyRoot, packedReplicaDir);
const packedReusedDir = path.join(path.dirname(repoDir), "packed-tickets-reused");
mkdirSync(path.join(packedReusedDir, "issues"), { recursive: true });
writeFileSync(
  path.join(packedReusedDir, "issues", "01.md"),
  '---\\nid: "01"\\nstatus: "open"\\nblocked_by: []\\n---\\n\\n# Replica One\\n',
  "utf8",
);
const packedReusedInitOut = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "init", "--tickets-dir", "issues", "--completed-status", "done"],
    { cwd: packedReusedDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.notEqual(
  packedReusedInitOut.data.ticketGraphId,
  packedSyncOut.data.ticketGraphId,
);
assert.deepStrictEqual(packedReusedInitOut.data.completedStatuses, ["done"]);
const packedReusedHistory = JSON.parse(
  execFileSync(
    packedBin,
    ["tickets", "history", "--graph", packedReusedInitOut.data.ticketGraphId],
    { cwd: repoDir, env: ticketEnv, encoding: "utf8" },
  ),
);
assert.equal(packedReusedHistory.data.items.length, 1);
assert.equal(packedReusedHistory.data.items[0].operation, "init");
assert.equal(packedReusedHistory.data.items[0].completeness, "partial");
assert.deepStrictEqual(packedReusedHistory.data.items[0].items, []);
rmSync(packedReplicaDir, { recursive: true, force: true });
rmSync(packedReusedDir, { recursive: true, force: true });

assert.equal(existsSync(path.join(ticketStateDir, "tickets.sqlite")), true);
assert.equal(
  readdirSync(ticketStateDir).some(
    (name) =>
      name === "star.sqlite" ||
      name === "node-identity.json" ||
      name === "config.json",
  ),
  false,
);

const ticketsHelpOut = execFileSync(packedBin, ["tickets", "--help"], {
  cwd: repoDir,
  env: ticketEnv,
  encoding: "utf8",
});
const ticketsSchemaOut = JSON.parse(
  execFileSync(packedBin, ["tickets", "--schema"], {
    cwd: repoDir,
    env: ticketEnv,
    encoding: "utf8",
  }),
);
assert.deepStrictEqual(
  (ticketsSchemaOut.children ?? []).map((entry) => entry.name).toSorted(),
  ["check", "deps", "history", "init", "list", "status", "sync"],
);
for (const sub of ["init", "check", "list", "status", "deps", "history", "sync"]) {
  assert.equal(ticketsHelpOut.includes(sub), true);
}
assert.equal(existsSync(untouchedStateDir), false);
assert.equal(existsSync(untouchedSocketPath), false);

// B. Coexistence without Hub config: pure local setup + CLI daemon status/start + passive doctor + SDK startDaemon/getDaemonStatus + create/dispatch/replay over IPC.
const localSetupRes = JSON.parse(
  execFileSync(
    packedBin,
    ["setup", "--node-name", "packed-consumer-node"],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(localSetupRes.kind, "data");
assert.equal(localSetupRes.data.saved, true);
assert.equal(localSetupRes.data.daemonRunning, false);
assert.equal(localSetupRes.data.archiveMode, "local_only");
assert.equal(localSetupRes.data.archiveHubUrl, undefined);
assert.equal(localSetupRes.data.paused, false);
assert.equal(existsSync(path.join(process.env.STAR_STATE_DIR, "star.sqlite")), false);

const sdk = createRootClient({ cwd: repoDir });
const stoppedDoctorSdk = await sdk.doctor({ refresh: false });
assert.equal(stoppedDoctorSdk.daemonRunning, false);
assert.equal(stoppedDoctorSdk.snapshotAvailable, false);
assert.equal(stoppedDoctorSdk.snapshotStatus, "missing_daemon_stopped");
assert.equal(existsSync(path.join(process.env.STAR_STATE_DIR, "star.sqlite")), false);
const stoppedCliDoctor = JSON.parse(
  execFileSync(packedBin, ["doctor", "--no-refresh"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(stoppedCliDoctor.data.daemonRunning, false);
assert.equal(stoppedCliDoctor.data.snapshotAvailable, false);
const stoppedCliStatus = JSON.parse(
  execFileSync(packedBin, ["daemon", "status"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(stoppedCliStatus.variant, "notRunning");
assert.equal(stoppedCliStatus.data.running, false);

const startedSdkDaemon = await sdk.startDaemon();
assert.equal(startedSdkDaemon.running, true);
assert.equal(startedSdkDaemon.nodeId, "packed-consumer-node");
assert.equal(startedSdkDaemon.config.archiveMode, "local_only");
assert.equal(startedSdkDaemon.config.archiveHubUrl, undefined);

const runningCliStatus = JSON.parse(
  execFileSync(packedBin, ["daemon", "status"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(runningCliStatus.variant, "running");
assert.equal(runningCliStatus.data.pid, startedSdkDaemon.pid);
assert.equal(runningCliStatus.data.daemonInstanceId, startedSdkDaemon.daemonInstanceId);

assert.deepStrictEqual((await sdk.listSessions()).items, []);

const createdJson = JSON.parse(
  execFileSync(
    packedBin,
    ["create", "--harness", "mcode", "--model", "acme/shared-model", "--workspace", "inherit"],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(createdJson.data.archiveMode, "local_only");
assert.equal(createdJson.data.archiveHubUrl, undefined);
const sessionId = createdJson.data.sessionId;
const createdStatus = await sdk.getSessionStatus({ sessionId });
assert.equal(createdStatus.session.summaryStatus, "created");
assert.equal(createdStatus.archiveSync?.archiveMode, "local_only");
assert.equal(createdStatus.archiveSync?.state, "local_only");

const sentJson = JSON.parse(
  execFileSync(
    packedBin,
    ["send", sessionId, "-p", "packed-sdk-turn"],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal("archiveSync" in sentJson.data, false);
const turnId = sentJson.data.turnId;
const waitedTurn = await sdk.waitForTurns({ ids: [turnId] });
assert.equal("archiveSyncBySessionId" in waitedTurn, false);
const idleStatus = await sdk.getStatus({ id: sessionId });
assert.equal(idleStatus.kind, "session");
assert.equal(idleStatus.session.summaryStatus, "idle");
const idleStatusText = execFileSync(packedBin, ["status", sessionId, "--output", "text"], {
  cwd: repoDir,
  encoding: "utf8",
});
assert.equal(idleStatusText.includes("LatestReply: PACKED_SDK_RESULT"), true);

const closedReceipt = await sdk.closeSession({ sessionId });
assert.equal(closedReceipt.session.lifecycle, "closed");
assert.equal(closedReceipt.worktreeRetained, false);
assert.equal(closedReceipt.worktreeRetainedReason, undefined);

const gcReceipt = await sdk.gc({ idleMs: 0 });
assert.equal(typeof gcReceipt.evictedWorkerCount, "number");

const closedTurn = await sdk.getStatus({ id: turnId });
assert.equal(closedTurn.kind, "turn");
assert.equal(closedTurn.session.summaryStatus, "closed");
assert.equal(closedTurn.turn.status, "completed");
assert.equal(closedTurn.turn.resultText, "PACKED_SDK_RESULT");
assert.equal(closedTurn.archiveSync?.scope, "session");

const closedTurnsCli = JSON.parse(
  execFileSync(packedBin, ["turns", sessionId], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
assert.equal("archiveSync" in closedTurnsCli.data, false);
const closedTurnsSdk = await sdk.listTurns({ sessionId });
assert.deepStrictEqual(closedTurnsCli.data, closedTurnsSdk);
assert.equal(closedTurnsSdk.items.length, 1);
assert.equal(closedTurnsSdk.items[0]?.turnId, turnId);
assert.equal(closedTurnsSdk.items[0]?.hasPromptText, true);
assert.equal(closedTurnsSdk.items[0]?.hasResultText, true);

const closedTxCli = JSON.parse(
  execFileSync(packedBin, ["transcript", sessionId, "--turn", turnId], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
const closedTxSdk = await sdk.listTranscript({ id: turnId });
assert.deepStrictEqual(closedTxCli.data, closedTxSdk);
assert.equal(closedTxSdk.items.length > 0, true);

const attItem = closedTxSdk.items.find((i) => i.attachment !== undefined);
assert.ok(attItem !== undefined && attItem.attachment !== undefined);

const entryCli = JSON.parse(
  execFileSync(packedBin, ["entry", attItem.entryId], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
const entrySdk = await sdk.getTranscriptEntry({
  entryId: attItem.entryId,
  sessionId,
});
assert.deepStrictEqual(entryCli.data, entrySdk);

const memAtt = await sdk.getAttachment({
  attachmentId: attItem.attachment.attachmentId,
});
assert.equal(Buffer.isBuffer(memAtt.bytes), false);
assert.equal(new TextDecoder().decode(memAtt.bytes), "PACKED_BYTES");

const outAttPath = path.join(path.dirname(repoDir), "packed-out.bin");
const cliAtt = JSON.parse(
  execFileSync(
    packedBin,
    ["attachment", attItem.attachment.attachmentId, "--out", outAttPath],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(cliAtt.data.outPath, outAttPath);
assert.equal(readFileSync(outAttPath, "utf8"), "PACKED_BYTES");

const ledgerCli = JSON.parse(
  execFileSync(packedBin, ["ledger", sessionId], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
const ledgerSdk = await sdk.listLedger({ sessionId });
assert.deepStrictEqual(ledgerCli.data, ledgerSdk);
assert.equal(ledgerSdk.items.length, 1);
assert.equal(ledgerSdk.items[0].turnId, turnId);
assert.equal(ledgerSdk.items[0].cost, undefined);
const ledgerTurnSdk = await sdk.listLedger({ id: turnId });
assert.equal(ledgerTurnSdk.turnId, turnId);
assert.deepStrictEqual(ledgerTurnSdk.items, ledgerSdk.items);

const packedExportSdkDir = path.join(path.dirname(repoDir), "packed-export-sdk");
const packedExportCliDir = path.join(path.dirname(repoDir), "packed-export-cli");
const packedExportStrictDir = path.join(path.dirname(repoDir), "packed-export-strict");
const exportedSdk = await sdk.exportSession({
  sessionId,
  outputDir: packedExportSdkDir,
});
const exportedStrictSdk = await sdk.exportSession({
  sessionId,
  outputDir: packedExportStrictDir,
  strict: true,
});
const exportedCli = JSON.parse(
  execFileSync(
    packedBin,
    ["export", "--session", sessionId, "--out", packedExportCliDir],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(exportedSdk.sessionId, sessionId);
assert.equal(exportedCli.data.sessionId, sessionId);
assert.equal(exportedSdk.complete, true);
assert.equal(exportedStrictSdk.complete, true);
assert.equal(exportedCli.data.complete, true);
assert.equal(exportedSdk.gapsCount, 0);
assert.equal(exportedStrictSdk.gapsCount, 0);
assert.equal(exportedSdk.inlineAttachmentsDownloaded, 1);
assert.deepStrictEqual(exportedCli.data.attachmentPaths, exportedSdk.attachmentPaths);
assert.equal(
  readFileSync(exportedCli.data.transcriptPath, "utf8"),
  readFileSync(exportedSdk.transcriptPath, "utf8"),
);
const gappedInv = await sdk.invokeAndWait({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
  prompt: "packed-gap-turn",
});
assert.equal(gappedInv.turn.hasTranscriptGap, true);
await sdk.closeSession({ sessionId: gappedInv.session.sessionId });
const exportedGapped = await sdk.exportSession({
  sessionId: gappedInv.session.sessionId,
  outputDir: path.join(path.dirname(repoDir), "packed-export-gapped"),
});
assert.equal(exportedGapped.complete, false);
assert.equal(exportedGapped.gapsCount, 1);
await assert.rejects(
  () => sdk.exportSession({ sessionId: gappedInv.session.sessionId, outputDir: path.join(path.dirname(repoDir), "packed-export-gapped-strict"), strict: true }),
  (err) => isStarClientError(err) && err.category === "state_conflict" && err.code === "EXPORT_INCOMPLETE",
);
await assert.rejects(
  () => sdk.exportSession({ sessionId: gappedInv.session.sessionId, outputDir: packedExportSdkDir }),
  (err) => isStarClientError(err) && err.category === "state_conflict" && err.code === "EXPORT_DESTINATION_EXISTS",
);
assert.equal(existsSync(path.join(packedExportSdkDir, "transcript.jsonl")), true);
const exportedMovedDir = path.join(path.dirname(repoDir), "packed-export-moved");
renameSync(packedExportCliDir, exportedMovedDir);
const movedAttPath = path.join(exportedMovedDir, exportedCli.data.attachmentPaths[0]);
assert.equal(readFileSync(movedAttPath, "utf8"), "PACKED_BYTES");

const symExportOut = path.join(path.dirname(repoDir), "packed-export-symlink");
symlinkSync(packedExportSdkDir, symExportOut);
const symExportRes = spawnSync(
  packedBin,
  ["export", "--session", sessionId, "--out", symExportOut],
  { cwd: repoDir, encoding: "utf8" },
);
assert.equal(symExportRes.status, 1);
assert.equal(existsSync(path.join(packedExportSdkDir, "transcript.jsonl")), true);

const turnMilestones = [];
for await (const frame of sdk.subscribeMilestones({ turnId, follow: true })) {
  assert.equal(frame.kind, "milestone");
  assert.equal(frame.event.turnId, turnId);
  turnMilestones.push(frame.event);
}
assert.ok(turnMilestones.length >= 2);
assert.equal(turnMilestones.at(-1)?.kind, "turn.status_changed");

const resumedViaCli = execFileSync(
  packedBin,
  ["logs", sessionId, "--after-seq", String(turnMilestones.at(-1).sequence)],
  { cwd: repoDir, encoding: "utf8" },
).trim().split(/\\r?\\n/u).map((l) => JSON.parse(l));
assert.ok(resumedViaCli.some((item) => item.kind === "record" && item.data.kind === "session.closed"));

// C. Packed SDK createSession / sendTurn / invoke receipts & CLI replay parity.
const sdkCreated = await sdk.createSession({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
  requestId: "req-packed-sdk-create",
});
assert.equal(sdkCreated.reused, false);
assert.equal(sdkCreated.session.summaryStatus, "created");

const sdkCreatedReplay = await sdk.createSession({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
  requestId: "req-packed-sdk-create",
});
assert.equal(sdkCreatedReplay.reused, true);
assert.equal(sdkCreatedReplay.session.sessionId, sdkCreated.session.sessionId);

const emptyExportDir = path.join(path.dirname(repoDir), "packed-empty-export");
mkdirSync(emptyExportDir, { recursive: true });
writeFileSync(path.join(emptyExportDir, "keep-unrelated.txt"), "keep-me", "utf8");
const emptyExportRes = JSON.parse(
  execFileSync(
    packedBin,
    ["export", "--session", sdkCreated.session.sessionId, "--out", emptyExportDir, "--strict"],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(emptyExportRes.data.recordsCount, 0);
assert.equal(emptyExportRes.data.complete, true);
assert.equal(readFileSync(path.join(emptyExportDir, "keep-unrelated.txt"), "utf8"), "keep-me");

const sdkSent = await sdk.sendTurn({
  sessionId: sdkCreated.session.sessionId,
  prompt: "packed-sdk-turn",
  requestId: "req-packed-sdk-send",
});
assert.equal(sdkSent.reused, false);
for (let i = 0; i < 40; i += 1) {
  const st = await sdk.getTurnStatus({ turnId: sdkSent.turn.turnId });
  if (st.turn.status === "completed") break;
  await new Promise((r) => setTimeout(r, 25));
}
execFileSync(packedBin, ["close", sdkCreated.session.sessionId], { cwd: repoDir, encoding: "utf8" });

const sdkInvoked = await sdk.invoke({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
  prompt: "packed-sdk-turn",
  requestId: "req-packed-sdk-invoke",
});
assert.equal(sdkInvoked.reused, false);
const cliInvReplay = JSON.parse(
  execFileSync(
    packedBin,
    [
      "invoke",
      "--harness",
      "mcode",
      "--model",
      "acme/shared-model",
      "--workspace",
      "inherit",
      "-p",
      "packed-sdk-turn",
      "--request-id",
      "req-packed-sdk-invoke",
    ],
    { cwd: repoDir, encoding: "utf8" },
  ),
);
assert.equal(cliInvReplay.data.turnId, sdkInvoked.turn.turnId);
assert.equal(cliInvReplay.data.reused, true);
assert.equal(cliInvReplay.data.resultText, "PACKED_SDK_RESULT");
execFileSync(packedBin, ["close", sdkInvoked.session.sessionId], { cwd: repoDir, encoding: "utf8" });

// D. Packed SDK waitForTurns, sendTurnAndWait, invokeAndWait & NO_TURNS_IN_SESSION parity.
const emptySes = await sdk.createSession({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
});
await assert.rejects(
  () => sdk.waitForTurns({ ids: [emptySes.session.sessionId] }),
  (err) => isStarClientError(err) && err.category === "state_conflict" && err.code === "NO_TURNS_IN_SESSION",
);
const emptySendWaited = await sdk.sendTurnAndWait({
  sessionId: emptySes.session.sessionId,
  prompt: "packed-sdk-turn",
});
assert.equal(emptySendWaited.turn.status, "completed");
assert.equal(emptySendWaited.wait.satisfied, true);
const dedupWait = await sdk.waitForTurns({
  ids: [emptySes.session.sessionId, emptySendWaited.turn.turnId],
});
assert.equal(dedupWait.satisfied, true);
assert.equal(dedupWait.turns.length, 1);
assert.equal(dedupWait.blockedByUnknown, false);
assert.equal(dedupWait.timedOut, false);
await sdk.closeSession({ sessionId: emptySes.session.sessionId });

const combInv = await sdk.invokeAndWait({
  harness: "mcode",
  model: "acme/shared-model",
  workspace: "inherit",
  prompt: "packed-sdk-turn",
});
assert.equal(combInv.reused, false);
assert.equal(combInv.turn.status, "completed");
assert.equal(combInv.turn.resultText, "PACKED_SDK_RESULT");
assert.equal(combInv.session.summaryStatus, "idle");
await sdk.closeSession({ sessionId: combInv.session.sessionId });

await assert.rejects(
  () => sdk.listSessions({ cwd: path.join(repoDir, "nonexistent-sub") }),
  (err) => isStarClientError(err) && err.category === "invalid_argument" && err.code === "INVALID_CWD",
);
await assert.rejects(
  () => sdk.listModels({ cwd: path.join(repoDir, "nonexistent-sub") }),
  (err) => isStarClientError(err) && err.category === "invalid_argument" && err.code === "INVALID_CWD",
);
await assert.rejects(
  () => sdk.doctor({ cwd: path.join(repoDir, "nonexistent-sub"), refresh: false }),
  (err) => isStarClientError(err) && err.category === "invalid_argument" && err.code === "INVALID_CWD",
);
const sdkModels = await sdk.listModels({ cwd: repoDir, refresh: false });
assert.equal(sdkModels.harnesses.some((h) => h.harness === "mcode" && h.status === "ready"), true);
const cliModels = JSON.parse(
  execFileSync(packedBin, ["models", "--no-refresh"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(cliModels.data.observedCwd, sdkModels.observedCwd);
const cliModelsText = execFileSync(packedBin, ["models", "--no-refresh", "--output", "text"], {
  cwd: repoDir,
  encoding: "utf8",
});
assert.equal(cliModelsText.includes("defaultEffort=low"), true);
assert.equal(cliModelsText.includes("enabled=true"), false);
const sdkQuota = await sdk.getQuota({ refresh: true });
assert.equal(sdkQuota.refreshed, true);
assert.equal(sdkQuota.harnessStates.some((s) => s.harness === "mcode" && s.lastRefreshOutcome === "no_data"), true);
const cliQuota = JSON.parse(
  execFileSync(packedBin, ["quota"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(cliQuota.data.refreshed, false);
assert.equal(cliQuota.data.harnessStates.some((s) => s.harness === "mcode" && s.lastRefreshOutcome === "no_data"), true);
await assert.rejects(
  () => sdk.getStatus({ id: "ses_nonexistent" }),
  (err) => isStarClientError(err) && err.category === "not_found",
);
await assert.rejects(
  () => sdk.interrupt({ id: "nosuchsession", turnId }),
  (err) => isStarClientError(err) && err.category === "not_found" && err.code === "TURN_OR_SESSION_NOT_FOUND",
);
await assert.rejects(
  () => sdk.interrupt({ sessionId: "nosuchsession", turnId }),
  (err) => isStarClientError(err) && err.category === "not_found" && err.code === "SESSION_NOT_FOUND",
);

const diagRes = JSON.parse(
  execFileSync(packedBin, ["doctor"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal("archiveSummary" in diagRes.data, false);
assert.equal("harnesses" in (diagRes.data.harnessesSummary ?? {}), false);
assert.equal("daemonRunning" in (diagRes.data.node ?? {}), false);
const diagTextOut = execFileSync(packedBin, ["doctor", "--no-refresh", "--output", "text"], {
  cwd: repoDir,
  encoding: "utf8",
});
assert.equal(diagTextOut.includes("ConfigCallerEnv: unset"), true);
assert.equal(diagTextOut.includes("Outbox:"), true);
assert.equal(diagTextOut.includes("OutboxSync:"), false);

// D. Packed star setup & sdk.configureNode runtime parity (cold stdin save + hot no-hub switch + apply).
const coldSetupDir = path.join(path.dirname(process.env.UNTOUCHED_STATE_DIR), "packed-cold-setup");
const coldSetupSocket = path.join(path.dirname(process.env.UNTOUCHED_SOCKET_PATH), "pcs.sock");
const coldSetupRes = JSON.parse(
  execFileSync(
    packedBin,
    ["setup", "--node-name", "packed-cold-node", "--hub-url", "http://127.0.0.1:4391", "--token-stdin"],
    {
      cwd: repoDir,
      encoding: "utf8",
      input: "tok_packed_cold\\n",
      env: {
        ...process.env,
        STAR_STATE_DIR: coldSetupDir,
        STAR_SOCKET_PATH: coldSetupSocket,
      },
    },
  ),
);
assert.equal(coldSetupRes.kind, "data");
assert.equal(coldSetupRes.data.saved, true);
assert.equal(coldSetupRes.data.daemonRunning, false);
assert.equal(coldSetupRes.data.preConfiguredNodeId, "packed-cold-node");
assert.equal(coldSetupRes.data.archiveHubUrl, "http://127.0.0.1:4391");
assert.equal(existsSync(path.join(coldSetupDir, "star.sqlite")), false);

const hotSdkHub = await sdk.configureNode({
  hubUrl: "http://127.0.0.1:4392",
  ingestToken: "tok_packed_hot",
});
assert.equal(hotSdkHub.saved, true);
assert.equal(hotSdkHub.appliedToDaemon, true);
assert.equal(hotSdkHub.daemonRunning, true);
assert.equal(hotSdkHub.archiveHubUrl, "http://127.0.0.1:4392");

const hotCliNoHub = JSON.parse(
  execFileSync(packedBin, ["setup", "--no-hub"], { cwd: repoDir, encoding: "utf8" }),
);
assert.equal(hotCliNoHub.data.appliedToDaemon, true);
assert.equal(hotCliNoHub.data.archiveMode, "local_only");

// E. Packed stopDaemon / restartDaemon SDK & star daemon stop / restart CLI parity.
const stoppedUntouched = JSON.parse(
  execFileSync(
    packedBin,
    ["daemon", "stop"],
    {
      cwd: repoDir,
      encoding: "utf8",
      env: {
        ...process.env,
        STAR_STATE_DIR: process.env.UNTOUCHED_STATE_DIR,
        STAR_SOCKET_PATH: process.env.UNTOUCHED_SOCKET_PATH,
      },
    },
  ),
);
assert.equal(stoppedUntouched.kind, "data");
assert.equal(stoppedUntouched.variant, "alreadyStopped");
assert.equal(stoppedUntouched.data.alreadyStopped, true);
assert.equal(existsSync(process.env.UNTOUCHED_STATE_DIR), false);

const restartedViaSdk = await sdk.restartDaemon();
assert.equal(restartedViaSdk.running, true);
assert.notEqual(restartedViaSdk.pid, diagRes.data.diagnostics.pid);

const stoppedViaCli = JSON.parse(
  execFileSync(packedBin, ["daemon", "stop"], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
assert.equal(stoppedViaCli.kind, "data");
assert.equal(stoppedViaCli.variant, "stopped");
assert.equal(stoppedViaCli.data.stopped, true);
assert.equal(stoppedViaCli.data.alreadyStopped, false);

const restartedViaCli = JSON.parse(
  execFileSync(packedBin, ["daemon", "restart"], {
    cwd: repoDir,
    encoding: "utf8",
  }),
);
assert.equal(restartedViaCli.kind, "data");
assert.equal(restartedViaCli.variant, "running");

// F. Runtime dynamic STAR_MANAGED=1 toggle on an existing client instance rejects with zero side effects.
const dynNeverExport = path.join(path.dirname(repoDir), "never-dyn-managed-export");
process.env.STAR_MANAGED = "1";
try {
  for (const op of [
    () => sdk.getDaemonStatus(),
    () => sdk.stopDaemon(),
    () => sdk.configureNode({ noHub: true }),
    () => sdk.exportSession({ sessionId, outputDir: dynNeverExport }),
  ]) {
    await assert.rejects(
      op,
      (err) =>
        isStarClientError(err) &&
        err.category === "managed_forbidden" &&
        err.code === "MANAGED_RECURSION_FORBIDDEN",
    );
  }
  assert.equal(existsSync(dynNeverExport), false);
} finally {
  delete process.env.STAR_MANAGED;
}

// G. Local IPC protocol compatibility check: installed SDK & CLI reject incompatible daemon without replacing it.
const incompatStateDir = path.join(path.dirname(process.env.UNTOUCHED_STATE_DIR), "packed-incompat-state");
const incompatSocketPath = path.join(path.dirname(process.env.UNTOUCHED_SOCKET_PATH), "inc.sock");
let incompatHealthChecks = 0;
const incompatServer = http.createServer((req, res) => {
  if (req.url === "/healthz") {
    incompatHealthChecks += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        status: "ok",
        protocolVersion: 999,
        pid: process.pid,
        nodeId: "incompatible-packed-node",
        daemonInstanceId: "dmn_incompatible_packed",
      }),
    );
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => incompatServer.listen(incompatSocketPath, resolve));
try {
  const incompatRootSdk = createRootClient({
    cwd: repoDir,
    stateDir: incompatStateDir,
    socketPath: incompatSocketPath,
  });
  const incompatSubpathSdk = createStarClient({
    cwd: repoDir,
    stateDir: incompatStateDir,
    socketPath: incompatSocketPath,
  });
  for (const op of [
    () => incompatRootSdk.getDaemonStatus(),
    () => incompatSubpathSdk.startDaemon(),
  ]) {
    await assert.rejects(
      op,
      (err) =>
        isStarClientError(err) &&
        err.category === "node_conflict" &&
        err.code === "PROTOCOL_INCOMPATIBLE",
    );
  }
  for (const args of [["daemon", "status"], ["daemon", "start"], ["models"]]) {
    const cliIncompat = await new Promise((resolve, reject) => {
      const child = spawn(packedBin, args, {
        cwd: repoDir,
        env: {
          ...process.env,
          STAR_STATE_DIR: incompatStateDir,
          STAR_SOCKET_PATH: incompatSocketPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.once("error", reject);
      child.once("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(cliIncompat.status, 1, "Expected PROTOCOL_INCOMPATIBLE exit=1 for " + args.join(" "));
    assert.equal(cliIncompat.stdout, "");
    const parsedErr = JSON.parse(cliIncompat.stderr);
    assert.equal(parsedErr.data.code, "PROTOCOL_INCOMPATIBLE");
    assert.match(parsedErr.data.recommendedAction ?? "", /restart|stop|align/iu);
  }
  assert.ok(incompatHealthChecks >= 5);
  assert.equal(existsSync(incompatSocketPath), true);
} finally {
  await new Promise((resolve) => incompatServer.close(() => resolve()));
}

process.stdout.write(JSON.stringify({ daemonPid: restartedViaCli.data.pid }) + "\\n");
`,
          "utf8",
        );

        const untouchedStateDir = path.join(runtimeWorkDir, "untouched-state");
        const untouchedSocketPath = path.join(sockDir, "u.sock");
        const runtimeStdout = runExec(
          process.execPath,
          [path.join(consumerDir, "verify-runtime.mjs")],
          consumerDir,
          {
            ...isolatedEnv,
            PACKED_BIN: packedBin,
            TEST_REPO_DIR: repoDir,
            UNTOUCHED_STATE_DIR: untouchedStateDir,
            UNTOUCHED_SOCKET_PATH: untouchedSocketPath,
          },
        );
        const { daemonPid } = JSON.parse(runtimeStdout.trim()) as {
          readonly daemonPid: number;
        };
        runExec(
          process.execPath,
          [
            "--conditions=source",
            "--input-type=module",
            "-e",
            `import assert from "node:assert/strict";
import { createStarClient as createRoot, isStarClientError as isRootErr, StarClientError as RootErr } from "@boringparts/star";
import { createStarClient as createSub, isStarClientError as isSubErr, StarClientError as SubErr } from "@boringparts/star/client";
assert.equal(createRoot, createSub);
assert.equal(isRootErr, isSubErr);
assert.equal(RootErr, SubErr);
assert.equal(typeof createRoot, "function");`,
          ],
          consumerDir,
        );
        for (const sentinel of agentSentinels) {
          assert.equal(
            readFileSync(
              path.join(isolatedEnv.HOME!, sentinel.relPath),
              "utf8",
            ),
            sentinel.content,
            `Caller agent config ${sentinel.relPath} was modified`,
          );
        }
        try {
          process.kill(daemonPid, "SIGTERM");
          const stopDeadline = Date.now() + 4000;
          while (Date.now() < stopDeadline) {
            try {
              process.kill(daemonPid, 0);
              await new Promise((r) => setTimeout(r, 25));
            } catch {
              break;
            }
          }
        } catch {
          // Daemon already exited.
        }
      } finally {
        rmSync(sockDir, { recursive: true, force: true });
      }

      const passed = await runJourneys({ mode: "packed", packedBin });
      assert.deepStrictEqual(passed, ["packed:session-loop:passed"]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
