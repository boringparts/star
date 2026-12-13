import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  hubDiagnosticsSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  transcriptRecordSchema,
} from "@star/protocol";

import {
  FAKE_S4_ATTACHMENT_BYTES,
  FAKE_S4_ATTACHMENT_NAME,
  FAKE_S4_HARNESS_VERSION,
  FAKE_S4_MODEL,
  FAKE_S4_PROVIDER,
  installFakeS4AcpBinaries,
} from "./support/fake-s4-harness.ts";
import {
  prepareInstalledS4Clis,
  type InstalledS4Clis,
} from "./support/s4-cli-packages.ts";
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
  parseWaitOutput,
  runCliSubprocess,
  stopStarDaemonCleanly,
  waitForSessionsArchiveConfirmed,
  type IsolatedNodeContext,
} from "./support/s4-cli-runner.ts";
import { moveAndVerifyOfflineExport } from "./support/s4-export-verify.ts";
import {
  startIsolatedHubCompose,
  type StartedS4HubCompose,
} from "./support/s4-hub-compose.ts";

void test("S4 unauthenticated release gate: Docker Hub + dual standalone packed CLIs + export after SIGTERM restart", async () => {
  let clis: InstalledS4Clis | undefined;
  let hub: StartedS4HubCompose | undefined;
  let fakeBinDir: string | undefined;
  let nodeCtx: IsolatedNodeContext | undefined;
  let daemonPid: number | undefined;
  let failureCaptured = false;

  try {
    clis = await prepareInstalledS4Clis("star-s4-e2e-clis-");
    hub = await startIsolatedHubCompose({ mode: "e2e" });
    assert.ok(
      hub.hubImageId.startsWith("sha256:"),
      `Expected Hub Docker image SHA-256 digest, got '${hub.hubImageId}'`,
    );
    fakeBinDir = await mkdtemp(path.join(tmpdir(), "star-s4-bins-"));
    await installFakeS4AcpBinaries(fakeBinDir);
    nodeCtx = await createIsolatedNodeContext({
      mode: "fake",
      hub,
      fakeBinDir,
    });
    const secrets = [hub.ingestToken, hub.readToken];

    // 1. Verify container identity, UID/GID 1001, PID 1, /data/hub.sqlite, /healthz, and token role separation.
    const runtime = await hub.inspectRuntimeEvidence();
    assert.ok(
      runtime.idOutput.includes("uid=1001(app) gid=1001(nodejs)"),
      `Unexpected container UID/GID: ${runtime.idOutput}`,
    );
    assert.equal(runtime.inspectUser, "1001:1001");
    assert.equal(runtime.pid1CommandLine, "node dist/server.js");
    assert.equal(runtime.sqliteExists, true, runtime.dataDirListing);
    assert.equal(runtime.healthStatus, "healthy");

    const healthzRes = await fetch(`${hub.baseUrl}/healthz`);
    assert.equal(healthzRes.status, 200);
    assert.deepStrictEqual(await healthzRes.json(), { status: "ok" });

    const unauthReadRes = await fetch(`${hub.baseUrl}/api/v1/nodes`);
    assert.equal(unauthReadRes.status, 401);
    const unauthIngestRes = await fetch(`${hub.baseUrl}/api/v1/ingest/batch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthIngestRes.status, 401);

    const ingestOnReadRes = await fetch(`${hub.baseUrl}/api/v1/nodes`, {
      headers: { authorization: `Bearer ${hub.ingestToken}` },
    });
    assert.equal(
      ingestOnReadRes.status,
      403,
      "Ingest token must be forbidden on read endpoints (403)",
    );

    const readOnIngestRes = await fetch(`${hub.baseUrl}/api/v1/ingest/batch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${hub.readToken}`,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(
      readOnIngestRes.status,
      403,
      "Read token must be forbidden on ingest endpoints (403)",
    );

    const wrongTokenCli = await runCliSubprocess(
      clis.starHub.binPath,
      ["nodes", "--hub-url", hub.baseUrl, "--token", hub.ingestToken, "--json"],
      {
        cwd: clis.starHub.installDir,
        env: nodeCtx.starHubEnv,
        redactSecrets: secrets,
      },
    );
    assert.notEqual(
      wrongTokenCli.exitCode,
      0,
      "star-hub must reject ingest token with non-zero exit status",
    );

    // 2. Initialize standalone star daemon against ACP harness on PATH and confirm Hub catalog sync.
    const doctorRes = await runCliSubprocess(
      clis.star.binPath,
      ["doctor", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(doctorRes.exitCode, 0, doctorRes.stderr);
    const doctorData = parseDoctorOutput(doctorRes.stdout);
    assert.equal(doctorData.ok, true);
    daemonPid = doctorData.diagnostics.pid;
    assert.equal(doctorData.diagnostics.nodeId, nodeCtx.nodeId);
    assert.equal(doctorData.diagnostics.outbox.configuredHubUrl, hub.baseUrl);
    const mcodeHealth = doctorData.diagnostics.harnesses.find(
      (item) => item.harness === "mcode",
    );
    assert.equal(mcodeHealth?.status, "ready");
    assert.equal(mcodeHealth?.version, FAKE_S4_HARNESS_VERSION);

    const modelsRes = await runCliSubprocess(
      clis.star.binPath,
      ["models", "--refresh", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(modelsRes.exitCode, 0, modelsRes.stderr);
    const modelsData = parseModelsOutput(modelsRes.stdout);
    assert.equal(modelsData.archiveMode, "hub");
    assert.equal(modelsData.archiveHubUrl, hub.baseUrl);
    const mcodeModel = modelsData.models.find(
      (model) =>
        model.harness === "mcode" &&
        model.model === FAKE_S4_MODEL &&
        model.provider === FAKE_S4_PROVIDER,
    );
    assert.ok(mcodeModel !== undefined, `Expected ${FAKE_S4_MODEL} in catalog`);

    // 3. Create a worktree session and drive two turns with tool calls, inline attachment bytes, and a gap sample.
    const createRes = await runCliSubprocess(
      clis.star.binPath,
      [
        "create",
        "--harness",
        "mcode",
        "--model",
        FAKE_S4_MODEL,
        "--effort",
        "medium",
        "--workspace",
        "worktree",
        "--cwd",
        nodeCtx.repoDir,
        "--json",
      ],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(createRes.exitCode, 0, createRes.stderr);
    const created = parseCreateOutput(createRes.stdout);
    assert.equal(created.summaryStatus, "created");
    assert.equal(created.archiveMode, "hub");
    const sessionId = created.sessionId;
    const worktreePath = created.workspace.worktreePath;
    assert.ok(worktreePath !== undefined, "Expected worktreePath from create");

    const turn1Prompt = "S4 ACP turn 1 [INLINE_ATTACHMENT]";
    const send1Res = await runCliSubprocess(
      clis.star.binPath,
      ["send", sessionId, "-p", turn1Prompt, "--detach", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(send1Res.exitCode, 0, send1Res.stderr);
    const send1 = parseSendOutput(send1Res.stdout, "star send turn 1");
    assert.equal(send1.sessionId, sessionId);
    const turn1Id = send1.turnId;

    const wait1Res = await runCliSubprocess(
      clis.star.binPath,
      ["wait", "--all", turn1Id, "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(wait1Res.exitCode, 0, wait1Res.stderr);
    const wait1 = parseWaitOutput(wait1Res.stdout, "star wait turn 1");
    assert.equal(wait1.satisfied, true);
    assert.equal(wait1.turns[0]?.status, "completed");

    const turn2Prompt = "S4 ACP turn 2 [CONTROLLED_GAP]";
    const send2Res = await runCliSubprocess(
      clis.star.binPath,
      ["send", sessionId, "-p", turn2Prompt, "--detach", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(send2Res.exitCode, 0, send2Res.stderr);
    const send2 = parseSendOutput(send2Res.stdout, "star send turn 2");
    assert.equal(send2.sessionId, sessionId);
    const turn2Id = send2.turnId;
    assert.notEqual(turn2Id, turn1Id);

    const wait2Res = await runCliSubprocess(
      clis.star.binPath,
      ["wait", "--all", turn2Id, "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(wait2Res.exitCode, 0, wait2Res.stderr);
    const wait2 = parseWaitOutput(wait2Res.stdout, "star wait turn 2");
    assert.equal(wait2.satisfied, true);
    assert.equal(wait2.turns[0]?.status, "completed");
    assert.equal(wait2.turns[0]?.hasTranscriptGap, true);

    const statusRes = await runCliSubprocess(
      clis.star.binPath,
      ["status", sessionId, "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(statusRes.exitCode, 0, statusRes.stderr);
    const sessionStatus = parseSessionStatusOutput(
      statusRes.stdout,
      "star status",
    );
    assert.ok(sessionStatus.toolCallsCount >= 2);
    assert.ok(sessionStatus.transcriptGapsCount >= 1);
    const observedNativeId =
      sessionStatus.session.observedTarget?.nativeSessionId;
    assert.ok(
      observedNativeId !== undefined &&
        observedNativeId.startsWith("native-s4-"),
      `Expected nativeSessionId starting with native-s4-, got ${String(observedNativeId)}`,
    );
    assert.equal(
      sessionStatus.latestTurn?.observedTarget?.nativeSessionId,
      observedNativeId,
    );

    const logsRes = await runCliSubprocess(
      clis.star.binPath,
      ["logs", sessionId, "--tail", "30", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(logsRes.exitCode, 0, logsRes.stderr);
    const milestones = parseMilestoneLogEvents(logsRes.stdout, "star logs");
    const milestoneKinds = new Set(milestones.map((item) => item.kind));
    assert.ok(milestoneKinds.has("turn.accepted"));
    assert.ok(milestoneKinds.has("tool.started"));
    assert.ok(milestoneKinds.has("tool.ended"));
    assert.ok(milestoneKinds.has("transcript.gap_detected"));

    const worktreeLog = await readFile(
      path.join(worktreePath, "s4-fake-worktree.log"),
      "utf8",
    );
    assert.ok(worktreeLog.includes(turn1Prompt));
    assert.ok(worktreeLog.includes(turn2Prompt));
    await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);

    const closeRes = await runCliSubprocess(
      clis.star.binPath,
      ["close", sessionId, "--keep-worktree", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        redactSecrets: secrets,
      },
    );
    assert.equal(closeRes.exitCode, 0, closeRes.stderr);
    const closedData = parseCloseOutput(closeRes.stdout, "star close");
    assert.equal(closedData.worktreeRetained, true);

    // 4. Wait until Hub durably confirms all session facts & attachment bytes, then stop daemon & restart Hub container.
    await waitForSessionsArchiveConfirmed({
      starBinPath: clis.star.binPath,
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      sessionIds: [sessionId],
      redactSecrets: secrets,
    });

    const preCleanupCheck = await stopStarDaemonCleanly({
      starBinPath: clis.star.binPath,
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      knownPid: daemonPid,
      expectedRetainedWorktrees: [
        {
          worktreePath,
          expectedFiles: [
            {
              relativePath: "s4-fake-worktree.log",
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
    assert.equal(isPidAlive(daemonPid), false, "Node daemon must be exited");

    const stopResult = await hub.stopGracefully(15);
    assert.equal(stopResult.status, "exited");
    assert.equal(
      stopResult.exitCode,
      0,
      `Expected clean SIGTERM exit 0 from Hub container, got ${String(stopResult.exitCode)}`,
    );
    assert.equal(stopResult.oomKilled, false);

    await hub.restart();

    // 5. Query all four categories strictly via standalone star-hub CLI after node disconnect & Hub restart.
    const hubAuthArgs = ["--hub-url", hub.baseUrl, "--token", hub.readToken];
    const runStarHub = async <T>(
      args: readonly string[],
      label: string,
      parser: (raw: unknown) => T,
    ): Promise<T> => {
      const result = await runCliSubprocess(
        clis!.starHub.binPath,
        [...args, ...hubAuthArgs, "--json"],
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

    const nodesResp = await runStarHub(
      ["nodes", "--node", nodeCtx.nodeId],
      "nodes",
      (raw) => hubNodesResponseSchema.parse(raw),
    );
    assert.equal(nodesResp.items.length, 1);
    assert.equal(nodesResp.items[0]?.nodeId, nodeCtx.nodeId);
    assert.ok(nodesResp.items[0].quotaSnapshots.length >= 1);
    assert.ok(nodesResp.items[0].transcriptGapsCount >= 1);

    const nodeDetailResp = await runStarHub(
      ["node", nodeCtx.nodeId],
      "node detail",
      (raw) => hubNodeDetailResponseSchema.parse(raw),
    );
    assert.equal(nodeDetailResp.nodeId, nodeCtx.nodeId);
    assert.ok(nodeDetailResp.sessionsCount >= 1);

    const modelsResp = await runStarHub(
      ["models", "--node", nodeCtx.nodeId, "--harness", "mcode"],
      "models",
      (raw) => hubModelsResponseSchema.parse(raw),
    );
    assert.ok(
      modelsResp.items.some(
        (item) =>
          item.harness === "mcode" &&
          item.model === FAKE_S4_MODEL &&
          item.provider === FAKE_S4_PROVIDER,
      ),
    );

    const sessionsResp = await runStarHub(
      ["sessions", "--node", nodeCtx.nodeId],
      "sessions",
      (raw) => hubSessionsResponseSchema.parse(raw),
    );
    assert.ok(sessionsResp.items.some((item) => item.sessionId === sessionId));

    const sessionDetail = await runStarHub(
      ["session", sessionId, "--limit", "500"],
      "session detail",
      (raw) => hubSessionDetailResponseSchema.parse(raw),
    );
    assert.equal(sessionDetail.turns.length, 2);
    assert.ok(sessionDetail.toolCalls.length >= 2);
    assert.ok(sessionDetail.transcriptGapsCount >= 1);
    assert.ok(sessionDetail.usageLedger.length >= 2);

    const turn1Detail = await runStarHub(
      ["turn", turn1Id],
      "turn 1 detail",
      (raw) => hubTurnDetailResponseSchema.parse(raw),
    );
    assert.equal(turn1Detail.turn.turnId, turn1Id);
    const turn2Detail = await runStarHub(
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
    assert.ok(assistantIndex !== undefined, "Missing assistant_message entry");
    assert.ok(gapIndex !== undefined, "Missing controlled gap entry");
    assert.ok(attachmentIndex !== undefined, "Missing inline attachment entry");
    assert.ok(attachmentIndex.attachment !== undefined);

    const assistantEntry = await runStarHub(
      ["entry", assistantIndex.entryId],
      "assistant entry",
      (raw) => transcriptRecordSchema.parse(raw),
    );
    assert.ok(assistantEntry.contentText?.includes("S4 ACP response"));

    const gapEntry = await runStarHub(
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
        ...hubAuthArgs,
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
      .update(FAKE_S4_ATTACHMENT_BYTES)
      .digest("hex");
    assert.equal(dlMeta.sha256, expectedSha);
    assert.equal(Buffer.compare(dlBytes, FAKE_S4_ATTACHMENT_BYTES), 0);

    const diagnosticsResp = await runStarHub(
      ["diagnostics"],
      "diagnostics",
      (raw) => hubDiagnosticsSchema.parse(raw),
    );
    assert.ok(diagnosticsResp.storage.sessionsCount >= 1);
    assert.ok(diagnosticsResp.storage.turnsCount >= 2);
    assert.ok(diagnosticsResp.storage.transcriptGapsCount >= 1);
    assert.ok(
      diagnosticsResp.nodes.some((item) => item.nodeId === nodeCtx!.nodeId),
    );

    // 6. Export bundle via standalone star-hub, move to a new path, and verify offline integrity.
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
        ...hubAuthArgs,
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
    assert.ok(exportSummary.recordsCount > 0);
    assert.ok(exportSummary.gapsCount >= 1);
    assert.equal(exportSummary.inlineAttachmentsDownloaded, 1);

    const verifiedExport = await moveAndVerifyOfflineExport({
      exportDir,
      movedExportDir,
      expectedSessionIds: [sessionId],
      expectedAttachmentContents: new Map([
        [FAKE_S4_ATTACHMENT_NAME, FAKE_S4_ATTACHMENT_BYTES],
      ]),
    });
    assert.ok(verifiedExport.gapRecordsCount >= 1);
    assert.equal(verifiedExport.verifiedAttachments.length, 1);
    assert.ok(
      verifiedExport.records.some(
        (record) =>
          record.kind === "assistant_message" &&
          record.contentText?.includes("S4 ACP response"),
      ),
    );
  } catch (error) {
    if (hub !== undefined && !failureCaptured) {
      failureCaptured = true;
      const diagnostics = await hub
        .captureDiagnostics(
          error instanceof Error ? error.message : String(error),
        )
        .catch(() => "");
      if (diagnostics.length > 0) {
        process.stderr.write(`${diagnostics}\n`);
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
    await hub?.cleanup().catch(() => undefined);
    await clis?.cleanup().catch(() => undefined);
  }
});
