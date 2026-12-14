import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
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
import test, { after, before, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  hubDiagnosticsSchema,
  hubIngestBatchAckSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  transcriptRecordSchema,
  type HubIngestBatchRequest,
} from "@star/protocol";
import {
  HUB_RUNTIME_EVIDENCE_FILENAME,
  readVerifiedHubCandidates,
  resolveVerifyPlatformMode,
  selectHubCandidateForPlatform,
  writeJsonAtomic,
  type HubPlatformCandidate,
  type HubRuntimeEvidence,
  type VerifiedHubCandidates,
} from "@star/tooling-config/hub-candidates";
import {
  computeSha256,
  computeSha512Sri,
  readNpmCandidatesManifest,
} from "@star/tooling-config/npm-candidates";

import {
  installCliPackages,
  type InstalledClis,
} from "./support/cli-install.ts";
import {
  assertGitRepoUnmodified,
  createIsolatedNodeContext,
  isPidAlive,
  parseAttachmentDownloadOutput,
  parseCliDataEnvelope,
  parseCloseOutput,
  parseCreateOutput,
  parseDoctorOutput,
  parseExportSummaryOutput,
  parseMilestoneLogEvents,
  parseModelsOutput,
  parseSendOutput,
  parseSessionStatusOutput,
  runCliSubprocess,
  stopStarDaemonCleanly,
  waitForPidExit,
  waitForSessionsArchiveConfirmed,
  type IsolatedNodeContext,
} from "./support/cli-runner.ts";
import {
  FAKE_ACP_ATTACHMENT_BYTES,
  FAKE_ACP_ATTACHMENT_NAME,
  FAKE_ACP_HARNESS_VERSION,
  FAKE_ACP_MODEL,
  FAKE_ACP_PROVIDER,
  installFakeAcpBinaries,
} from "./support/fake-acp-harness.ts";
import {
  allocateDualHubInstanceCandidates,
  assertStandaloneComposeDefaults,
  dockerImageExists,
  inspectComposeConfig,
  inspectDockerImageId,
  makeStandaloneComposeEnv,
  prepareIsolatedComposeWorkspace,
  startIsolatedHubCompose,
  verifyDualHubInstanceIdentities,
  type RunningHub,
} from "./support/hub-compose.ts";
import { moveAndVerifyOfflineExport } from "./support/verify-export.ts";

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
    readonly localOnly?: boolean;
  }): Promise<{
    readonly session: { readonly sessionId: string };
  }>;
  invokeAndWait(input: {
    readonly harness: string;
    readonly model: string;
    readonly workspace: "worktree" | "inherit";
    readonly cwd?: string;
    readonly prompt: string;
    readonly localOnly?: boolean;
  }): Promise<{
    readonly session: {
      readonly sessionId: string;
      readonly summaryStatus: string;
    };
    readonly turn: { readonly turnId: string; readonly status: string };
    readonly wait: { readonly satisfied: boolean };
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
  getSessionTranscript(input: { readonly sessionId: string }): Promise<{
    readonly items: readonly {
      readonly entryId: string;
      readonly kind: string;
      readonly turnId?: string;
      readonly attachment?: { readonly attachmentId: string };
    }[];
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
  getSessionLedger(input: { readonly sessionId: string }): Promise<{
    readonly items: readonly {
      readonly turnId: string;
      readonly totalTokens?: number;
    }[];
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

type InstalledStarSdkModule = {
  readonly createRootStarClient: InstalledStarSdkFactory;
  readonly createStarClient: InstalledStarSdkFactory;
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
  const [resolvedRoot, resolvedClient] = await Promise.all([
    import(pathToFileURL(rootEntryPath).href) as Promise<unknown>,
    import(pathToFileURL(clientEntryPath).href) as Promise<unknown>,
  ]);
  const rootMod = asObjectRecord(resolvedRoot, "@boringparts/star");
  const clientMod = asObjectRecord(resolvedClient, "@boringparts/star/client");
  assert.equal(typeof rootMod.createStarClient, "function");
  assert.equal(typeof rootMod.isStarClientError, "function");
  assert.equal(typeof rootMod.StarClientError, "function");
  assert.equal(typeof clientMod.createStarClient, "function");
  assert.equal(typeof clientMod.isStarClientError, "function");
  assert.equal(typeof clientMod.StarClientError, "function");
  assert.equal(rootMod.createStarClient, clientMod.createStarClient);
  assert.equal(rootMod.isStarClientError, clientMod.isStarClientError);
  assert.equal(rootMod.StarClientError, clientMod.StarClientError);
  return {
    createRootStarClient: rootMod.createStarClient as InstalledStarSdkFactory,
    createStarClient: clientMod.createStarClient as InstalledStarSdkFactory,
    isStarClientError:
      clientMod.isStarClientError as InstalledStarSdkModule["isStarClientError"],
  };
}

void test("Standalone compose.yaml resolves GHCR default and pinned tag without build context", async () => {
  const verified = await readVerifiedHubCandidates(undefined, {
    expectedPlatformMode: resolveVerifyPlatformMode(),
  });
  const workspace = await prepareIsolatedComposeWorkspace({
    sourceComposePath: verified.composePath,
    prefix: "star-compose-default-",
  });
  try {
    const dirEntries = await readdir(workspace.composeDir);
    assert.deepStrictEqual(dirEntries, ["compose.yaml"]);
    assert.equal(
      existsSync(path.join(workspace.composeDir, "Dockerfile")),
      false,
    );
    assert.equal(
      existsSync(path.join(workspace.composeDir, "node_modules")),
      false,
    );

    const projectName = `star-compose-cfg-${String(process.pid)}-${randomBytes(3).toString("hex")}`;
    const defaultConfig = await inspectComposeConfig({
      composePath: workspace.composePath,
      projectName,
      env: makeStandaloneComposeEnv(),
    });
    assertStandaloneComposeDefaults(defaultConfig);

    const pinnedConfig = await inspectComposeConfig({
      composePath: workspace.composePath,
      projectName,
      env: makeStandaloneComposeEnv({
        STAR_HUB_IMAGE: "ghcr.io/boringparts/star-hub:0.1.0",
      }),
    });
    assert.equal(pinnedConfig.image, "ghcr.io/boringparts/star-hub:0.1.0");
    assert.equal(pinnedConfig.hasBuild, false);
  } finally {
    await workspace.cleanup();
  }
});

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

void describe("Standalone Hub Compose deployment and release gate", () => {
  let candidates: VerifiedHubCandidates | undefined;
  let nativeCandidate: HubPlatformCandidate | undefined;

  before(async () => {
    candidates = await readVerifiedHubCandidates(undefined, {
      expectedPlatformMode: resolveVerifyPlatformMode(),
    });
    for (const candidate of candidates.platforms) {
      assert.equal(
        await dockerImageExists(candidate.localTag),
        true,
        `Expected prepared Hub candidate image '${candidate.localTag}' (${candidate.platform}) to be loaded before e2e tests`,
      );
      assert.equal(
        await inspectDockerImageId(candidate.localTag),
        candidate.imageId,
      );
    }
    nativeCandidate = selectHubCandidateForPlatform(candidates);
  });

  after(async () => {
    if (candidates !== undefined) {
      for (const candidate of candidates.platforms) {
        assert.equal(
          await dockerImageExists(candidate.localTag),
          true,
          `Shared candidate image '${candidate.localTag}' (${candidate.platform}) must remain intact after instance cleanups`,
        );
        assert.equal(
          await inspectDockerImageId(candidate.localTag),
          candidate.imageId,
        );
      }
    }
  });

  void it("deploys standalone compose.yaml in source-free directory with custom tokens, healthcheck, restart persistence, and shared image cleanup", async () => {
    assert.ok(candidates !== undefined);
    assert.ok(nativeCandidate !== undefined);
    assert.ok(nativeCandidate.imageId.startsWith("sha256:"));
    assert.ok(nativeCandidate.platformManifestDigest.startsWith("sha256:"));

    const customIngestToken = `deployer-ingest-${randomBytes(12).toString("hex")}`;
    const customReadToken = `deployer-read-${randomBytes(12).toString("hex")}`;
    let primaryHub: RunningHub | undefined;
    let secondaryHub: RunningHub | undefined;

    try {
      primaryHub = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "primaryHub",
        candidate: nativeCandidate,
        productVersion: candidates.productVersion,
        sourceComposePath: candidates.composePath,
        ingestToken: customIngestToken,
        readToken: customReadToken,
      });
      assert.deepStrictEqual(await readdir(primaryHub.composeDir), [
        "compose.yaml",
      ]);
      assert.equal(
        existsSync(path.join(primaryHub.composeDir, "Dockerfile")),
        false,
      );
      assert.equal(
        existsSync(path.join(primaryHub.composeDir, "node_modules")),
        false,
      );
      assert.equal(primaryHub.imageTag, nativeCandidate.localTag);
      assert.equal(primaryHub.hubImageId, nativeCandidate.imageId);
      assert.equal(
        primaryHub.platformManifestDigest,
        nativeCandidate.platformManifestDigest,
      );
      assert.equal(
        primaryHub.getRuntimeIdentityChecks().startup.observedNodeArch,
        nativeCandidate.expectedNodeArch,
      );
      assert.equal(
        primaryHub.getRuntimeIdentityChecks().startup.observedServiceVersion,
        candidates.productVersion,
      );
      assertStandaloneComposeDefaults(primaryHub.defaultConfig);

      const runtime = await primaryHub.inspectRuntimeEvidence();
      assert.equal(runtime.healthStatus, "healthy");
      const healthRes = await fetch(`${primaryHub.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepStrictEqual(await healthRes.json(), { status: "ok" });

      // Deployer-chosen tokens enforce strict read vs ingest separation.
      const unauthNodes = await fetch(`${primaryHub.baseUrl}/api/v1/nodes`);
      assert.equal(unauthNodes.status, 401);
      const unauthIngest = await fetch(
        `${primaryHub.baseUrl}/api/v1/ingest/batch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(unauthIngest.status, 401);

      const ingestOnRead = await fetch(`${primaryHub.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${customIngestToken}` },
      });
      assert.equal(ingestOnRead.status, 403);

      const readOnIngest = await fetch(
        `${primaryHub.baseUrl}/api/v1/ingest/batch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${customReadToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      assert.equal(readOnIngest.status, 403);

      const authorizedNodes = await fetch(
        `${primaryHub.baseUrl}/api/v1/nodes`,
        {
          headers: { authorization: `Bearer ${customReadToken}` },
        },
      );
      assert.equal(authorizedNodes.status, 200);

      // Ingest a confirmed archive batch using customIngestToken.
      const nodeId = `deployer-node-${randomBytes(3).toString("hex")}`;
      const sessionId = `ses_compose_${randomBytes(4).toString("hex")}`;
      const turnId = `trn_compose_${randomBytes(4).toString("hex")}`;
      const entryId = `ent_compose_${randomBytes(4).toString("hex")}`;
      const observedAt = "2026-12-14T12:00:00.000Z";
      const replyText =
        "Confirmed archive payload across Compose stop/restart.";
      const replyBytes = Buffer.from(replyText, "utf8");
      const replyHash = sha256Hex(replyBytes);

      const batch: HubIngestBatchRequest = {
        nodeId,
        sentAt: observedAt,
        blobs: [
          {
            blobHash: replyHash,
            byteLength: replyBytes.byteLength,
            encoding: "base64",
            contentBase64: replyBytes.toString("base64"),
          },
        ],
        attachments: [],
        sessions: [
          {
            factHash: sha256Hex(sessionId),
            session: {
              sessionId,
              nodeId,
              lifecycle: "closed",
              summaryStatus: "closed",
              executionTarget: {
                harness: "mcode",
                model: FAKE_ACP_MODEL,
              },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: "/tmp/deployer-cwd",
                effectiveCwd: "/tmp/deployer-cwd",
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "hub",
              archiveHubUrl: primaryHub.baseUrl,
              nativeContextRecoverable: true,
              turnCount: 1,
              latestTurnId: turnId,
              latestTurnStatus: "completed",
              createdAt: observedAt,
              updatedAt: observedAt,
              closedAt: observedAt,
            },
          },
        ],
        turns: [
          {
            factHash: sha256Hex(turnId),
            turn: {
              turnId,
              sessionId,
              turnSeq: 1,
              status: "completed",
              requestedTarget: {
                harness: "mcode",
                model: FAKE_ACP_MODEL,
              },
              effortSelection: "harness_default",
              promptText: "Verify standalone Compose persistence",
              resultText: replyText,
              hasTranscriptGap: false,
              startedAt: observedAt,
              endedAt: observedAt,
            },
          },
        ],
        transcriptEntries: [
          {
            factHash: sha256Hex(entryId),
            entry: {
              entryId,
              sessionId,
              sequence: 1,
              turnId,
              observedAt,
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "final",
              contentBlobHash: replyHash,
              byteLength: replyBytes.byteLength,
              completeness: "complete",
            },
          },
        ],
        toolCalls: [],
        milestones: [],
        usageLedger: [],
        quotaSnapshots: [],
      };

      const ingestRes = await fetch(
        `${primaryHub.baseUrl}/api/v1/ingest/batch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${customIngestToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        },
      );
      assert.equal(ingestRes.status, 200);
      const ack = hubIngestBatchAckSchema.parse(await ingestRes.json());
      assert.equal(ack.acked.length, 4);
      assert.deepStrictEqual(
        ack.acked.map((item) => item.factKind).toSorted(),
        ["blob", "session", "transcript_entry", "turn"],
      );
      assert.equal(ack.unconfirmed.length, 0);
      assert.equal(ack.conflicts.length, 0);

      // Cleaning up another instance that shares the same candidate image must not remove it.
      secondaryHub = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "secondaryHub",
        candidate: nativeCandidate,
        productVersion: candidates.productVersion,
        sourceComposePath: candidates.composePath,
      });
      assert.equal(secondaryHub.imageTag, nativeCandidate.localTag);
      assert.equal(secondaryHub.hubImageId, nativeCandidate.imageId);
      assert.deepStrictEqual(await readdir(secondaryHub.composeDir), [
        "compose.yaml",
      ]);
      await secondaryHub.cleanup();
      secondaryHub = undefined;
      assert.equal(await dockerImageExists(nativeCandidate.localTag), true);
      assert.equal(
        await inspectDockerImageId(nativeCandidate.localTag),
        nativeCandidate.imageId,
      );
      const healthDuringSecondaryCleanup = await fetch(
        `${primaryHub.baseUrl}/healthz`,
      );
      assert.equal(healthDuringSecondaryCleanup.status, 200);

      // Stop and restart primaryHub, then verify the confirmed archive is fully readable.
      const stopResult = await primaryHub.stopGracefully(15);
      assert.equal(stopResult.status, "exited");
      assert.equal(stopResult.exitCode, 0);
      assert.equal(stopResult.oomKilled, false);
      await primaryHub.restart();
      const primaryRestartIdentity =
        primaryHub.getRuntimeIdentityChecks().afterRestart;
      assert.ok(primaryRestartIdentity !== undefined);
      assert.equal(
        primaryRestartIdentity.observedImageId,
        nativeCandidate.imageId,
      );
      assert.equal(
        primaryRestartIdentity.observedNodeArch,
        nativeCandidate.expectedNodeArch,
      );

      const sessionAfterRestartRes = await fetch(
        `${primaryHub.baseUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`,
        {
          headers: { authorization: `Bearer ${customReadToken}` },
        },
      );
      assert.equal(sessionAfterRestartRes.status, 200);
      const sessionAfterRestart = hubSessionDetailResponseSchema.parse(
        await sessionAfterRestartRes.json(),
      );
      assert.equal(sessionAfterRestart.session.sessionId, sessionId);
      assert.equal(sessionAfterRestart.turns.length, 1);
      assert.equal(sessionAfterRestart.turns[0]?.turnId, turnId);
      assert.equal(sessionAfterRestart.transcriptEntries.length, 1);
      assert.equal(sessionAfterRestart.transcriptEntries[0]?.entryId, entryId);

      const entryAfterRestartRes = await fetch(
        `${primaryHub.baseUrl}/api/v1/transcript-entries/${encodeURIComponent(entryId)}`,
        {
          headers: { authorization: `Bearer ${customReadToken}` },
        },
      );
      assert.equal(entryAfterRestartRes.status, 200);
      const entryAfterRestart = transcriptRecordSchema.parse(
        await entryAfterRestartRes.json(),
      );
      assert.equal(entryAfterRestart.contentText, replyText);
    } finally {
      await secondaryHub?.cleanup().catch(() => undefined);
      await primaryHub?.cleanup().catch(() => undefined);
    }
  });

  void it("Unauthenticated release gate: Docker Hub + standalone CLI & SDK + lifecycle + export", async (t) => {
    assert.ok(candidates !== undefined);
    const assignedHubs = allocateDualHubInstanceCandidates(candidates);
    const hubACandidate = assignedHubs.hubA;
    const hubBCandidate = assignedHubs.hubB;
    let clis: InstalledClis | undefined;
    let hubA: RunningHub | undefined;
    let hubB: RunningHub | undefined;
    let fakeBinDir: string | undefined;
    let nodeCtx: IsolatedNodeContext | undefined;
    let daemonPid: number | undefined;
    let hubAQueryExportPassed = false;
    let hubBQueryExportPassed = false;
    let failureCaptured = false;

    try {
      clis = await installCliPackages("star-e2e-clis-");
      assert.equal(clis.star.artifact.version, candidates.productVersion);
      assert.equal(clis.starHub.artifact.version, candidates.productVersion);
      assert.equal(clis.batchDir, candidates.batchDir);

      const candidateManifest = await readNpmCandidatesManifest(clis.batchDir);
      assert.equal(candidateManifest.productVersion, candidates.productVersion);
      assert.equal(
        candidateManifest.productVersion,
        clis.star.artifact.version,
      );
      assert.equal(
        candidateManifest.productVersion,
        clis.starHub.artifact.version,
      );
      for (const installed of [clis.star, clis.starHub] as const) {
        const expectedEntry = candidateManifest.packages.find(
          (entry) => entry.name === installed.artifact.packageName,
        );
        assert.ok(
          expectedEntry !== undefined,
          `Missing ${installed.artifact.packageName} in candidate manifest ${clis.manifestPath}`,
        );
        assert.equal(installed.artifact.filename, expectedEntry.filename);
        assert.equal(installed.artifact.version, expectedEntry.version);
        assert.equal(
          installed.artifact.tarballPath,
          path.resolve(clis.batchDir, expectedEntry.relativePath),
        );
        assert.equal(installed.artifact.integrity, expectedEntry.integrity);
        assert.equal(installed.artifact.sha256, expectedEntry.sha256);
        assert.equal(installed.artifact.byteLength, expectedEntry.byteLength);

        const tarballBytes = await readFile(installed.artifact.tarballPath);
        assert.equal(tarballBytes.byteLength, expectedEntry.byteLength);
        assert.equal(computeSha512Sri(tarballBytes), expectedEntry.integrity);
        assert.equal(computeSha256(tarballBytes), expectedEntry.sha256);

        const installedPkgDir = path.join(
          installed.installDir,
          "node_modules",
          ...installed.artifact.packageName.split("/"),
        );
        const installedManifest = JSON.parse(
          await readFile(path.join(installedPkgDir, "package.json"), "utf8"),
        ) as { readonly name?: string; readonly version?: string };
        assert.equal(installedManifest.name, expectedEntry.name);
        assert.equal(installedManifest.version, expectedEntry.version);
        t.diagnostic(
          `Verified candidate ${expectedEntry.name}@${expectedEntry.version} (${expectedEntry.filename}, integrity=${expectedEntry.integrity}, sha256=${expectedEntry.sha256})`,
        );
      }
      hubA = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "hubA",
        candidate: hubACandidate,
        productVersion: candidates.productVersion,
        sourceComposePath: candidates.composePath,
      });
      hubB = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "hubB",
        candidate: hubBCandidate,
        productVersion: candidates.productVersion,
        sourceComposePath: candidates.composePath,
      });
      assert.equal(hubA.imageTag, hubACandidate.localTag);
      assert.equal(hubB.imageTag, hubBCandidate.localTag);
      assert.equal(hubA.hubImageId, hubACandidate.imageId);
      assert.equal(hubB.hubImageId, hubBCandidate.imageId);
      assert.equal(
        hubA.platformManifestDigest,
        hubACandidate.platformManifestDigest,
      );
      assert.equal(
        hubB.platformManifestDigest,
        hubBCandidate.platformManifestDigest,
      );
      assert.notEqual(hubA.port, hubB.port);
      assert.notEqual(hubA.ingestToken, hubB.ingestToken);
      assert.notEqual(hubA.readToken, hubB.readToken);
      assert.deepStrictEqual(await readdir(hubA.composeDir), ["compose.yaml"]);
      assert.deepStrictEqual(await readdir(hubB.composeDir), ["compose.yaml"]);
      assert.ok(
        hubA.hubImageId.startsWith("sha256:"),
        `Expected Hub A Docker image SHA-256 digest, got '${hubA.hubImageId}'`,
      );
      assert.ok(
        hubB.hubImageId.startsWith("sha256:"),
        `Expected Hub B Docker image SHA-256 digest, got '${hubB.hubImageId}'`,
      );
      const hubAStartupCheck = hubA.getRuntimeIdentityChecks().startup;
      const hubBStartupCheck = hubB.getRuntimeIdentityChecks().startup;
      verifyDualHubInstanceIdentities({
        platformMode: candidates.platformMode,
        expectedProductVersion: candidates.productVersion,
        hubA: { candidate: hubACandidate, identity: hubAStartupCheck },
        hubB: { candidate: hubBCandidate, identity: hubBStartupCheck },
      });
      fakeBinDir = await mkdtemp(path.join(tmpdir(), "star-e2e-bins-"));
      await installFakeAcpBinaries(fakeBinDir);

      // Start cold with no ambient Hub/node env vars so setup/restart/conflict flows stay authentic.
      nodeCtx = await createIsolatedNodeContext({
        mode: "fake",
        hub: hubA,
        fakeBinDir,
        initialHubMode: "unconfigured",
      });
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
      const sdkModule = await loadInstalledStarSdk(clis.star.installDir);
      const rootSdk = sdkModule.createRootStarClient({
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
      });
      const sdk = sdkModule.createStarClient({
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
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
        { cwd: clis.star.installDir, env: nodeCtx.starHubEnv },
      );
      assert.equal(
        sourceCondImport.exitCode,
        0,
        `--conditions=source import failed: ${sourceCondImport.stderr}`,
      );

      const starVersionRes = await runCliSubprocess(
        clis.star.binPath,
        ["--version"],
        {
          cwd: clis.star.installDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        },
      );
      assert.equal(starVersionRes.exitCode, 0, starVersionRes.stderr);
      assert.equal(
        starVersionRes.stdout.trim(),
        `star ${clis.star.artifact.version}`,
      );
      const starHelpRes = await runCliSubprocess(
        clis.star.binPath,
        ["--help"],
        {
          cwd: clis.star.installDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        },
      );
      assert.equal(starHelpRes.exitCode, 0, starHelpRes.stderr);
      assert.ok(starHelpRes.stdout.includes("invoke"));
      const starSchemaRes = await runCliSubprocess(
        clis.star.binPath,
        ["--schema"],
        {
          cwd: clis.star.installDir,
          env: nodeCtx.starEnv,
          redactSecrets: secrets,
        },
      );
      assert.equal(starSchemaRes.exitCode, 0, starSchemaRes.stderr);
      const parsedStarSchema = JSON.parse(starSchemaRes.stdout) as {
        readonly kind?: string;
        readonly command?: string;
      };
      assert.equal(parsedStarSchema.kind, "directory");
      assert.equal(parsedStarSchema.command, "star");

      const runStarHub = async <T>(
        targetHub: RunningHub,
        args: readonly string[],
        label: string,
        parser: (raw: unknown) => T,
      ): Promise<T> => {
        const result = await runCliSubprocess(
          clis!.starHub.binPath,
          [
            ...args,
            "--hub-url",
            targetHub.baseUrl,
            "--token",
            targetHub.readToken,
            "--json",
          ],
          {
            cwd: clis!.starHub.installDir,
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
        clis.starHub.binPath,
        ["--version"],
        {
          cwd: clis.starHub.installDir,
          env: nodeCtx.starHubEnv,
        },
      );
      assert.equal(hubVersionCli.exitCode, 0, hubVersionCli.stderr);
      assert.equal(
        hubVersionCli.stdout,
        `star-hub ${clis.starHub.artifact.version}\n`,
      );
      assert.equal(hubVersionCli.stderr, "");

      const hubHelpCli = await runCliSubprocess(
        clis.starHub.binPath,
        ["--help"],
        {
          cwd: clis.starHub.installDir,
          env: nodeCtx.starHubEnv,
        },
      );
      assert.equal(hubHelpCli.exitCode, 0, hubHelpCli.stderr);
      assert.equal(hubHelpCli.stderr, "");
      for (const cmd of ["nodes", "sessions", "session", "entry", "export"]) {
        assert.ok(hubHelpCli.stdout.includes(cmd), `Missing ${cmd} in --help`);
      }

      const hubSchemaCli = await runCliSubprocess(
        clis.starHub.binPath,
        ["--schema"],
        {
          cwd: clis.starHub.installDir,
          env: nodeCtx.starHubEnv,
        },
      );
      assert.equal(hubSchemaCli.exitCode, 0, hubSchemaCli.stderr);
      assert.equal(hubSchemaCli.stderr, "");
      const hubSchemaDoc = asObjectRecord(
        JSON.parse(hubSchemaCli.stdout),
        "star-hub --schema",
      );
      assert.equal(hubSchemaDoc.schemaVersion, "6");
      assert.equal(hubSchemaDoc.kind, "directory");

      const runtime = await hubA.inspectRuntimeEvidence();
      assert.ok(
        runtime.idOutput.includes("uid=1001(app) gid=1001(nodejs)"),
        `Unexpected hubA container UID/GID: ${runtime.idOutput}`,
      );
      assert.equal(runtime.inspectUser, "1001:1001");
      assert.equal(runtime.pid1CommandLine, "node dist/server.js");
      assert.equal(runtime.sqliteExists, true, runtime.dataDirListing);
      assert.equal(runtime.healthStatus, "healthy");

      const hubBRuntime = await hubB.inspectRuntimeEvidence();
      assert.ok(
        hubBRuntime.idOutput.includes("uid=1001(app) gid=1001(nodejs)"),
        `Unexpected hubB container UID/GID: ${hubBRuntime.idOutput}`,
      );
      assert.equal(hubBRuntime.inspectUser, "1001:1001");
      assert.equal(hubBRuntime.pid1CommandLine, "node dist/server.js");
      assert.equal(hubBRuntime.sqliteExists, true, hubBRuntime.dataDirListing);
      assert.equal(hubBRuntime.healthStatus, "healthy");

      const healthzRes = await fetch(`${hubA.baseUrl}/healthz`);
      assert.equal(healthzRes.status, 200);
      assert.deepStrictEqual(await healthzRes.json(), { status: "ok" });
      const hubBHealthzRes = await fetch(`${hubB.baseUrl}/healthz`);
      assert.equal(hubBHealthzRes.status, 200);
      assert.deepStrictEqual(await hubBHealthzRes.json(), { status: "ok" });

      const unauthReadRes = await fetch(`${hubA.baseUrl}/api/v1/nodes`);
      assert.equal(unauthReadRes.status, 401);
      const unauthIngestRes = await fetch(
        `${hubA.baseUrl}/api/v1/ingest/batch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(unauthIngestRes.status, 401);

      const ingestOnReadRes = await fetch(`${hubA.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${hubA.ingestToken}` },
      });
      assert.equal(ingestOnReadRes.status, 403);

      const readOnIngestRes = await fetch(
        `${hubA.baseUrl}/api/v1/ingest/batch`,
        {
          method: "POST",
          headers: {
            authorization: `Bearer ${hubA.readToken}`,
            "content-type": "application/json",
          },
          body: "{}",
        },
      );
      assert.equal(readOnIngestRes.status, 403);

      const hubBUnauthRes = await fetch(`${hubB.baseUrl}/api/v1/nodes`);
      assert.equal(hubBUnauthRes.status, 401);
      const hubBIngestOnReadRes = await fetch(`${hubB.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${hubB.ingestToken}` },
      });
      assert.equal(hubBIngestOnReadRes.status, 403);
      const hubATokenOnHubBRes = await fetch(`${hubB.baseUrl}/api/v1/nodes`, {
        headers: { authorization: `Bearer ${hubA.readToken}` },
      });
      assert.equal(hubATokenOnHubBRes.status, 401);

      const wrongTokenCli = await runCliSubprocess(
        clis.starHub.binPath,
        [
          "nodes",
          "--hub-url",
          hubA.baseUrl,
          "--token",
          hubA.ingestToken,
          "--json",
        ],
        {
          cwd: clis.starHub.installDir,
          env: nodeCtx.starHubEnv,
        },
      );
      assertHubForbiddenWithoutTokenLeak({
        result: wrongTokenCli,
        ingestToken: hubA.ingestToken,
        readToken: hubA.readToken,
      });

      const wrongEnvTokenCli = await runCliSubprocess(
        clis.starHub.binPath,
        ["sessions", "--json"],
        {
          cwd: clis.starHub.installDir,
          env: {
            ...nodeCtx.starHubEnv,
            STAR_HUB_URL: hubA.baseUrl,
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
        clis.star.binPath,
        ["daemon", "status", "--json"],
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
        clis.star.binPath,
        ["doctor", "--no-refresh", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(coldCliDoctor.exitCode, 0, coldCliDoctor.stderr);
      const coldDoctorParsed = parseDoctorOutput(coldCliDoctor.stdout);
      assert.equal(coldDoctorParsed.daemonRunning, false);
      assert.equal(coldDoctorParsed.snapshotAvailable, false);

      assert.equal((await sdk.getDaemonStatus()).running, false);
      assert.equal((await sdk.doctor({ refresh: false })).daemonRunning, false);
      assert.equal(
        existsSync(path.join(nodeCtx.stateDir, "star.sqlite")),
        false,
      );

      // 2. Non-interactive setup (cold save without starting daemon) -> startDaemon -> verify catalog.
      const coldSetupRes = await runCliSubprocess(
        clis.star.binPath,
        [
          "setup",
          "--node-name",
          nodeCtx.nodeId,
          "--hub-url",
          hubA.baseUrl,
          "--token-stdin",
          "--json",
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
      assert.equal(
        existsSync(path.join(nodeCtx.stateDir, "star.sqlite")),
        false,
      );

      const startedSdk = await sdk.startDaemon();
      assert.equal(startedSdk.running, true);
      assert.equal(startedSdk.nodeId, nodeCtx.nodeId);
      assert.equal(startedSdk.config.archiveHubUrl, hubA.baseUrl);
      daemonPid = startedSdk.pid;
      assert.ok(daemonPid !== undefined);

      const doctorRes = await runCliSubprocess(
        clis.star.binPath,
        ["doctor", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(doctorRes.exitCode, 0, doctorRes.stderr);
      const doctorData = parseDoctorOutput(doctorRes.stdout);
      assert.equal(doctorData.ok, true);
      assert.ok(doctorData.diagnostics !== undefined);
      daemonPid = doctorData.diagnostics.pid;
      assert.equal(doctorData.diagnostics.nodeId, nodeCtx.nodeId);
      assert.equal(
        doctorData.diagnostics.outbox.configuredHubUrl,
        hubA.baseUrl,
      );
      const mcodeHealth = doctorData.diagnostics.harnesses.find(
        (item) => item.harness === "mcode",
      );
      assert.equal(mcodeHealth?.status, "ready");
      assert.equal(mcodeHealth?.version, FAKE_ACP_HARNESS_VERSION);

      const modelsRes = await runCliSubprocess(
        clis.star.binPath,
        ["models", "--refresh", "--json"],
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

      // 3. Cross-terminal destination conflict rejection with zero session or worktree side effects.
      const conflictEnv = {
        ...nodeCtx.starEnv,
        STAR_HUB_URL: hubB.baseUrl,
        STAR_HUB_INGEST_TOKEN: hubB.ingestToken,
      };
      const conflictCli = await runCliSubprocess(
        clis.star.binPath,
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
          "--json",
        ],
        { cwd: nodeCtx.repoDir, env: conflictEnv, redactSecrets: secrets },
      );
      assert.equal(conflictCli.exitCode, 1);

      const conflictSdk = sdkModule.createStarClient({
        cwd: nodeCtx.repoDir,
        env: conflictEnv,
      });
      await assert.rejects(
        () =>
          conflictSdk.createSession({
            harness: "mcode",
            model: FAKE_ACP_MODEL,
            workspace: "worktree",
            cwd: nodeCtx!.repoDir,
          }),
        (err) =>
          sdkModule.isStarClientError(err) &&
          err.category === "config_conflict" &&
          err.code === "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.deepStrictEqual(
        (await sdk.listSessions({ allRepos: true, includeClosed: true })).items,
        [],
      );
      assert.deepStrictEqual(await readdir(nodeCtx.worktreesDir), []);

      // 4. Cross CLI + installed SDK workflow: CLI create & send --detach -> SDK wait & inspect, plus SDK invokeAndWait -> CLI inspect.
      const createRes = await runCliSubprocess(
        clis.star.binPath,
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
          "--json",
        ],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(createRes.exitCode, 0, createRes.stderr);
      const created = parseCreateOutput(createRes.stdout);
      assert.equal(created.summaryStatus, "created");
      assert.equal(created.archiveMode, "hub");
      const sessionId = created.sessionId;
      const worktreePath = created.workspace.worktreePath;
      assert.ok(
        worktreePath !== undefined,
        "Expected worktreePath from create",
      );

      const turn1Prompt = "ACP turn 1 [INLINE_ATTACHMENT]";
      const send1Res = await runCliSubprocess(
        clis.star.binPath,
        ["send", sessionId, "-p", turn1Prompt, "--detach", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(send1Res.exitCode, 0, send1Res.stderr);
      const send1 = parseSendOutput(send1Res.stdout, "star send turn 1");
      const turn1Id = send1.turnId;

      const sdkWait1 = await sdk.waitForTurns({ ids: [turn1Id], mode: "all" });
      assert.equal(sdkWait1.satisfied, true);
      assert.equal(sdkWait1.turns[0]?.status, "completed");

      const sdkStatus1 = await rootSdk.getSessionStatus({ sessionId });
      assert.equal(sdkStatus1.latestTurn?.turnId, turn1Id);
      assert.ok(sdkStatus1.toolCallsCount >= 1);
      const observedNativeId =
        sdkStatus1.session.observedTarget?.nativeSessionId;
      assert.ok(
        observedNativeId !== undefined &&
          observedNativeId.startsWith("native-acp-"),
        `Expected nativeSessionId starting with native-acp-, got ${String(observedNativeId)}`,
      );

      const sdkTx1 = await sdk.getSessionTranscript({ sessionId });
      const attIndex1 = sdkTx1.items.find((i) => i.attachment !== undefined);
      assert.ok(
        attIndex1?.attachment !== undefined,
        "Expected inline attachment via SDK",
      );
      const msgIndex1 = sdkTx1.items.find(
        (i) => i.kind === "assistant_message",
      );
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
      const sdkLedger1 = await sdk.getSessionLedger({ sessionId });
      assert.ok(sdkLedger1.items.some((item) => item.turnId === turn1Id));

      const sdkToCli = await sdk.invokeAndWait({
        harness: "mcode",
        model: FAKE_ACP_MODEL,
        workspace: "inherit",
        cwd: inheritWorkDir,
        prompt: "SDK-to-CLI invoke",
      });
      assert.equal(sdkToCli.turn.status, "completed");
      const sdkLogsCli = await runCliSubprocess(
        clis.star.binPath,
        ["logs", sdkToCli.session.sessionId, "--tail", "20", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(sdkLogsCli.exitCode, 0, sdkLogsCli.stderr);
      const sdkCloseCli = await runCliSubprocess(
        clis.star.binPath,
        ["close", sdkToCli.session.sessionId, "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(sdkCloseCli.exitCode, 0, sdkCloseCli.stderr);

      // 5. Safe restart: corrupt config refuses shutdown while old healthy PID survives -> repair -> restart -> resume native context on open session!
      const configPath = path.join(nodeCtx.stateDir, "config.json");
      await writeFile(configPath, "{broken-config", "utf8");

      const corruptRestartCli = await runCliSubprocess(
        clis.star.binPath,
        ["daemon", "restart", "--json"],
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
        clis.star.binPath,
        ["setup", "--hub-url", hubA.baseUrl, "--token-stdin", "--json"],
        {
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          stdin: `${hubA.ingestToken}\n`,
          redactSecrets: secrets,
        },
      );
      assert.equal(repairSetup.exitCode, 0, repairSetup.stderr);

      const restartCli = await runCliSubprocess(
        clis.star.binPath,
        ["daemon", "restart", "--json"],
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

      const turn2Prompt = "ACP turn 2 [CONTROLLED_GAP]";
      const send2Res = await runCliSubprocess(
        clis.star.binPath,
        ["send", sessionId, "-p", turn2Prompt, "--detach", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(send2Res.exitCode, 0, send2Res.stderr);
      const send2 = parseSendOutput(send2Res.stdout, "star send turn 2");
      const turn2Id = send2.turnId;

      const sdkWait2 = await sdk.waitForTurns({ ids: [turn2Id], mode: "all" });
      assert.equal(sdkWait2.satisfied, true);
      assert.equal(sdkWait2.turns[0]?.status, "completed");
      assert.equal(sdkWait2.turns[0]?.hasTranscriptGap, true);

      const statusRes = await runCliSubprocess(
        clis.star.binPath,
        ["status", sessionId, "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(statusRes.exitCode, 0, statusRes.stderr);
      const sessionStatus = parseSessionStatusOutput(
        statusRes.stdout,
        "star status after restart",
      );
      assert.ok(sessionStatus.toolCallsCount >= 2);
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
      const txAfterRestart = await sdk.getSessionTranscript({
        sessionId,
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
        turn2AssistantDetail.contentText?.includes(
          `[resumed:1:${turn1Prompt}]`,
        ),
        `Expected resumed native history in Turn 2 response, got: ${String(turn2AssistantDetail.contentText)}`,
      );

      const logsRes = await runCliSubprocess(
        clis.star.binPath,
        ["logs", sessionId, "--tail", "40", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(logsRes.exitCode, 0, logsRes.stderr);
      const milestones = parseMilestoneLogEvents(logsRes.stdout, "star logs");
      const milestoneKinds = new Set(milestones.map((item) => item.kind));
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
      await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);

      const closeRes = await runCliSubprocess(
        clis.star.binPath,
        ["close", sessionId, "--keep-worktree", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(closeRes.exitCode, 0, closeRes.stderr);
      const closedData = parseCloseOutput(closeRes.stdout, "star close");
      assert.equal(closedData.worktreeRetained, true);

      await waitForSessionsArchiveConfirmed({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        sessionIds: [sessionId, sdkToCli.session.sessionId],
        redactSecrets: secrets,
      });

      // 6. Local-only canary isolation: stays exportable locally and never reaches Hub A or Hub B.
      const canaryMarker = `CANARY-${randomBytes(6).toString("hex")}`;
      const localCanary = await sdk.invokeAndWait({
        harness: "mcode",
        model: FAKE_ACP_MODEL,
        workspace: "inherit",
        cwd: inheritWorkDir,
        localOnly: true,
        prompt: `local canary ${canaryMarker}`,
      });
      assert.equal(localCanary.turn.status, "completed");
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
        clis.star.binPath,
        [
          "export",
          "--session",
          localCanary.session.sessionId,
          "--out",
          localCanaryExportDir,
          "--json",
        ],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(localCanaryExport.exitCode, 0, localCanaryExport.stderr);
      const canaryJsonl = await readFile(
        path.join(localCanaryExportDir, "transcript.jsonl"),
        "utf8",
      );
      assert.ok(canaryJsonl.includes(canaryMarker));

      // 7. Hub switch (Hub A -> Hub B -> --no-hub) + paused Hub backlog recovery via --auth-only.
      const switchHubB = await runCliSubprocess(
        clis.star.binPath,
        ["setup", "--hub-url", hubB.baseUrl, "--token-stdin", "--json"],
        {
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          stdin: `${hubB.ingestToken}\n`,
          redactSecrets: secrets,
        },
      );
      assert.equal(switchHubB.exitCode, 0, switchHubB.stderr);

      // Existing Hub A session retains its original archive destination after switching default hub.
      const existingStatusAfterSwitch = await sdk.getSessionStatus({
        sessionId,
      });
      assert.equal(existingStatusAfterSwitch.archiveSync?.archiveMode, "hub");
      assert.equal(
        existingStatusAfterSwitch.archiveSync?.archiveHubUrl,
        hubA.baseUrl,
      );

      const sesHubB = await sdk.invokeAndWait({
        harness: "mcode",
        model: FAKE_ACP_MODEL,
        workspace: "inherit",
        cwd: inheritWorkDir,
        prompt: "Hub B primary destination turn",
      });
      await sdk.closeSession({ sessionId: sesHubB.session.sessionId });
      await waitForSessionsArchiveConfirmed({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        sessionIds: [sesHubB.session.sessionId],
        redactSecrets: secrets,
      });

      const noHubRes = await runCliSubprocess(
        clis.star.binPath,
        ["setup", "--no-hub", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(noHubRes.exitCode, 0, noHubRes.stderr);
      assert.equal(
        (await sdk.getSessionStatus({ sessionId: sesHubB.session.sessionId }))
          .archiveSync?.archiveHubUrl,
        hubB.baseUrl,
      );

      // Restart while --no-hub so unreferenced Hub B credentials are pruned cleanly before simulating paused ephemeral backlog recovery.
      const pruneRestart = await runCliSubprocess(
        clis.star.binPath,
        ["daemon", "restart", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(pruneRestart.exitCode, 0, pruneRestart.stderr);
      const prunedPid = parseCliDataEnvelope(
        pruneRestart.stdout,
        "prune restart",
        (raw) => {
          const obj = asObjectRecord(raw, "prune restart");
          return typeof obj.pid === "number" ? obj.pid : undefined;
        },
      );
      assert.ok(prunedPid !== undefined);
      daemonPid = prunedPid;

      const pauseHubB = await hubB.stopGracefully(15);
      assert.equal(pauseHubB.exitCode, 0);

      const stopBeforeEphem = await runCliSubprocess(
        clis.star.binPath,
        ["daemon", "stop", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(stopBeforeEphem.exitCode, 0, stopBeforeEphem.stderr);
      assert.equal(await waitForPidExit(daemonPid, 10_000), true);

      const ephemHubBEnv = {
        ...nodeCtx.starEnv,
        STAR_NODE_NAME: nodeCtx.nodeId,
        STAR_HUB_URL: hubB.baseUrl,
        STAR_HUB_INGEST_TOKEN: hubB.ingestToken,
      };
      const ephemClient = sdkModule.createStarClient({
        cwd: nodeCtx.repoDir,
        env: ephemHubBEnv,
      });
      const ephemRecoverySes = await ephemClient.invokeAndWait({
        harness: "mcode",
        model: FAKE_ACP_MODEL,
        workspace: "inherit",
        cwd: inheritWorkDir,
        prompt: "Hub B ephemeral recovery catch-up turn [INLINE_ATTACHMENT]",
      });
      await ephemClient.closeSession({
        sessionId: ephemRecoverySes.session.sessionId,
      });

      const stopAfterEphem = await runCliSubprocess(
        clis.star.binPath,
        ["daemon", "stop", "--json"],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(stopAfterEphem.exitCode, 0, stopAfterEphem.stderr);

      const missingTokStart = await sdk.startDaemon();
      assert.equal(missingTokStart.running, true);
      daemonPid = missingTokStart.pid;

      const pausedDoc = parseDoctorOutput(
        (
          await runCliSubprocess(clis.star.binPath, ["doctor", "--json"], {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            redactSecrets: secrets,
          })
        ).stdout,
      );
      assert.ok(
        pausedDoc.diagnostics?.outbox.hubs?.some(
          (h) => h.hubUrl === hubB!.baseUrl && h.authState === "missing_token",
        ),
        `Expected missing_token state for Hub B outbox backlog: ${JSON.stringify(pausedDoc.diagnostics?.outbox)}`,
      );

      await hubB.restart();
      const authOnlyRes = await runCliSubprocess(
        clis.star.binPath,
        [
          "setup",
          "--hub-url",
          hubB.baseUrl,
          "--token-stdin",
          "--auth-only",
          "--json",
        ],
        {
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          stdin: `${hubB.ingestToken}\n`,
          redactSecrets: secrets,
        },
      );
      assert.equal(authOnlyRes.exitCode, 0, authOnlyRes.stderr);
      const authOnlyData = parseCliDataEnvelope(
        authOnlyRes.stdout,
        "star setup --auth-only",
        (raw) => {
          const obj = asObjectRecord(raw, "star setup --auth-only");
          return {
            appliedToDaemon: obj.appliedToDaemon,
            archiveMode: obj.archiveMode,
            archiveHubUrl: obj.archiveHubUrl,
          };
        },
      );
      assert.equal(authOnlyData.appliedToDaemon, true);
      assert.equal(authOnlyData.archiveMode, "local_only");
      assert.equal(authOnlyData.archiveHubUrl, undefined);

      await waitForSessionsArchiveConfirmed({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        sessionIds: [ephemRecoverySes.session.sessionId],
        redactSecrets: secrets,
      });

      const hubASessionsCheck = await runStarHub(
        hubA,
        ["sessions", "--node", nodeCtx.nodeId],
        "hubA sessions isolation",
        (raw) => hubSessionsResponseSchema.parse(raw),
      );
      const hubBSessionsCheck = await runStarHub(
        hubB,
        ["sessions", "--node", nodeCtx.nodeId],
        "hubB sessions verification",
        (raw) => hubSessionsResponseSchema.parse(raw),
      );
      const hubASids = new Set(hubASessionsCheck.items.map((s) => s.sessionId));
      const hubBSids = new Set(hubBSessionsCheck.items.map((s) => s.sessionId));
      assert.equal(hubASids.has(sessionId), true);
      assert.equal(hubASids.has(sesHubB.session.sessionId), false);
      assert.equal(hubASids.has(localCanary.session.sessionId), false);
      assert.equal(hubBSids.has(sesHubB.session.sessionId), true);
      assert.equal(hubBSids.has(ephemRecoverySes.session.sessionId), true);
      assert.equal(hubBSids.has(localCanary.session.sessionId), false);

      // Verify hubB runtime identity after restart, full detail queries, and offline export.
      const hubBRestartCheck = hubB.getRuntimeIdentityChecks().afterRestart;
      assert.ok(hubBRestartCheck !== undefined);
      assert.equal(hubBRestartCheck.observedImageId, hubBCandidate.imageId);
      assert.equal(
        hubBRestartCheck.observedNodeArch,
        hubBCandidate.expectedNodeArch,
      );
      assert.equal(
        hubBRestartCheck.observedServiceVersion,
        candidates.productVersion,
      );
      const hubBRestartedRuntime = await hubB.inspectRuntimeEvidence();
      assert.equal(hubBRestartedRuntime.healthStatus, "healthy");
      assert.equal(hubBRestartedRuntime.sqliteExists, true);

      const hubBPrimaryDetail = await runStarHub(
        hubB,
        ["session", sesHubB.session.sessionId, "--limit", "500"],
        "hubB primary session detail after restart",
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(hubBPrimaryDetail.turns.length, 1);

      const hubBRecoveryDetail = await runStarHub(
        hubB,
        ["session", ephemRecoverySes.session.sessionId, "--limit", "500"],
        "hubB recovery session detail after restart",
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(hubBRecoveryDetail.turns.length, 1);
      assert.ok(
        hubBRecoveryDetail.transcriptEntries.some(
          (entry) => entry.kind === "attachment",
        ),
      );

      const hubBExportDir = path.join(nodeCtx.rootDir, "hub-b-export");
      const hubBMovedExportDir = path.join(
        nodeCtx.rootDir,
        "hub-b-export-relocated",
      );
      const hubBExportRes = await runCliSubprocess(
        clis.starHub.binPath,
        [
          "export",
          "--out",
          hubBExportDir,
          "--node",
          nodeCtx.nodeId,
          "--hub-url",
          hubB.baseUrl,
          "--token",
          hubB.readToken,
          "--json",
        ],
        {
          cwd: clis.starHub.installDir,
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
            record.sessionId === sesHubB.session.sessionId &&
            record.contentText?.includes("Hub B primary destination turn"),
        ),
      );
      assert.ok(
        hubBVerifiedExport.records.some(
          (record) =>
            record.sessionId === ephemRecoverySes.session.sessionId &&
            record.contentText?.includes(
              "Hub B ephemeral recovery catch-up turn",
            ),
        ),
      );
      hubBQueryExportPassed = true;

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
        ["doctor"],
        ["export", "--session", sessionId, "--out", untouchedManagedOut],
      ]) {
        const mRes = await runCliSubprocess(clis.star.binPath, args, {
          cwd: nodeCtx.repoDir,
          env: managedStarEnv,
          redactSecrets: secrets,
        });
        assert.equal(mRes.exitCode, 1);
        assert.equal(mRes.stdout, "");
        assert.match(mRes.stderr, /MANAGED_RECURSION_FORBIDDEN/u);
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
          "export",
          "--out",
          untouchedManagedOut,
          "--hub-url",
          hubA.baseUrl,
          "--token",
          hubA.readToken,
        ],
      ]) {
        const mhRes = await runCliSubprocess(clis.starHub.binPath, args, {
          cwd: clis.starHub.installDir,
          env: managedHubEnv,
          redactSecrets: secrets,
        });
        assert.equal(mhRes.exitCode, 1);
        assert.equal(mhRes.stdout, "");
        assert.match(mhRes.stderr, /MANAGED_RECURSION_FORBIDDEN/u);
      }
      assert.equal(existsSync(untouchedManagedState), false);
      assert.equal(existsSync(untouchedManagedOut), false);

      // 9. Local vs Hub export parity, safe `star daemon stop`, Hub restart, full read queries, and offline moved check.
      const localSessionExportDir = path.join(
        nodeCtx.rootDir,
        "local-session-export",
      );
      const localExportRes = await runCliSubprocess(
        clis.star.binPath,
        [
          "export",
          "--session",
          sessionId,
          "--out",
          localSessionExportDir,
          "--json",
        ],
        { cwd: nodeCtx.repoDir, env: nodeCtx.starEnv, redactSecrets: secrets },
      );
      assert.equal(localExportRes.exitCode, 0, localExportRes.stderr);
      const localExportMeta = parseCliDataEnvelope(
        localExportRes.stdout,
        "local star export",
        (raw) => {
          const obj = asObjectRecord(raw, "local star export");
          assert.ok(Array.isArray(obj.attachmentPaths));
          return {
            recordsCount: obj.recordsCount,
            gapsCount: obj.gapsCount,
            inlineAttachmentsDownloaded: obj.inlineAttachmentsDownloaded,
            attachmentPaths: obj.attachmentPaths.filter(
              (p): p is string => typeof p === "string",
            ),
          };
        },
      );
      assert.equal(localExportMeta.inlineAttachmentsDownloaded, 1);

      const preCleanupCheck = await stopStarDaemonCleanly({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        ...(daemonPid !== undefined ? { knownPid: daemonPid } : {}),
        expectedRetainedWorktrees: [
          {
            worktreePath,
            expectedFiles: [
              {
                relativePath: "fake-worktree.log",
                requiredSubstrings: [turn1Prompt, turn2Prompt],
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
      const hubARestartCheck = hubA.getRuntimeIdentityChecks().afterRestart;
      assert.ok(hubARestartCheck !== undefined);
      assert.equal(hubARestartCheck.observedImageId, hubACandidate.imageId);
      assert.equal(
        hubARestartCheck.observedNodeArch,
        hubACandidate.expectedNodeArch,
      );
      assert.equal(
        hubARestartCheck.observedServiceVersion,
        candidates.productVersion,
      );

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
      assert.ok(nodeDetailResp.sessionsCount >= 2);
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

      const sessionsResp = await runStarHub(
        hubA,
        ["sessions", "--node", nodeCtx.nodeId],
        "sessions",
        (raw) => hubSessionsResponseSchema.parse(raw),
      );
      assert.ok(
        sessionsResp.items.some((item) => item.sessionId === sessionId),
      );

      const sessionDetail = await runStarHub(
        hubA,
        ["session", sessionId, "--limit", "500"],
        "session detail",
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(sessionDetail.turns.length, 2);
      assert.ok(sessionDetail.toolCalls.length >= 2);
      assert.ok(sessionDetail.transcriptGapsCount >= 1);
      assert.ok(sessionDetail.usageLedger.length >= 2);

      const turn1Detail = await runStarHub(
        hubA,
        ["turn", turn1Id],
        "turn 1 detail",
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      assert.equal(turn1Detail.turn.turnId, turn1Id);
      const turn2Detail = await runStarHub(
        hubA,
        ["turn", turn2Id],
        "turn 2 detail",
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      assert.equal(turn2Detail.turn.turnId, turn2Id);
      assert.equal(turn2Detail.turn.hasTranscriptGap, true);

      const assistantIndex = sessionDetail.transcriptEntries.find(
        (entry) => entry.kind === "assistant_message",
      );
      const gapIndex = sessionDetail.transcriptEntries.find(
        (entry) => entry.kind === "gap",
      );
      const attachmentIndex = sessionDetail.transcriptEntries.find(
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
        clis.starHub.binPath,
        [
          "attachment",
          attachmentIndex.attachment.attachmentId,
          "--out",
          downloadedAttPath,
          "--hub-url",
          hubA.baseUrl,
          "--token",
          hubA.readToken,
          "--json",
        ],
        {
          cwd: clis.starHub.installDir,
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
      assert.ok(diagnosticsResp.storage.sessionsCount >= 2);
      assert.ok(diagnosticsResp.storage.turnsCount >= 3);
      assert.ok(diagnosticsResp.storage.transcriptGapsCount >= 1);
      assert.ok(
        diagnosticsResp.nodes.some((item) => item.nodeId === nodeCtx!.nodeId),
      );

      const exportDir = path.join(nodeCtx.rootDir, "export-initial");
      const movedExportDir = path.join(nodeCtx.rootDir, "export-relocated");
      const exportRes = await runCliSubprocess(
        clis.starHub.binPath,
        [
          "export",
          "--out",
          exportDir,
          "--node",
          nodeCtx.nodeId,
          "--session",
          sessionId,
          "--hub-url",
          hubA.baseUrl,
          "--token",
          hubA.readToken,
          "--json",
        ],
        {
          cwd: clis.starHub.installDir,
          env: nodeCtx.starHubEnv,
          redactSecrets: secrets,
        },
      );
      assert.equal(exportRes.exitCode, 0, exportRes.stderr || exportRes.stdout);
      const exportSummary = parseExportSummaryOutput(
        exportRes.stdout,
        "star-hub export",
      );
      assert.equal(exportSummary.recordsCount, localExportMeta.recordsCount);
      assert.equal(exportSummary.gapsCount, localExportMeta.gapsCount);
      assert.equal(exportSummary.inlineAttachmentsDownloaded, 1);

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
            record.kind === "assistant_message" &&
            record.contentText?.includes("Fake ACP response"),
        ),
      );
      hubAQueryExportPassed = true;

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
        const envHubVars = {
          ...nodeCtx.starHubEnv,
          STAR_HUB_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.readToken,
        };
        const envSessionsCli = await runCliSubprocess(
          clis.starHub.binPath,
          ["sessions", "--node", nodeCtx.nodeId, "--json"],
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
          clis.starHub.binPath,
          ["session", sessionId, "--json"],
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
        const envAssistantIdx = envSessionDetail.transcriptEntries.find(
          (e) => e.kind === "assistant_message",
        );
        assert.ok(envAssistantIdx !== undefined);

        const envEntryCli = await runCliSubprocess(
          clis.starHub.binPath,
          ["entry", envAssistantIdx.entryId, "--json"],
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
          clis.starHub.binPath,
          ["export", "--session", sessionId, "--out", envExportDir, "--json"],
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
        const incompatCliRes = await runCliSubprocess(
          clis.star.binPath,
          ["models", "--json"],
          {
            cwd: nodeCtx.repoDir,
            env: {
              ...nodeCtx.starEnv,
              STAR_STATE_DIR: incompatStateDir,
              STAR_SOCKET_PATH: incompatSockPath,
            },
            redactSecrets: secrets,
          },
        );
        assert.equal(incompatCliRes.exitCode, 1);
        assert.match(incompatCliRes.stderr, /PROTOCOL_INCOMPATIBLE/u);
        assert.equal(existsSync(incompatSockPath), true);
      } finally {
        await new Promise<void>((resolve) => {
          incompatServer.close(() => resolve());
        });
      }

      const hubAStartupEvidence = hubA.getRuntimeIdentityChecks().startup;
      const hubARestartEvidence = hubA.getRuntimeIdentityChecks().afterRestart;
      const hubBStartupEvidence = hubB.getRuntimeIdentityChecks().startup;
      const hubBRestartEvidence = hubB.getRuntimeIdentityChecks().afterRestart;
      assert.ok(hubARestartEvidence !== undefined);
      assert.ok(hubBRestartEvidence !== undefined);
      verifyDualHubInstanceIdentities({
        platformMode: candidates.platformMode,
        expectedProductVersion: candidates.productVersion,
        hubA: { candidate: hubACandidate, identity: hubARestartEvidence },
        hubB: { candidate: hubBCandidate, identity: hubBRestartEvidence },
      });
      assert.equal(hubAQueryExportPassed, true);
      assert.equal(hubBQueryExportPassed, true);

      const runtimeEvidence: HubRuntimeEvidence = {
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        platformMode: candidates.platformMode,
        productVersion: candidates.productVersion,
        composeSha256: candidates.compose.sha256,
        ...(candidates.multiArchIndexDigest !== undefined
          ? { multiArchIndexDigest: candidates.multiArchIndexDigest }
          : {}),
        ...(candidates.multiArchIndexByteLength !== undefined
          ? { multiArchIndexByteLength: candidates.multiArchIndexByteLength }
          : {}),
        hubRuntimeInstances: [
          {
            instance: "hubA",
            platform: hubACandidate.platform,
            expectedNodeArch: hubACandidate.expectedNodeArch,
            observedPlatform: hubARestartEvidence.observedPlatform,
            observedNodeArch: hubARestartEvidence.observedNodeArch,
            observedServiceName: hubARestartEvidence.observedServiceName,
            observedServiceVersion: hubARestartEvidence.observedServiceVersion,
            expectedImageId: hubACandidate.imageId,
            observedImageId: hubARestartEvidence.observedImageId,
            platformManifestDigest: hubACandidate.platformManifestDigest,
            localTag: hubACandidate.localTag,
            verifiedAtStartup:
              hubAStartupEvidence.observedImageId === hubACandidate.imageId,
            verifiedAfterRestart:
              hubARestartEvidence.observedImageId === hubACandidate.imageId,
            ingestRestartQueryExportPassed: hubAQueryExportPassed,
          },
          {
            instance: "hubB",
            platform: hubBCandidate.platform,
            expectedNodeArch: hubBCandidate.expectedNodeArch,
            observedPlatform: hubBRestartEvidence.observedPlatform,
            observedNodeArch: hubBRestartEvidence.observedNodeArch,
            observedServiceName: hubBRestartEvidence.observedServiceName,
            observedServiceVersion: hubBRestartEvidence.observedServiceVersion,
            expectedImageId: hubBCandidate.imageId,
            observedImageId: hubBRestartEvidence.observedImageId,
            platformManifestDigest: hubBCandidate.platformManifestDigest,
            localTag: hubBCandidate.localTag,
            verifiedAtStartup:
              hubBStartupEvidence.observedImageId === hubBCandidate.imageId,
            verifiedAfterRestart:
              hubBRestartEvidence.observedImageId === hubBCandidate.imageId,
            ingestRestartQueryExportPassed: hubBQueryExportPassed,
          },
        ],
      };

      const batchEvidencePath = path.join(
        candidates.batchDir,
        HUB_RUNTIME_EVIDENCE_FILENAME,
      );
      const testResultsEvidencePath = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "..",
        "test-results",
        HUB_RUNTIME_EVIDENCE_FILENAME,
      );
      await writeJsonAtomic(batchEvidencePath, runtimeEvidence);
      await writeJsonAtomic(testResultsEvidencePath, runtimeEvidence);

      process.stdout.write(
        [
          `=== HUB CANDIDATE RUNTIME VERIFICATION (${runtimeEvidence.platformMode}) ===`,
          `  productVersion=${runtimeEvidence.productVersion}`,
          ...(runtimeEvidence.multiArchIndexDigest !== undefined
            ? [`  multiArchIndexDigest=${runtimeEvidence.multiArchIndexDigest}`]
            : []),
          `  hubA: platform=${hubACandidate.platform} expectedNodeArch=${hubACandidate.expectedNodeArch} observed=${hubARestartEvidence.observedPlatform}/${hubARestartEvidence.observedNodeArch} version=${hubARestartEvidence.observedServiceVersion} imageId=${hubARestartEvidence.observedImageId} manifest=${hubACandidate.platformManifestDigest}`,
          `  hubB: platform=${hubBCandidate.platform} expectedNodeArch=${hubBCandidate.expectedNodeArch} observed=${hubBRestartEvidence.observedPlatform}/${hubBRestartEvidence.observedNodeArch} version=${hubBRestartEvidence.observedServiceVersion} imageId=${hubBRestartEvidence.observedImageId} manifest=${hubBCandidate.platformManifestDigest}`,
          `  evidencePaths=${batchEvidencePath}, ${testResultsEvidencePath}`,
        ].join("\n") + "\n",
      );
    } catch (error) {
      if (!failureCaptured) {
        failureCaptured = true;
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
      }
      throw error;
    } finally {
      if (daemonPid !== undefined && isPidAlive(daemonPid)) {
        try {
          process.kill(daemonPid, "SIGKILL");
        } catch {
          // Ignore already-exited daemon process.
        }
      }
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
  });
});
