import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import test, { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  transcriptRecordSchema,
  type HubIngestBatchRequest,
} from "@star/protocol";
import {
  HUB_RUNTIME_EVIDENCE_FILENAME,
  readVerifiedHubCandidates,
  resolveVerifyPlatformMode,
  selectHubCandidateForPlatform,
  type HubPlatformCandidate,
  type VerifiedHubCandidates,
} from "@star/tooling-config/hub-candidates";

import { FAKE_ACP_MODEL } from "./support/fake-acp-harness.ts";
import {
  assertStandaloneComposeDefaults,
  dockerImageExists,
  inspectComposeConfig,
  inspectDockerImageId,
  isExpectedDockerImageId,
  makeStandaloneComposeEnv,
  prepareIsolatedComposeWorkspace,
  startIsolatedHubCompose,
  type RunningHub,
} from "./support/hub-compose.ts";
import { runJointArtifactAcceptance } from "./support/joint-acceptance.ts";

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
      const observedImageId = await inspectDockerImageId(candidate.localTag);
      assert.equal(
        isExpectedDockerImageId({ observedImageId, candidate }),
        true,
        `Expected loaded candidate '${candidate.localTag}' ID to match '${candidate.imageId}' or '${candidate.platformManifestDigest}', got '${observedImageId}'`,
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
        const observedImageId = await inspectDockerImageId(candidate.localTag);
        assert.equal(
          isExpectedDockerImageId({ observedImageId, candidate }),
          true,
          `Expected loaded candidate '${candidate.localTag}' ID to match '${candidate.imageId}' or '${candidate.platformManifestDigest}', got '${observedImageId}'`,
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
      const observedNativeImageId = await inspectDockerImageId(
        nativeCandidate.localTag,
      );
      assert.equal(
        isExpectedDockerImageId({
          observedImageId: observedNativeImageId,
          candidate: nativeCandidate,
        }),
        true,
        `Expected native candidate '${nativeCandidate.localTag}' ID to match '${nativeCandidate.imageId}' or '${nativeCandidate.platformManifestDigest}', got '${observedNativeImageId}'`,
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
    const e2ePackageRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const result = await runJointArtifactAcceptance({
      kind: "candidate-batch",
      writeBatchEvidence: true,
      testResultsEvidencePath: path.join(
        e2ePackageRoot,
        "test-results",
        HUB_RUNTIME_EVIDENCE_FILENAME,
      ),
      onDiagnostic: (message) => {
        t.diagnostic(message);
      },
    });
    assert.equal(result.sourceKind, "candidate-batch");
    assert.equal(result.productVersion, candidates.productVersion);
    assert.equal(result.hubA.queryExportPassed, true);
    assert.equal(result.hubB.queryExportPassed, true);
  });
});
