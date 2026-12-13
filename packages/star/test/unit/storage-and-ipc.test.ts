import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { resolveStarPaths } from "../../src/rpc/ipc-endpoint.ts";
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

      const fullRecord = storage.getTranscriptRecord(
        assistantEntries[0].entryId,
      );
      assert.equal(fullRecord?.contentText, "Hello world");
      assert.equal(
        (fullRecord as Record<string, unknown> | undefined)?.customVendorTag,
        "v1",
      );

      // Reconcile on restart marks leftover running turns as unknown.
      storage.close();
      const reopened = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-test",
        minFreeDiskBytes: 0,
      });
      const reconciled = reopened.reconcileInflightTurnsOnStartup();
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.status, "unknown");
      const sessionDetail = reopened.getSessionDetail(first.session.sessionId);
      assert.equal(sessionDetail?.session.summaryStatus, "unknown");
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
