import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { createStarClient } from "@boringparts/star/client";

import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

void describe("Turn reply delivery, observation gaps, startup failure, and idempotency", () => {
  void it(
    "separately reports status, replyDeliveryStatus, hasTranscriptGap/observationGaps, and archiveSync across invoke, send, wait, status, and turns in structured and text modes",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const execLogPath = path.join(envCtx.rootDir, "exec-log.jsonl");
        envCtx.writeFakeConfig({
          harnessVersion: "0.9.1",
          authenticated: true,
          turnExecLogPath: execLogPath,
          models: [
            {
              model: "acme/review-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "delivered-reply",
              resultText: "Looks good; one minor typo in README.",
            },
            {
              matchPrompt: "no-body",
              updates: [],
            },
            {
              matchPrompt: "gap-with-reply",
              resultText: "Reply preserved despite transcript gap.",
              resultMeta: { transcriptGap: true },
            },
            {
              matchPrompt: "gap-no-body",
              updates: [],
              resultMeta: { transcriptGap: true },
            },
            {
              matchPrompt: "crash-turn",
              crashMidTurn: true,
              crashDelayMs: 20,
            },
            {
              matchPrompt: "read-fail-reply",
              resultText: "Stored reply that disappears before read-back.",
            },
          ],
        });

        const sdk = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // 1. Delivered reply via invoke --output text & status/wait/turns text & structured.
        const invDelivered = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/review-model",
            "--workspace",
            "inherit",
            "--cwd",
            envCtx.repoDir,
            "--prompt",
            "delivered-reply",
            "--request-id",
            "req_deliv_1",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invDelivered.exitCode, 0, invDelivered.stderr);
        assert.match(invDelivered.stdout, /Status:\s*completed/u);
        assert.match(invDelivered.stdout, /ReplyDelivery:\s*delivered/u);
        assert.match(invDelivered.stdout, /TranscriptGap:\s*false/u);
        assert.match(invDelivered.stdout, /ArchiveSync:\s*local_only/u);
        assert.match(
          invDelivered.stdout,
          /Looks good; one minor typo in README\./u,
        );

        // Idempotent retry with same --request-id must return the same turn without re-running harness.
        const retryStruct = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/review-model",
            "--workspace",
            "inherit",
            "--cwd",
            envCtx.repoDir,
            "--prompt",
            "delivered-reply",
            "--request-id",
            "req_deliv_1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(retryStruct.exitCode, 0, retryStruct.stderr);
        const retryParsed = JSON.parse(retryStruct.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly reused: boolean;
            readonly replyDeliveryStatus: string;
            readonly hasTranscriptGap: boolean;
            readonly archiveSync?: { readonly state: string };
          };
        };
        assert.equal(retryParsed.data.reused, true);
        assert.equal(retryParsed.data.replyDeliveryStatus, "delivered");
        assert.equal(retryParsed.data.hasTranscriptGap, false);
        assert.equal(retryParsed.data.archiveSync?.state, "local_only");

        const sessionId = retryParsed.data.sessionId;
        const turn1Id = retryParsed.data.turnId;

        // Pure reads: repeated wait/status/turns must not increase turns or milestone count.
        const status1 = await sdk.getTurnStatus({ turnId: turn1Id });
        assert.equal(status1.turn.replyDeliveryStatus, "delivered");
        assert.equal(status1.archiveSync?.state, "local_only");
        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        const countMilestones = () => {
          const db = new DatabaseSync(dbPath, { readOnly: true });
          try {
            const row = db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM milestones WHERE session_id = ?",
              )
              .get(sessionId) as { readonly cnt: number };
            return row.cnt;
          } finally {
            db.close();
          }
        };
        const milestonesBeforeReads = countMilestones();
        for (let i = 0; i < 2; i++) {
          await sdk.waitForTurns({ ids: [turn1Id] });
          await sdk.getStatus({ id: sessionId });
          await sdk.getStatus({ id: turn1Id });
          await sdk.listTurns({ sessionId });
        }
        assert.equal(countMilestones(), milestonesBeforeReads);
        assert.equal(
          (await sdk.getSessionStatus({ sessionId })).session.turnCount,
          1,
        );
        assert.equal(
          readFileSync(execLogPath, "utf8").trim().split("\n").length,
          1,
        );

        // 2. Confirmed completed with NO reply body -> no_reply_body (distinct from delivered).
        const sendNoBody = await runSourceCliCommand({
          args: [
            "send",
            sessionId,
            "--prompt",
            "no-body",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendNoBody.exitCode, 0, sendNoBody.stderr);
        assert.match(sendNoBody.stdout, /Status:\s*completed/u);
        assert.match(sendNoBody.stdout, /ReplyDelivery:\s*no_reply_body/u);
        assert.match(sendNoBody.stdout, /TranscriptGap:\s*false/u);
        assert.match(
          sendNoBody.stdout,
          /\(No reply body returned by harness\.\)/u,
        );

        // 3. Gap WITH reply available -> delivered + hasTranscriptGap=true + observationGaps, no re-run.
        const execCountBeforeGapReply = readFileSync(execLogPath, "utf8")
          .trim()
          .split("\n").length;
        const sendGapReply = await sdk.sendTurnAndWait({
          sessionId,
          prompt: "gap-with-reply",
        });
        assert.equal(sendGapReply.turn.status, "completed");
        assert.equal(sendGapReply.turn.replyDeliveryStatus, "delivered");
        assert.equal(
          sendGapReply.turn.resultText,
          "Reply preserved despite transcript gap.",
        );
        assert.equal(sendGapReply.turn.hasTranscriptGap, true);
        assert.ok(
          sendGapReply.turn.observationGaps?.some(
            (g) => g.scope === "transcript",
          ),
        );
        assert.equal(sendGapReply.archiveSync?.state, "local_only");
        assert.equal(
          readFileSync(execLogPath, "utf8").trim().split("\n").length,
          execCountBeforeGapReply + 1,
        );

        // 4. Gap with NO reply body -> unknown (must NOT claim no_reply_body!).
        const sendGapNoBody = await sdk.sendTurnAndWait({
          sessionId,
          prompt: "gap-no-body",
        });
        assert.equal(sendGapNoBody.turn.status, "completed");
        assert.equal(sendGapNoBody.turn.replyDeliveryStatus, "unknown");
        assert.equal(sendGapNoBody.turn.resultText, undefined);
        assert.equal(sendGapNoBody.turn.hasTranscriptGap, true);

        const waitGapNoBodyText = await runSourceCliCommand({
          args: ["wait", sendGapNoBody.turn.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitGapNoBodyText.exitCode, 0, waitGapNoBodyText.stderr);
        assert.match(waitGapNoBodyText.stdout, /ReplyDelivery:\s*unknown/u);
        assert.match(waitGapNoBodyText.stdout, /TranscriptGap:\s*true/u);
        assert.match(waitGapNoBodyText.stdout, /ArchiveSync:\s*local_only/u);

        // 5. Read-back failure on a saved reply -> delivery_failed in status, wait, and turns text & structured.
        const sendReadFail = await sdk.sendTurnAndWait({
          sessionId,
          prompt: "read-fail-reply",
        });
        assert.equal(sendReadFail.turn.replyDeliveryStatus, "delivered");
        assert.equal(
          sendReadFail.turn.resultText,
          "Stored reply that disappears before read-back.",
        );
        const rawDb = new DatabaseSync(dbPath);
        try {
          rawDb
            .prepare("UPDATE turns SET result_blob_hash = ? WHERE turn_id = ?")
            .run("missing_result_blob_hash", sendReadFail.turn.turnId);
        } finally {
          rawDb.close();
        }
        const statusReadFailText = await runSourceCliCommand({
          args: ["status", sendReadFail.turn.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusReadFailText.exitCode, 0, statusReadFailText.stderr);
        assert.match(
          statusReadFailText.stdout,
          /ReplyDelivery:\s*delivery_failed/u,
        );
        assert.match(statusReadFailText.stdout, /reply_read_failed/u);

        const turnsText = await runSourceCliCommand({
          args: ["turns", sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turnsText.exitCode, 0, turnsText.stderr);
        assert.match(turnsText.stdout, /archiveSync=local_only/u);
        assert.match(turnsText.stdout, /ReplyDelivery:\s*delivered/u);
        assert.match(turnsText.stdout, /ReplyDelivery:\s*no_reply_body/u);
        assert.match(turnsText.stdout, /ReplyDelivery:\s*unknown/u);
        assert.match(turnsText.stdout, /ReplyDelivery:\s*delivery_failed/u);

        // 6. Mid-turn crash -> lost + replyDeliveryStatus = unknown.
        const sendCrash = await runSourceCliCommand({
          args: [
            "send",
            sessionId,
            "--prompt",
            "crash-turn",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendCrash.exitCode, 1);
        assert.match(sendCrash.stderr, /\(lost\)/u);
        assert.match(sendCrash.stderr, /ReplyDelivery:\s*unknown/u);
        assert.match(sendCrash.stderr, /TranscriptGap:\s*true/u);

        const statusSessionText = await runSourceCliCommand({
          args: ["status", sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusSessionText.exitCode, 0, statusSessionText.stderr);
        assert.match(statusSessionText.stdout, /ReplyDelivery:\s*unknown/u);
        assert.match(statusSessionText.stdout, /sessionSync=local_only/u);

        assert.equal(existsSync(execLogPath), true);
      });
    },
  );

  void it(
    "preserves terminal result for post-acceptance startup failure and records first recovery confirmation exactly once",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // 1. Accepted turn whose harness fails on start preserves its terminal result and reports no_reply_body.
        envCtx.writeFakeConfig({
          harnessVersion: "0.9.1",
          authenticated: true,
          models: [
            {
              model: "acme/review-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "post-accept-start-fail",
              failTurn: {
                rpcCode: -32002,
                message: "Session failed to initialize after acceptance",
                nativeContextRecoverable: false,
              },
            },
          ],
        });
        const sdk = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const startupFail = await sdk.invokeAndWait({
          harness: "mcode",
          model: "acme/review-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "post-accept-start-fail",
        });
        assert.equal(startupFail.turn.status, "failed");
        assert.equal(startupFail.turn.replyDeliveryStatus, "no_reply_body");
        assert.equal(startupFail.turn.hasTranscriptGap, false);
        assert.ok(startupFail.turn.error !== undefined);
        const failStatus = await sdk.getTurnStatus({
          turnId: startupFail.turn.turnId,
        });
        assert.equal(failStatus.turn.status, "failed");
        assert.equal(failStatus.turn.replyDeliveryStatus, "no_reply_body");
        assert.equal(failStatus.session.turnCount, 1);

        // Repeat wait and status on failed accepted turn must not add turns or history.
        await sdk.waitForTurns({ ids: [startupFail.turn.turnId] });
        assert.equal(
          (await sdk.getSessionStatus({ sessionId: startupFail.session.sessionId }))
            .session.turnCount,
          1,
        );
        await sdk.closeSession({
          sessionId: startupFail.session.sessionId,
        });
      });

      // 2. First recovery confirmation settles an unknown turn once; repeat reverify/reads never duplicate history.
      const { StarStorage } = await import("../../src/storage/sqlite.ts");
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const dir = mkdtempSync(path.join(tmpdir(), "star-delivery-rec-unit-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const storage = new StarStorage({
        dbPath: path.join(dir, "star.sqlite"),
        stateDir: dir,
        nodeId: "node-delivery-rec",
      });
      try {
        const acceptedUnknown = storage.acceptInvoke({
          sessionId: "ses_rec_1",
          requestHash: "req_rec_1",
          requestedTarget: { harness: "mcode", model: "acme/model" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: dir,
            effectiveCwd: dir,
            repoRoot: dir,
            keepWorktree: false,
            worktreeRetained: false,
          },
          prompt: "recover-me",
          archiveMode: "local_only",
        });
        assert.equal(acceptedUnknown.kind, "accepted");
        if (acceptedUnknown.kind !== "accepted") return;

        storage.markTurnDispatchUncertain({
          turnId: acceptedUnknown.turn.turnId,
          unknownReason: "daemon_restarted",
          unknownDetail: "Simulated restart while running.",
        });
        assert.equal(
          storage.getTurn(acceptedUnknown.turn.turnId)?.replyDeliveryStatus,
          "pending",
        );

        const firstReverify = storage.reverifyTurn(
          acceptedUnknown.turn.turnId,
          {
            status: "completed",
            resultText: "Recovered final opinion.",
            observedTarget: { nativeSessionId: "nat_rec_1" },
            nativeContextRecoverable: true,
            hasTranscriptGap: true,
          },
        );
        assert.equal(firstReverify?.changed, true);
        assert.equal(firstReverify?.turn.status, "completed");
        assert.equal(firstReverify?.turn.replyDeliveryStatus, "delivered");
        assert.equal(firstReverify?.turn.resultText, "Recovered final opinion.");
        assert.equal(firstReverify?.turn.hasTranscriptGap, true);

        const milestonesAfterFirst = storage.getMilestones("ses_rec_1", {});
        const completedMilestones = milestonesAfterFirst.filter(
          (m) => m.kind === "turn.status_changed" && m.turnStatus === "completed",
        );
        assert.equal(completedMilestones.length, 1);

        // Repeat reverify and pure reads must not record duplicate milestones.
        const secondReverify = storage.reverifyTurn(
          acceptedUnknown.turn.turnId,
          {
            status: "completed",
            resultText: "Recovered final opinion.",
            observedTarget: { nativeSessionId: "nat_rec_1" },
            nativeContextRecoverable: true,
            hasTranscriptGap: true,
          },
        );
        assert.equal(secondReverify?.changed, false);
        storage.getTurnStatus(acceptedUnknown.turn.turnId);
        storage.getSessionStatus("ses_rec_1");
        storage.listTurnsPage({ sessionId: "ses_rec_1" });
        assert.equal(
          storage.getMilestones("ses_rec_1", {}).length,
          milestonesAfterFirst.length,
        );
      } finally {
        storage.close();
      }
    },
  );
});
