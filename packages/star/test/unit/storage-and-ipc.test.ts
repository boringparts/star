import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";

void describe("IPC endpoint and SQLite storage", () => {
  void it("produces short Unix socket paths even for deeply nested state dirs", () => {
    const deepStateDir = path.join(
      "/tmp",
      "very-deep-test-directory-name-segment-1",
      "very-deep-test-directory-name-segment-2",
      "very-deep-test-directory-name-segment-3",
      "star-state",
    );
    const paths = resolveStarPaths(
      {
        STAR_STATE_DIR: deepStateDir,
        XDG_RUNTIME_DIR: "/tmp",
      },
      "/home/tester",
    );
    assert.equal(paths.stateDir, deepStateDir);
    assert.ok(
      Buffer.byteLength(paths.ipcEndpoint, "utf8") <= 96,
      `Socket path too long: ${paths.ipcEndpoint}`,
    );
    assert.throws(
      () =>
        resolveStarPaths(
          {
            STAR_STATE_DIR: deepStateDir,
            STAR_SOCKET_PATH: `/tmp/${"a".repeat(100)}.sock`,
          },
          "/home/tester",
        ),
      /96/u,
    );
  });

  void it("persists invoke idempotency, folds equivalent deltas, keeps mismatches & independent calls, and reconciles on restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-storage-test-"));
    try {
      const dbPath = path.join(dir, "star.sqlite");
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-test",
        minFreeDiskBytes: 0,
      });

      const first = storage.acceptInvoke({
        requestId: "req-1",
        requestHash: "hash-a",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "hello",
        archiveMode: "local_only",
      });
      assert.equal(first.kind, "accepted");
      if (first.kind !== "accepted") return;

      // Exact replay returns same session & turn without inserting a second turn.
      const replay = storage.acceptInvoke({
        requestId: "req-1",
        requestHash: "hash-a",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "hello",
        archiveMode: "local_only",
      });
      assert.equal(replay.kind, "replay");
      if (replay.kind === "replay") {
        assert.equal(replay.session.sessionId, first.session.sessionId);
        assert.equal(replay.turn.turnId, first.turn.turnId);
      }

      // Same requestId with different hash (e.g., different provider) conflicts.
      const conflict = storage.acceptInvoke({
        requestId: "req-1",
        requestHash: "hash-b",
        requestedTarget: { harness: "fake", model: "prov-b/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "hello",
        archiveMode: "local_only",
      });
      assert.equal(conflict.kind, "conflict");

      // Equivalent deltas + final fold into 1 final entry and 1 content blob.
      storage.appendTranscriptEntry({
        sessionId: first.session.sessionId,
        turnId: first.turn.turnId,
        source: "harness",
        harness: "fake",
        kind: "assistant_message",
        nativeItemId: "item-eq",
        role: "delta",
        contentText: "Hello ",
        completeness: "unknown",
      });
      storage.appendTranscriptEntry({
        sessionId: first.session.sessionId,
        turnId: first.turn.turnId,
        source: "harness",
        harness: "fake",
        kind: "assistant_message",
        nativeItemId: "item-eq",
        role: "delta",
        contentText: "world",
        completeness: "unknown",
      });
      const beforeFoldTx = storage.getSessionTranscript(
        first.session.sessionId,
      );
      assert.equal(beforeFoldTx.uniqueBlobCount, 3);

      storage.appendTranscriptEntry({
        sessionId: first.session.sessionId,
        turnId: first.turn.turnId,
        source: "harness",
        harness: "fake",
        kind: "assistant_message",
        nativeItemId: "item-eq",
        role: "final",
        contentText: "Hello world",
        completeness: "complete",
        extraFields: { customVendorTag: "v1" },
      });

      const tx = storage.getSessionTranscript(first.session.sessionId);
      const assistantEntries = tx.items.filter(
        (item) => item.kind === "assistant_message",
      );
      assert.equal(assistantEntries.length, 1);
      assert.equal(assistantEntries[0]?.role, "final");
      assert.equal(tx.uniqueBlobCount, 2);
      const expectedFoldedBlobBytes =
        Buffer.byteLength("hello", "utf8") +
        Buffer.byteLength("Hello world", "utf8");
      assert.equal(tx.totalBlobBytes, expectedFoldedBlobBytes);
      assert.equal(
        storage.getStorageAndOutboxStats().storage.blobBytes,
        expectedFoldedBlobBytes,
      );

      const fullRecord = storage.getTranscriptRecord(
        assistantEntries[0].entryId,
      );
      assert.equal(fullRecord?.contentText, "Hello world");
      assert.equal(
        (fullRecord as Record<string, unknown> | undefined)?.customVendorTag,
        "v1",
      );

      // Reconcile on restart:
      // 1) Turn with missing worker PID -> `unknown`
      // 2) Turn with still-alive worker PID -> `unknown`
      // 3) Turn with exited worker PID (ESRCH) -> `lost`
      const aliveSession = storage.acceptInvoke({
        requestHash: "hash-alive",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "alive-worker",
        archiveMode: "local_only",
      });
      assert.equal(aliveSession.kind, "accepted");
      if (aliveSession.kind !== "accepted") return;

      const deadSession = storage.acceptInvoke({
        requestHash: "hash-dead",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "dead-worker",
        archiveMode: "local_only",
      });
      assert.equal(deadSession.kind, "accepted");
      if (deadSession.kind !== "accepted") return;

      const deadRun = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      assert.ok(deadRun.pid !== undefined && deadRun.pid > 0);
      storage.attachTurnWorkerProcess(
        deadSession.turn.turnId,
        deadRun.pid,
        deadRun.pid,
      );

      const liveChild = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        {
          detached: true,
          stdio: "ignore",
        },
      );
      assert.ok(liveChild.pid !== undefined && liveChild.pid > 0);
      storage.attachTurnWorkerProcess(
        aliveSession.turn.turnId,
        liveChild.pid,
        liveChild.pid,
      );

      try {
        storage.close();
        const reopened = new StarStorage({
          dbPath,
          stateDir: dir,
          nodeId: "node-test",
          minFreeDiskBytes: 0,
        });
        const reconciled = reopened.reconcileInflightTurnsOnStartup();
        assert.equal(reconciled.length, 3);

        const byTurn = new Map(reconciled.map((turn) => [turn.turnId, turn]));
        assert.equal(byTurn.get(first.turn.turnId)?.status, "unknown");
        assert.equal(byTurn.get(aliveSession.turn.turnId)?.status, "unknown");
        assert.equal(byTurn.get(deadSession.turn.turnId)?.status, "lost");
        assert.equal(
          byTurn.get(deadSession.turn.turnId)?.hasTranscriptGap,
          true,
        );
        assert.ok(byTurn.get(deadSession.turn.turnId)?.endedAt !== undefined);

        const sessionDetail = reopened.getSessionDetail(
          first.session.sessionId,
        );
        assert.equal(sessionDetail?.session.summaryStatus, "unknown");
        const deadDetail = reopened.getSessionDetail(
          deadSession.session.sessionId,
        );
        assert.equal(deadDetail?.session.summaryStatus, "lost");

        // State machine truth table for closeSession:
        // - unknown / running / stopping -> rejected (`active_turn`)
        // - lost / completed -> allowed (`closed`)
        assert.equal(
          reopened.closeSession(first.session.sessionId).kind,
          "active_turn",
        );

        const stoppingCheck = reopened.acceptInvoke({
          requestHash: "hash-stopping",
          requestedTarget: { harness: "fake", model: "prov-a/model-1" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: dir,
            effectiveCwd: dir,
            repoRoot: dir,
            keepWorktree: false,
            worktreeRetained: false,
          },
          prompt: "stopping-close-check",
          archiveMode: "local_only",
        });
        assert.equal(stoppingCheck.kind, "accepted");
        if (stoppingCheck.kind === "accepted") {
          assert.equal(
            reopened.closeSession(stoppingCheck.session.sessionId).kind,
            "active_turn",
          );
          reopened.markTurnStopping(stoppingCheck.turn.turnId);
          assert.equal(
            reopened.closeSession(stoppingCheck.session.sessionId).kind,
            "active_turn",
          );
        }

        const closedLost = reopened.closeSession(deadSession.session.sessionId);
        assert.equal(closedLost.kind, "closed");
        if (closedLost.kind === "closed") {
          assert.equal(closedLost.session.lifecycle, "closed");
          assert.equal(closedLost.session.summaryStatus, "closed");
        }
        reopened.close();
      } finally {
        if (liveChild.pid !== undefined) {
          try {
            process.kill(-liveChild.pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("queries lightweight headers and filters milestones by turnId before applying tail and afterSeq in sequence order", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-storage-milestones-"));
    try {
      const storage = new StarStorage({
        dbPath: path.join(dir, "star.sqlite"),
        stateDir: dir,
        nodeId: "node-milestones",
        minFreeDiskBytes: 0,
      });

      const created = storage.acceptInvoke({
        requestHash: "hash-mil",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          repoRoot: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "turn-1",
        archiveMode: "local_only",
      });
      assert.equal(created.kind, "accepted");
      if (created.kind !== "accepted") return;

      const sid = created.session.sessionId;
      const t1 = created.turn.turnId;
      storage.appendMilestone({
        sessionId: sid,
        turnId: t1,
        kind: "message.completed",
        summary: "Turn 1 message",
      });
      storage.settleTurn({
        turnId: t1,
        status: "completed",
        resultText: "done 1",
        observedTarget: { nativeSessionId: "nat-1" },
        nativeContextRecoverable: true,
      });

      const t2Res = storage.acceptSend({
        sessionId: sid,
        requestHash: "hash-mil-2",
        prompt: "turn-2",
      });
      assert.equal(t2Res.kind, "accepted");
      if (t2Res.kind !== "accepted") return;
      const t2 = t2Res.turn.turnId;
      storage.appendMilestone({
        sessionId: sid,
        turnId: t2,
        kind: "message.completed",
        summary: "Turn 2 message",
      });
      storage.settleTurn({
        turnId: t2,
        status: "completed",
        resultText: "done 2",
        nativeContextRecoverable: true,
      });
      storage.closeSession(sid);

      assert.deepStrictEqual(storage.getSessionHeader(sid), {
        sessionId: sid,
        lifecycle: "closed",
      });
      assert.deepStrictEqual(storage.getTurnHeader(t1), {
        turnId: t1,
        sessionId: sid,
        status: "completed",
      });
      assert.equal(storage.getSessionHeader("ses_missing"), undefined);
      assert.equal(storage.getTurnHeader("trn_missing"), undefined);

      // Filter by turnId first, then apply tail=2 (must not include T2 or session.closed).
      const t1Tail2 = storage.getMilestones(sid, { turnId: t1, tail: 2 });
      assert.equal(t1Tail2.length, 2);
      assert.equal(
        t1Tail2.every((m) => m.turnId === t1),
        true,
      );
      assert.deepStrictEqual(
        t1Tail2.map((m) => m.kind),
        ["message.completed", "turn.status_changed"],
      );
      assert.ok(t1Tail2[0]!.sequence < t1Tail2[1]!.sequence);

      // afterSeq + turnId resumes cleanly across gaps left by T1 and session milestones.
      const t2AfterT1 = storage.getMilestones(sid, {
        turnId: t2,
        afterSeq: t1Tail2[1]!.sequence,
      });
      assert.deepStrictEqual(
        t2AfterT1.map((m) => m.kind),
        ["turn.accepted", "message.completed", "turn.status_changed"],
      );
      assert.ok(
        t2AfterT1[0]!.sequence > t1Tail2[1]!.sequence &&
          t2AfterT1.every((m) => m.turnId === t2),
      );

      // Out-of-range tail / afterSeq must throw RangeError instead of silently passing invalid values.
      assert.throws(() => storage.getMilestones(sid, { tail: 0 }), RangeError);
      assert.throws(
        () => storage.getMilestones(sid, { tail: 1_000_001 }),
        RangeError,
      );
      assert.throws(
        () => storage.getMilestones(sid, { afterSeq: -1 }),
        RangeError,
      );
      assert.throws(
        () => storage.getMilestones(sid, { afterSeq: 1e21 }),
        RangeError,
      );

      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
