import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  hubExecutionEventsPageResponseSchema,
  hubTurnDetailResponseSchema,
  turnsPageResponseSchema,
  type AgentSession,
  type Turn,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
  TEST_READ_TOKEN,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

async function runHubCli(options: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: process.cwd(),
    env: options.env,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        stdout += chunk;
      } else {
        stderr += chunk;
      }
    },
    identity,
  };
  const exitCode = await runCli(runtime);
  return { exitCode, stdout, stderr };
}

function parseStructuredData(stdout: string): unknown {
  const envelope = JSON.parse(stdout) as {
    readonly kind: string;
    readonly data: unknown;
  };
  assert.equal(envelope.kind, "data");
  return envelope.data;
}

void describe("star-hub execution-events turn observations, turn, and turns integration", () => {
  void it("paginates out-of-order observations after receipt retry, exposes daemonVersion and gaps, and distinguishes archived Hub records from unconfirmed node-local state", async () => {
    const hub = await startBuiltHubServer();
    try {
      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
      };
      const ingestClient = hc<HubApi>(hub.baseUrl);
      const ingestHeaders = {
        authorization: `Bearer ${hub.ingestToken}`,
      };
      const t0 = "2026-12-20T03:00:00.000Z";
      const t1 = "2026-12-20T03:00:05.000Z";
      const t2 = "2026-12-20T03:00:10.000Z";
      const target = { harness: "mcode", model: "acme/review-v1" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/repo",
        effectiveCwd: "/tmp/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      const session: AgentSession = {
        sessionId: "ses_th_cli_1",
        nodeId: "node-th-1",
        lifecycle: "open",
        summaryStatus: "idle",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace,
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        nativeContextRecoverable: true,
        turnCount: 2,
        latestTurnId: "trn_th_fail",
        latestTurnStatus: "failed",
        createdAt: t0,
        updatedAt: t2,
      };

      // Turn 1: completed arrives FIRST, early running arrives LATER (out-of-order).
      const turn1Completed: Turn = {
        turnId: "trn_th_ok",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: target,
        effortSelection: "harness_default",
        observedTarget: {
          provider: "acme",
          model: "acme/review-v1",
          harnessVersion: "3.1.0",
        },
        resultText: "Ship it.",
        hasTranscriptGap: true,
        observationGaps: [
          {
            scope: "transcript",
            code: "delta_dropped",
            message: "Truncated delta stream.",
          },
        ],
        startedAt: t0,
        endedAt: t1,
      };
      const turn1RunningLate: Turn = {
        turnId: "trn_th_ok",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "running",
        daemonVersion: "0.2.0",
        replyDeliveryStatus: "pending",
        requestedTarget: target,
        effortSelection: "harness_default",
        promptText: "Review patch 16.",
        hasTranscriptGap: false,
        startedAt: t0,
      };

      // Turn 2: post-acceptance harness failure.
      const turn2Failed: Turn = {
        turnId: "trn_th_fail",
        sessionId: session.sessionId,
        turnSeq: 2,
        status: "failed",
        daemonVersion: "0.2.0",
        replyDeliveryStatus: "no_reply_body",
        replyDeliveryDetail: "Harness exited before producing a final reply.",
        requestedTarget: target,
        effortSelection: "harness_default",
        promptText: "Trigger harness error.",
        error: {
          code: "harness_error",
          message: "Model backend crashed.",
        },
        hasTranscriptGap: false,
        startedAt: t1,
        endedAt: t2,
      };

      const batch1 = buildTestBatch({
        nodeId: "node-th-1",
        sentAt: t1,
        sessions: [{ session }],
        turns: [
          {
            factId: "fct_00000000000000000000a002",
            observedAt: t1,
            turn: turn1Completed,
          },
          {
            factId: "fct_00000000000000000000a003",
            observedAt: t2,
            turn: turn2Failed,
          },
        ],
      });
      assert.equal(
        (
          await ingestClient.api.v2.ingest.batch.$post(
            { json: batch1 },
            { headers: ingestHeaders },
          )
        ).status,
        200,
      );

      // Late running observation arrives afterwards, followed by duplicate retry.
      const batch2 = buildTestBatch({
        nodeId: "node-th-1",
        sentAt: t2,
        turns: [
          {
            factId: "fct_00000000000000000000a001",
            observedAt: t0,
            turn: turn1RunningLate,
          },
        ],
      });
      assert.equal(
        (
          await ingestClient.api.v2.ingest.batch.$post(
            { json: batch2 },
            { headers: ingestHeaders },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await ingestClient.api.v2.ingest.batch.$post(
            { json: batch2 },
            { headers: ingestHeaders },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await ingestClient.api.v2.ingest.batch.$post(
            { json: batch1 },
            { headers: ingestHeaders },
          )
        ).status,
        200,
      );

      // Query after source node is completely absent.
      // 1. execution-events structured pagination (limit=1).
      const p1 = await runHubCli({
        args: [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          "trn_th_ok",
          "--limit",
          "1",
        ],
        env: readEnv,
      });
      assert.equal(p1.exitCode, 0, p1.stderr);
      const page1 = hubExecutionEventsPageResponseSchema.parse(
        parseStructuredData(p1.stdout),
      );
      assert.equal(page1.items.length, 1);
      assert.equal(page1.items[0]?.factId, "fct_00000000000000000000a001");
      assert.equal(page1.items[0]?.payload.status, "running");
      assert.equal(page1.items[0]?.payload.daemonVersion, "0.2.0");
      assert.ok(page1.nextCursor !== undefined);

      // 2. execution-events text output page 1 and page 2 using copyable NextCursor.
      const p1Text = await runHubCli({
        args: [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          "trn_th_ok",
          "--limit",
          "1",
          "--output",
          "text",
        ],
        env: readEnv,
      });
      assert.equal(p1Text.exitCode, 0, p1Text.stderr);
      assert.match(p1Text.stdout, /status=running/u);
      const cursorMatch = p1Text.stdout.match(/^NextCursor:\s*(\S+)$/mu);
      assert.ok(cursorMatch?.[1] !== undefined);

      const p2 = await runHubCli({
        args: [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          "trn_th_ok",
          "--limit",
          "1",
          "--cursor",
          cursorMatch[1],
        ],
        env: readEnv,
      });
      assert.equal(p2.exitCode, 0, p2.stderr);
      const page2 = hubExecutionEventsPageResponseSchema.parse(
        parseStructuredData(p2.stdout),
      );
      assert.equal(page2.items.length, 1);
      assert.equal(page2.items[0]?.factId, "fct_00000000000000000000a002");
      assert.equal(page2.items[0]?.payload.status, "completed");
      assert.equal(page2.items[0]?.payload.replyDeliveryStatus, "delivered");
      assert.equal(page2.items[0]?.payload.hasTranscriptGap, true);
      assert.equal(
        (
          page2.items[0]?.payload.observationGaps as
            | readonly { readonly code?: string }[]
            | undefined
        )?.[0]?.code,
        "delta_dropped",
      );
      assert.equal(page2.nextCursor, undefined);

      // 3. turn detail stays completed (no regression) and shows daemonVersion, ReplyDelivery, ObservationGaps, and execution-events hint.
      const detailStruct = await runHubCli({
        args: ["turn", "trn_th_ok"],
        env: readEnv,
      });
      assert.equal(detailStruct.exitCode, 0, detailStruct.stderr);
      const detail = hubTurnDetailResponseSchema.parse(
        parseStructuredData(detailStruct.stdout),
      );
      assert.equal(detail.turn.status, "completed");
      assert.equal(detail.turn.daemonVersion, "0.2.0");
      assert.equal(detail.turn.promptText, "Review patch 16.");
      assert.equal(detail.turn.resultText, "Ship it.");

      const detailText = await runHubCli({
        args: ["turn", "trn_th_ok", "--output", "text"],
        env: readEnv,
      });
      assert.equal(detailText.exitCode, 0, detailText.stderr);
      assert.match(detailText.stdout, /unconfirmed node-local state/iu);
      assert.match(detailText.stdout, /DaemonVersion:\s*0\.2\.0/u);
      assert.match(detailText.stdout, /ReplyDelivery:\s*delivered/u);
      assert.match(detailText.stdout, /ObservationGaps:.*delta_dropped/u);
      assert.match(
        detailText.stdout,
        /star-hub execution-events --turn trn_th_ok/u,
      );

      // 4. turns list exposes daemonVersion, replyDeliveryStatus, and observationGaps.
      const turnsStruct = await runHubCli({
        args: ["turns", "ses_th_cli_1"],
        env: readEnv,
      });
      assert.equal(turnsStruct.exitCode, 0, turnsStruct.stderr);
      const turnsPage = turnsPageResponseSchema.parse(
        parseStructuredData(turnsStruct.stdout),
      );
      assert.equal(turnsPage.items.length, 2);
      assert.equal(turnsPage.items[0]?.daemonVersion, "0.2.0");
      assert.equal(turnsPage.items[1]?.status, "failed");
      assert.equal(turnsPage.items[1]?.replyDeliveryStatus, "no_reply_body");

      const turnsText = await runHubCli({
        args: ["turns", "ses_th_cli_1", "--output", "text"],
        env: readEnv,
      });
      assert.equal(turnsText.exitCode, 0, turnsText.stderr);
      assert.match(turnsText.stdout, /unconfirmed node-local state/iu);
      assert.match(turnsText.stdout, /daemonVersion=0\.2\.0/u);
      assert.match(
        turnsText.stdout,
        /observationGaps=\[transcript:delta_dropped\]/u,
      );
      assert.match(turnsText.stdout, /ReplyDelivery:\s*no_reply_body/u);

      // 5. Missing turn filter returns exit 0 empty list; turn detail reports NOT_FOUND clearly.
      const emptyFilterRes = await runHubCli({
        args: [
          "execution-events",
          "--kind",
          "turn_observation",
          "--turn",
          "trn_never_archived",
        ],
        env: readEnv,
      });
      assert.equal(emptyFilterRes.exitCode, 0, emptyFilterRes.stderr);
      assert.deepStrictEqual(
        hubExecutionEventsPageResponseSchema.parse(
          parseStructuredData(emptyFilterRes.stdout),
        ),
        { items: [] },
      );

      const missingRes = await runHubCli({
        args: ["turn", "trn_never_archived"],
        env: readEnv,
      });
      assert.equal(missingRes.exitCode, 1);
      const missingErr = JSON.parse(missingRes.stderr) as {
        readonly variant: string;
        readonly data: { readonly code: string };
      };
      assert.equal(missingErr.variant, "notFound");
      assert.equal(missingErr.data.code, "NOT_FOUND");
    } finally {
      await hub.stop();
    }
  });
});
