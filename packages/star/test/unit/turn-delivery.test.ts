import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { StarStorage } from "../../src/storage/sqlite.ts";

function makeWorkspace(dir: string) {
  return {
    mode: "inherit" as const,
    requestedCwd: dir,
    effectiveCwd: dir,
    repoRoot: dir,
    keepWorktree: false as const,
    worktreeRetained: false as const,
  };
}

void describe("StarStorage reply delivery status and observation gaps", () => {
  void it("distinguishes pending, delivered (even with gap), no_reply_body, delivery_failed (write & read-back), and unknown", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-turn-delivery-unit-"));
    const dbPath = path.join(dir, "star.sqlite");
    let availableFreeBytes = 100_000;

    const storage = new StarStorage({
      dbPath,
      stateDir: dir,
      nodeId: "node-delivery-unit",
      minFreeDiskBytes: 10_000,
      getAvailableDiskBytes: () => availableFreeBytes,
    });

    try {
      // 1. Pending while running, then delivered even when transcript gap occurred & disk is below soft threshold.
      const inv1 = storage.acceptInvoke({
        sessionId: "ses_deliv_1",
        requestHash: "req_deliv_1",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "review patch",
        archiveMode: "local_only",
      });
      assert.equal(inv1.kind, "accepted");
      assert.equal(inv1.turn.replyDeliveryStatus, "pending");

      availableFreeBytes = 500;
      const degraded = storage.appendTranscriptEntry({
        sessionId: "ses_deliv_1",
        turnId: inv1.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "assistant_message",
        role: "delta",
        contentText: "chunk-".repeat(200),
        completeness: "unknown",
      });
      assert.equal(degraded.degradedToGap, true);

      const settled1 = storage.settleTurn({
        turnId: inv1.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_deliv_1" },
        resultText: "LGTM with two minor comments.",
        nativeContextRecoverable: true,
        hasTranscriptGap: true,
        observationGaps: [
          {
            scope: "transcript",
            code: "transcript_capacity_gap",
            message: "Assistant chunk omitted below soft disk threshold.",
            omittedBytes: 1200,
          },
        ],
      });
      assert.equal(settled1.turn.status, "completed");
      assert.equal(settled1.turn.replyDeliveryStatus, "delivered");
      assert.equal(settled1.turn.resultText, "LGTM with two minor comments.");
      assert.equal(settled1.turn.hasTranscriptGap, true);
      assert.ok(
        settled1.turn.observationGaps?.some((g) => g.scope === "transcript"),
      );

      // 2. Confirmed completed with no reply body and no gap -> no_reply_body.
      availableFreeBytes = 100_000;
      const inv2 = storage.acceptInvoke({
        sessionId: "ses_deliv_2",
        requestHash: "req_deliv_2",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "silent op",
        archiveMode: "local_only",
      });
      assert.equal(inv2.kind, "accepted");
      const settled2 = storage.settleTurn({
        turnId: inv2.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_deliv_2" },
        nativeContextRecoverable: true,
      });
      assert.equal(settled2.turn.status, "completed");
      assert.equal(settled2.turn.replyDeliveryStatus, "no_reply_body");
      assert.equal(settled2.turn.resultText, undefined);
      assert.equal(settled2.turn.hasTranscriptGap, false);
      assert.ok(
        settled2.turn.replyDeliveryDetail !== undefined &&
          settled2.turn.replyDeliveryDetail.length > 0,
      );

      // 3. Completed with gap and NO reply body -> unknown (never no_reply_body).
      const inv3 = storage.acceptInvoke({
        sessionId: "ses_deliv_3",
        requestHash: "req_deliv_3",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "gap no body",
        archiveMode: "local_only",
      });
      assert.equal(inv3.kind, "accepted");
      const settled3 = storage.settleTurn({
        turnId: inv3.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_deliv_3" },
        hasTranscriptGap: true,
        nativeContextRecoverable: true,
      });
      assert.equal(settled3.turn.status, "completed");
      assert.equal(settled3.turn.replyDeliveryStatus, "unknown");
      assert.equal(settled3.turn.hasTranscriptGap, true);

      // 4. Read-back failure when result_blob_hash points to a missing blob -> delivery_failed.
      const rawDb = new DatabaseSync(dbPath);
      try {
        const row = rawDb
          .prepare("SELECT result_blob_hash FROM turns WHERE turn_id = ?")
          .get(inv1.turn.turnId) as { readonly result_blob_hash: string };
        rawDb
          .prepare("DELETE FROM transcript_blobs WHERE blob_hash = ?")
          .run(row.result_blob_hash);
      } finally {
        rawDb.close();
      }
      const readBackTurn = storage.getTurn(inv1.turn.turnId);
      assert.ok(readBackTurn !== undefined);
      assert.equal(readBackTurn.replyDeliveryStatus, "delivery_failed");
      assert.equal(readBackTurn.resultText, undefined);
      assert.equal(readBackTurn.hasTranscriptGap, true);
      assert.ok(
        readBackTurn.observationGaps?.some(
          (g) => g.scope === "reply" && g.code === "reply_read_failed",
        ),
      );
      const turnsPage = storage.listTurnsPage({ sessionId: "ses_deliv_1" });
      assert.equal(turnsPage.ok, true);
      if (turnsPage.ok) {
        assert.equal(
          turnsPage.items[0]?.replyDeliveryStatus,
          "delivery_failed",
        );
        assert.equal(turnsPage.items[0]?.hasResultText, false);
        assert.equal(turnsPage.items[0]?.hasTranscriptGap, true);
      }

      // 5. Real SQLITE_FULL on result blob insert -> delivery_failed with scope='reply'.
      const inv4 = storage.acceptInvoke({
        sessionId: "ses_deliv_4",
        requestHash: "req_deliv_4",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "write fail",
        archiveMode: "local_only",
      });
      assert.equal(inv4.kind, "accepted");
      const rawTrig = new DatabaseSync(dbPath);
      try {
        rawTrig.exec(
          "CREATE TRIGGER tr_block_reply_blob BEFORE INSERT ON transcript_blobs BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;",
        );
      } finally {
        rawTrig.close();
      }
      const settled4 = storage.settleTurn({
        turnId: inv4.turn.turnId,
        status: "completed",
        resultText: "Reply that could not be persisted",
        nativeContextRecoverable: true,
      });
      assert.equal(settled4.turn.status, "completed");
      assert.equal(settled4.turn.replyDeliveryStatus, "delivery_failed");
      assert.equal(settled4.turn.resultText, undefined);
      assert.equal(settled4.turn.hasTranscriptGap, true);
      assert.ok(
        settled4.turn.observationGaps?.some(
          (g) => g.scope === "reply" && g.code === "reply_write_failed",
        ),
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("records scope='history' observation gaps immediately on SQLITE_FULL milestone/outbox degradation in settleTurn and markTurnDispatchUncertain", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-history-gaps-unit-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubUrl = "http://127.0.0.1:19999";

    const storage = new StarStorage({
      dbPath,
      stateDir: dir,
      nodeId: "node-history-gaps",
    });

    const setTriggers = (enabled: boolean) => {
      const raw = new DatabaseSync(dbPath);
      try {
        raw.exec("DROP TRIGGER IF EXISTS tr_full_milestone_ins;");
        raw.exec("DROP TRIGGER IF EXISTS tr_full_outbox_ins;");
        if (enabled) {
          raw.exec(
            "CREATE TRIGGER tr_full_milestone_ins BEFORE INSERT ON milestones BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;",
          );
          raw.exec(
            "CREATE TRIGGER tr_full_outbox_ins BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;",
          );
        }
      } finally {
        raw.close();
      }
    };

    try {
      // 1. settleTurn with milestone + outbox SQLITE_FULL preserves reply body and records both history gaps.
      const invSettle = storage.acceptInvoke({
        sessionId: "ses_hist_settle",
        requestHash: "req_hist_settle",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "preserve reply while history fails",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invSettle.kind, "accepted");

      setTriggers(true);
      const settled = storage.settleTurn({
        turnId: invSettle.turn.turnId,
        status: "completed",
        resultText: "Preserved review reply.",
        nativeContextRecoverable: true,
      });
      assert.equal(settled.turn.status, "completed");
      assert.equal(settled.turn.replyDeliveryStatus, "delivered");
      assert.equal(settled.turn.resultText, "Preserved review reply.");
      assert.equal(settled.turn.hasTranscriptGap, true);
      assert.ok(
        settled.turn.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "milestone_write_failed",
        ),
        `Expected milestone_write_failed gap, got ${JSON.stringify(settled.turn.observationGaps)}`,
      );
      assert.ok(
        settled.turn.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "outbox_enqueue_deferred",
        ),
        `Expected outbox_enqueue_deferred gap, got ${JSON.stringify(settled.turn.observationGaps)}`,
      );
      const countTurnOutboxFacts = (sessionId: string, turnId: string) => {
        const raw = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const rows = raw
            .prepare(
              "SELECT payload_json FROM outbox WHERE session_id = ? AND fact_kind = 'turn_observation' AND object_id = ?",
            )
            .all(sessionId, turnId) as { readonly payload_json: string }[];
          return rows.map((r) => {
            const parsed = JSON.parse(r.payload_json) as {
              readonly status?: string;
              readonly payload?: { readonly status?: string };
            };
            return { status: parsed.payload?.status ?? parsed.status };
          });
        } finally {
          raw.close();
        }
      };

      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hist_settle").state,
        "pending",
      );
      assert.equal(
        countTurnOutboxFacts("ses_hist_settle", invSettle.turn.turnId).some(
          (p) => p.status === "completed",
        ),
        false,
      );

      // Persisted immediately on subsequent read-back without waiting for flush.
      const readBackSettled = storage.getTurn(invSettle.turn.turnId);
      assert.ok(
        readBackSettled?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "milestone_write_failed",
        ),
      );
      assert.ok(
        readBackSettled?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "outbox_enqueue_deferred",
        ),
      );

      // 2. markTurnDispatchUncertain with milestone + outbox SQLITE_FULL records both history gaps immediately.
      setTriggers(false);
      const invUncertain = storage.acceptInvoke({
        sessionId: "ses_hist_uncertain",
        requestHash: "req_hist_uncertain",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "become unknown while history fails",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invUncertain.kind, "accepted");

      setTriggers(true);
      const marked = storage.markTurnDispatchUncertain({
        turnId: invUncertain.turn.turnId,
        unknownReason: "daemon_restarted",
        unknownDetail: "Simulated restart during disk pressure.",
      });
      assert.ok(marked !== undefined);
      assert.equal(marked.changed, true);
      assert.equal(marked.turn.status, "unknown");
      assert.equal(marked.turn.hasTranscriptGap, true);
      assert.ok(
        marked.turn.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "milestone_write_failed",
        ),
        `Expected milestone_write_failed gap, got ${JSON.stringify(marked.turn.observationGaps)}`,
      );
      assert.ok(
        marked.turn.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "outbox_enqueue_deferred",
        ),
        `Expected outbox_enqueue_deferred gap, got ${JSON.stringify(marked.turn.observationGaps)}`,
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hist_uncertain").state,
        "pending",
      );
      assert.equal(
        countTurnOutboxFacts(
          "ses_hist_uncertain",
          invUncertain.turn.turnId,
        ).some((p) => p.status === "unknown"),
        false,
      );

      // Dropping triggers and flushing replays deferred outbox cleanly while keeping gap evidence.
      setTriggers(false);
      storage.flushDeferredGapsIfSpaceAvailable();
      assert.equal(
        countTurnOutboxFacts("ses_hist_settle", invSettle.turn.turnId).some(
          (p) => p.status === "completed",
        ),
        true,
      );
      assert.equal(
        countTurnOutboxFacts(
          "ses_hist_uncertain",
          invUncertain.turn.turnId,
        ).some((p) => p.status === "unknown"),
        true,
      );
      const afterFlushSettled = storage.getTurn(invSettle.turn.turnId);
      assert.ok(
        afterFlushSettled?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "milestone_write_failed",
        ),
      );
      assert.ok(
        afterFlushSettled?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "outbox_enqueue_deferred",
        ),
      );
      const afterFlushUncertain = storage.getTurn(invUncertain.turn.turnId);
      assert.ok(
        afterFlushUncertain?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "milestone_write_failed",
        ),
      );
      assert.ok(
        afterFlushUncertain?.observationGaps?.some(
          (g) => g.scope === "history" && g.code === "outbox_enqueue_deferred",
        ),
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
