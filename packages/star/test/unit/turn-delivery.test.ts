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
});
