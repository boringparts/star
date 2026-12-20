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
    "separately reports status, replyDeliveryStatus, and observationGaps while restricting archiveSync to status across invoke, send, wait, status, and turns",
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
        assert.match(invDelivered.stdout, /Archive:\s*local_only/u);
        assert.doesNotMatch(invDelivered.stdout, /ArchiveSync:/u);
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
          readonly data: Record<string, unknown> & {
            readonly sessionId: string;
            readonly turnId: string;
            readonly reused: boolean;
            readonly replyDeliveryStatus: string;
            readonly hasTranscriptGap: boolean;
          };
        };
        assert.equal(retryParsed.data.reused, true);
        assert.equal(retryParsed.data.replyDeliveryStatus, "delivered");
        assert.equal(retryParsed.data.hasTranscriptGap, false);
        assert.equal("archiveSync" in retryParsed.data, false);

        // Detached invoke omits archiveSync / ArchiveSync: while keeping Archive destination.
        const detachText = await runSourceCliCommand({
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
            "--detach",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detachText.exitCode, 0, detachText.stderr);
        assert.match(detachText.stdout, /Archive:\s*local_only/u);
        assert.doesNotMatch(detachText.stdout, /ArchiveSync:/u);

        const sessionId = retryParsed.data.sessionId;
        const turn1Id = retryParsed.data.turnId;

        // Pure reads: repeated wait/status/turns must not increase turns or milestone count.
        const status1 = await sdk.getTurnStatus({ turnId: turn1Id });
        assert.equal(status1.turn.replyDeliveryStatus, "delivered");
        assert.equal(status1.archiveSync?.scope, "session");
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
          args: ["send", sessionId, "--prompt", "no-body", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendNoBody.exitCode, 0, sendNoBody.stderr);
        assert.match(sendNoBody.stdout, /Status:\s*completed/u);
        assert.match(sendNoBody.stdout, /ReplyDelivery:\s*no_reply_body/u);
        assert.match(sendNoBody.stdout, /TranscriptGap:\s*false/u);
        assert.doesNotMatch(sendNoBody.stdout, /ArchiveSync:/u);
        assert.match(
          sendNoBody.stdout,
          /\(No reply body returned by harness\.\)/u,
        );
        const noBodyTurnId = (await sdk.listTurns({ sessionId })).items.at(
          -1,
        )!.turnId;
        const waitNoBodyText = await runSourceCliCommand({
          args: ["wait", noBodyTurnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitNoBodyText.exitCode, 0, waitNoBodyText.stderr);
        assert.match(waitNoBodyText.stdout, /ReplyDelivery:\s*no_reply_body/u);
        assert.match(
          waitNoBodyText.stdout,
          /\(No reply body returned by harness\.\)/u,
        );
        assert.doesNotMatch(waitNoBodyText.stdout, /ArchiveSync:/u);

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
        assert.equal("archiveSync" in sendGapReply, false);
        assert.equal("archiveSyncBySessionId" in sendGapReply.wait, false);
        const waitGapReplyText = await runSourceCliCommand({
          args: ["wait", sendGapReply.turn.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitGapReplyText.exitCode, 0, waitGapReplyText.stderr);
        assert.match(waitGapReplyText.stdout, /ReplyDelivery:\s*delivered/u);
        assert.match(waitGapReplyText.stdout, /TranscriptGap:\s*true/u);
        assert.match(
          waitGapReplyText.stdout,
          /Reply preserved despite transcript gap\./u,
        );
        assert.doesNotMatch(waitGapReplyText.stdout, /ArchiveSync:/u);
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
        assert.match(
          waitGapNoBodyText.stdout,
          /\(Reply delivery status is unknown; cannot confirm whether harness returned a reply body\.\)/u,
        );
        assert.doesNotMatch(waitGapNoBodyText.stdout, /ArchiveSync:/u);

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

        const waitReadFailText = await runSourceCliCommand({
          args: ["wait", sendReadFail.turn.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitReadFailText.exitCode, 0, waitReadFailText.stderr);
        assert.match(
          waitReadFailText.stdout,
          /ReplyDelivery:\s*delivery_failed/u,
        );
        assert.match(
          waitReadFailText.stdout,
          /\(Reply delivery failed; see ReplyDelivery detail above\.\)/u,
        );
        assert.doesNotMatch(waitReadFailText.stdout, /ArchiveSync:/u);

        const turnsPageSdk = await sdk.listTurns({ sessionId });
        assert.equal("archiveSync" in turnsPageSdk, false);
        const turnsText = await runSourceCliCommand({
          args: ["turns", sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turnsText.exitCode, 0, turnsText.stderr);
        assert.doesNotMatch(turnsText.stdout, /archiveSync=/u);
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
        assert.doesNotMatch(sendCrash.stderr, /ArchiveSync:/u);

        const crashTurnId = (await sdk.listTurns({ sessionId })).items.at(
          -1,
        )!.turnId;
        const multiWaitSdk = await sdk.waitForTurns({
          ids: [turn1Id, crashTurnId],
          mode: "all",
        });
        assert.equal(multiWaitSdk.satisfied, true);
        assert.equal("archiveSyncBySessionId" in multiWaitSdk, false);
        const multiWaitText = await runSourceCliCommand({
          args: ["wait", turn1Id, crashTurnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(multiWaitText.exitCode, 0, multiWaitText.stderr);
        assert.match(
          multiWaitText.stdout,
          /Outcomes:\s*completed=1 failed=0 interrupted=0 lost=1/u,
        );
        assert.match(
          multiWaitText.stdout,
          /Looks good; one minor typo in README\./u,
        );
        assert.match(
          multiWaitText.stdout,
          /\(Reply delivery status is unknown; cannot confirm whether harness returned a reply body\.\)/u,
        );
        assert.doesNotMatch(multiWaitText.stdout, /ArchiveSync:/u);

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
          (
            await sdk.getSessionStatus({
              sessionId: startupFail.session.sessionId,
            })
          ).session.turnCount,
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
        assert.equal(
          firstReverify?.turn.resultText,
          "Recovered final opinion.",
        );
        assert.equal(firstReverify?.turn.hasTranscriptGap, true);

        const milestonesAfterFirst = storage.getMilestones("ses_rec_1", {});
        const completedMilestones = milestonesAfterFirst.filter(
          (m) =>
            m.kind === "turn.status_changed" && m.turnStatus === "completed",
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

  void it(
    "always prints ArchiveScopeNote on turn status for hub sessions even before contact, and surfaces ARCHIVE_DESTINATION_CONFLICT without archiveSync on dispatch",
    { timeout: 60_000 },
    async (t) => {
      const unreachableHubUrl = "http://127.0.0.1:19997";
      const conflictingHubUrl = "http://127.0.0.1:19998";
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: unreachableHubUrl,
            STAR_HUB_INGEST_TOKEN: "tok-unreachable-primary",
            STAR_HUB_SYNC_INTERVAL_MS: "60000",
          },
        },
        async (envCtx) => {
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
                matchPrompt: "hub-offline-turn",
                resultText: "Offline hub reply preserved.",
              },
              {
                matchPrompt: "conflict-turn",
                resultText: "Local fallback reply preserved.",
              },
            ],
          });

          const sdk = createStarClient({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });
          const invHubText = await runSourceCliCommand({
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
              "hub-offline-turn",
              "--detach",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(invHubText.exitCode, 0, invHubText.stderr);
          assert.match(
            invHubText.stdout,
            new RegExp(`Archive:\\s*hub \\(${unreachableHubUrl}\\)`, "u"),
          );
          assert.doesNotMatch(invHubText.stdout, /ArchiveSync:/u);

          const sessionId = invHubText.stdout.match(/Session:\s*(\S+)/u)?.[1];
          const turnId = invHubText.stdout.match(/Turn:\s*(\S+)/u)?.[1];
          assert.ok(sessionId !== undefined && turnId !== undefined);

          const waited = await sdk.waitForTurns({ ids: [turnId] });
          assert.equal(waited.satisfied, true);
          assert.equal("archiveSyncBySessionId" in waited, false);
          assert.equal(
            waited.turns[0]?.resultText,
            "Offline hub reply preserved.",
          );

          const turnStatus = await sdk.getTurnStatus({ turnId });
          assert.equal(turnStatus.archiveSync?.scope, "session");
          assert.equal(turnStatus.archiveSync?.state, "pending");
          assert.equal(turnStatus.archiveSync?.lastNodeContactAt, undefined);
          assert.equal(turnStatus.archiveSync?.lastSyncAt, undefined);

          const statusTurnText = await runSourceCliCommand({
            args: ["status", turnId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusTurnText.exitCode, 0, statusTurnText.stderr);
          assert.match(
            statusTurnText.stdout,
            /ArchiveScopeNote:\s*sessionSync reflects session-wide local outbox state, not per-turn Hub delivery proof\./u,
          );

          // Conflicting caller env falls back to local_only and emits ArchiveNotice immediately without ArchiveSync.
          const conflictEnv = {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: conflictingHubUrl,
            STAR_HUB_INGEST_TOKEN: "tok-conflicting-caller",
          };
          const invConflictText = await runSourceCliCommand({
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
              "conflict-turn",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: conflictEnv,
          });
          assert.equal(invConflictText.exitCode, 0, invConflictText.stderr);
          assert.match(invConflictText.stdout, /Archive:\s*local_only/u);
          assert.match(
            invConflictText.stdout,
            /ArchiveNotice:\s*\[ARCHIVE_DESTINATION_CONFLICT\] queued=false/u,
          );
          assert.doesNotMatch(invConflictText.stdout, /ArchiveSync:/u);
          assert.match(
            invConflictText.stdout,
            /Local fallback reply preserved\./u,
          );

          const conflictSdk = createStarClient({
            env: conflictEnv,
            cwd: envCtx.repoDir,
          });
          const invConflictSdk = await conflictSdk.invokeAndWait({
            harness: "mcode",
            model: "acme/review-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "conflict-turn",
          });
          assert.equal(invConflictSdk.session.archiveMode, "local_only");
          assert.equal(
            invConflictSdk.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(invConflictSdk.archiveNotice?.queued, false);
          assert.equal("archiveSync" in invConflictSdk, false);
          assert.equal("archiveSyncBySessionId" in invConflictSdk.wait, false);

          const conflictCliSessionId =
            invConflictText.stdout.match(/Session:\s*(\S+)/u)?.[1];
          assert.ok(conflictCliSessionId !== undefined);
          await sdk.closeSession({ sessionId });
          await conflictSdk.closeSession({ sessionId: conflictCliSessionId });
          await conflictSdk.closeSession({
            sessionId: invConflictSdk.session.sessionId,
          });
          await sdk.gc({ idleMs: 0 });
        },
      );
    },
  );
});
