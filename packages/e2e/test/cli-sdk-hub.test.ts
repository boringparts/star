import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import {
  computeArchiveFactContentSha256,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  type ArchiveFact,
  type HubIngestBatchRequest,
} from "@star/protocol";

import { FAKE_ACP_MODEL } from "./support/fake-acp-harness.ts";
import {
  buildHubImages,
  makeStandaloneComposeEnv,
  prepareIsolatedComposeWorkspace,
  startIsolatedHubCompose,
  type HubImages,
  type RunningHub,
} from "./support/hub-compose.ts";
import { runJointArtifactAcceptance } from "./support/joint-acceptance.ts";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

void describe("Standalone Hub Compose deployment", () => {
  let images: HubImages;
  before(async () => {
    images = await buildHubImages();
  });
  after(async () => {
    await images?.cleanup();
  });

  void it("defaults to the public image, its health check, loopback access and persistent storage", async () => {
    const workspace = await prepareIsolatedComposeWorkspace(
      images.first.composePath,
    );
    try {
      assert.deepStrictEqual(await readdir(workspace.composeDir), [
        "compose.yaml",
      ]);
      const config = (env: NodeJS.ProcessEnv) =>
        JSON.parse(
          execFileSync(
            "docker",
            [
              "compose",
              "-f",
              workspace.composePath,
              "config",
              "--format",
              "json",
            ],
            {
              cwd: workspace.composeDir,
              env,
              encoding: "utf8",
              timeout: 30000,
            },
          ),
        ) as {
          services: {
            hub: {
              image: string;
              build?: unknown;
              ports: { host_ip: string; target: number; published: string }[];
              volumes: { type: string; source: string; target: string }[];
              environment: Record<string, string>;
            };
          };
          volumes: Record<string, unknown>;
        };
      const {
        services: { hub },
        volumes,
      } = config(makeStandaloneComposeEnv());
      assert.equal(hub.image, "ghcr.io/boringparts/star-hub:latest");
      assert.equal(hub.build, undefined);
      assert.ok(
        hub.ports.some(
          (p) =>
            p.host_ip === "127.0.0.1" &&
            p.target === 4310 &&
            p.published === "4310",
        ),
      );
      assert.ok(
        hub.volumes.some(
          (v) =>
            v.type === "volume" &&
            v.source === "hub_data" &&
            v.target === "/data",
        ),
      );
      assert.ok(Object.hasOwn(volumes, "hub_data"));
      assert.equal(Object.hasOwn(hub, "healthcheck"), false);
      for (const key of [
        "STAR_HUB_READ_TOKEN",
        "STAR_HUB_INGEST_TOKEN",
        "STAR_HUB_DB_PATH",
      ]) {
        assert.ok(Object.hasOwn(hub.environment, key));
      }
      const pinned = `ghcr.io/boringparts/star-hub:${images.first.version}`;
      assert.equal(
        config(makeStandaloneComposeEnv({ STAR_HUB_IMAGE: pinned })).services
          .hub.image,
        pinned,
      );
    } finally {
      await workspace.cleanup();
    }
  });
  void it("deploys standalone compose.yaml in source-free directory with custom tokens, healthcheck, restart persistence, and shared image cleanup", async () => {
    const customIngestToken = `deployer-ingest-${randomBytes(12).toString("hex")}`;
    const customReadToken = `deployer-read-${randomBytes(12).toString("hex")}`;
    let primaryHub: RunningHub | undefined;
    let secondaryHub: RunningHub | undefined;

    try {
      primaryHub = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "primaryHub",
        image: images.first,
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

      const runtime = await primaryHub.inspectRuntimeEvidence();
      assert.equal(runtime.healthStatus, "healthy");
      const healthRes = await fetch(`${primaryHub.baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepStrictEqual(await healthRes.json(), { status: "ok" });

      // Deployer-chosen tokens enforce strict read vs ingest separation.
      const unauthNodes = await fetch(`${primaryHub.baseUrl}/api/v2/nodes`);
      assert.equal(unauthNodes.status, 401);
      const unauthIngest = await fetch(
        `${primaryHub.baseUrl}/api/v2/ingest/batch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
      );
      assert.equal(unauthIngest.status, 401);

      const ingestOnRead = await fetch(`${primaryHub.baseUrl}/api/v2/nodes`, {
        headers: { authorization: `Bearer ${customIngestToken}` },
      });
      assert.equal(ingestOnRead.status, 403);

      const readOnIngest = await fetch(
        `${primaryHub.baseUrl}/api/v2/ingest/batch`,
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
        `${primaryHub.baseUrl}/api/v2/nodes`,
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

      const sesPayload = {
        sessionId,
        nodeId,
        lifecycle: "closed" as const,
        summaryStatus: "closed" as const,
        executionTarget: {
          harness: "mcode" as const,
          model: FAKE_ACP_MODEL,
        },
        effortSelection: "harness_default" as const,
        workspace: {
          mode: "inherit" as const,
          requestedCwd: "/tmp/deployer-cwd",
          effectiveCwd: "/tmp/deployer-cwd",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub" as const,
        archiveHubUrl: primaryHub.baseUrl,
        allowNestedDispatch: false,
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnId: turnId,
        latestTurnStatus: "completed" as const,
        createdAt: observedAt,
        updatedAt: observedAt,
        closedAt: observedAt,
      };
      const turnPayload = {
        turnId,
        sessionId,
        turnSeq: 1,
        status: "completed" as const,
        replyDeliveryStatus: "delivered" as const,
        requestedTarget: {
          harness: "mcode" as const,
          model: FAKE_ACP_MODEL,
        },
        effortSelection: "harness_default" as const,
        promptText: "Verify standalone Compose persistence",
        resultText: replyText,
        hasTranscriptGap: false,
        startedAt: observedAt,
        endedAt: observedAt,
      };
      const entryPayload = {
        entryId,
        sessionId,
        sequence: 1,
        turnId,
        observedAt,
        source: "harness" as const,
        harness: "mcode" as const,
        kind: "assistant_message" as const,
        role: "final" as const,
        contentBlobHash: replyHash,
        byteLength: replyBytes.byteLength,
        completeness: "complete" as const,
      };
      const makeFact = (
        fact:
          | Omit<
              Extract<ArchiveFact, { factType: "session_state" }>,
              "contentSha256"
            >
          | Omit<
              Extract<ArchiveFact, { factType: "turn_observation" }>,
              "contentSha256"
            >
          | Omit<
              Extract<ArchiveFact, { factType: "transcript_entry" }>,
              "contentSha256"
            >,
      ): ArchiveFact => ({
        ...fact,
        contentSha256: computeArchiveFactContentSha256(fact),
      });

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
        facts: [
          makeFact({
            factId: `fct_${sha256Hex(`ses:${sessionId}`).slice(0, 24)}`,
            factType: "session_state",
            nodeId,
            observedAt,
            subject: { sessionId },
            payload: sesPayload,
          }),
          makeFact({
            factId: `fct_${sha256Hex(`trn:${turnId}`).slice(0, 24)}`,
            factType: "turn_observation",
            nodeId,
            observedAt,
            subject: { sessionId, turnId },
            payload: turnPayload,
          }),
          makeFact({
            factId: `fct_${sha256Hex(`ent:${entryId}`).slice(0, 24)}`,
            factType: "transcript_entry",
            nodeId,
            observedAt,
            subject: { sessionId, turnId, entryId },
            payload: entryPayload,
          }),
        ],
      };

      const ingestRes = await fetch(
        `${primaryHub.baseUrl}/api/v2/ingest/batch`,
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
      assert.equal(ack.ackedBlobs.length, 1);
      assert.equal(ack.acked.length, 3);
      assert.deepStrictEqual(
        ack.acked.map((item) => item.factType).toSorted(),
        ["session_state", "transcript_entry", "turn_observation"],
      );
      assert.equal(ack.unconfirmed.length, 0);
      assert.equal(ack.conflicts.length, 0);

      secondaryHub = await startIsolatedHubCompose({
        mode: "e2e",
        instanceName: "secondaryHub",
        image: images.first,
      });
      assert.equal(secondaryHub.hubImageId, primaryHub.hubImageId);
      assert.deepStrictEqual(await readdir(secondaryHub.composeDir), [
        "compose.yaml",
      ]);
      await secondaryHub.cleanup();
      secondaryHub = undefined;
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

      const sessionAfterRestartRes = await fetch(
        `${primaryHub.baseUrl}/api/v2/sessions/${encodeURIComponent(sessionId)}`,
        {
          headers: { authorization: `Bearer ${customReadToken}` },
        },
      );
      assert.equal(sessionAfterRestartRes.status, 200);
      const sessionAfterRestart = hubSessionDetailResponseSchema.parse(
        await sessionAfterRestartRes.json(),
      );
      assert.equal(sessionAfterRestart.session.sessionId, sessionId);
      assert.equal(sessionAfterRestart.turnsCount, 1);
      assert.equal(sessionAfterRestart.latestTurn?.turnId, turnId);
      assert.equal(sessionAfterRestart.transcriptEntriesCount, 1);

      const transcriptAfterRestartRes = await fetch(
        `${primaryHub.baseUrl}/api/v2/sessions/${encodeURIComponent(sessionId)}/transcript`,
        {
          headers: { authorization: `Bearer ${customReadToken}` },
        },
      );
      assert.equal(transcriptAfterRestartRes.status, 200);
      const transcriptAfterRestart = transcriptPageResponseSchema.parse(
        await transcriptAfterRestartRes.json(),
      );
      assert.equal(transcriptAfterRestart.items.length, 1);
      assert.equal(transcriptAfterRestart.items[0]?.entryId, entryId);

      const entryAfterRestartRes = await fetch(
        `${primaryHub.baseUrl}/api/v2/transcript-entries/${encodeURIComponent(entryId)}`,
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

  void it("runs independently installed CLIs and SDK through archival, restart, queries and export", async () => {
    await runJointArtifactAcceptance(images);
  });
});
