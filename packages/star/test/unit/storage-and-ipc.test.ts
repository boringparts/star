import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  ensurePersistedNodeId,
  generateDefaultNodeId,
  readNodeConfig,
  validateNodeNameEnv,
} from "../../src/shared/node-config.ts";
import {
  resolveCanonicalPathWithoutCreate,
  resolveStarPaths,
} from "../../src/shared/paths.ts";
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

  void it("resolves canonical state paths across dangling symlinks without disk creation, stabilizes owner socket path, and validates/persists node identity", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-paths-cfg-"));
    try {
      const realTarget = path.join(dir, "real-state");
      const danglingLink = path.join(dir, "link-state");
      symlinkSync(realTarget, danglingLink);

      // Must resolve dangling symlink to canonical target WITHOUT creating realTarget.
      const resolvedNoCreate = resolveCanonicalPathWithoutCreate(danglingLink);
      assert.equal(
        resolvedNoCreate,
        resolveCanonicalPathWithoutCreate(realTarget),
      );
      assert.equal(existsSync(realTarget), false);

      const viaLinkA = resolveStarPaths(
        {
          STAR_STATE_DIR: danglingLink,
          STAR_SOCKET_PATH: "/tmp/sock-a.sock",
          TMPDIR: path.join(dir, "tmp-a"),
        },
        "/home/tester",
        "linux",
        1000,
      );
      const viaRealB = resolveStarPaths(
        {
          STAR_STATE_DIR: realTarget,
          STAR_SOCKET_PATH: "/tmp/sock-b.sock",
          TMPDIR: path.join(dir, "tmp-b"),
        },
        "/home/tester",
        "linux",
        1000,
      );
      assert.equal(
        viaLinkA.stateDirRealpathHash,
        viaRealB.stateDirRealpathHash,
      );
      assert.equal(viaLinkA.ownerSocketPath, viaRealB.ownerSocketPath);
      assert.equal(
        viaLinkA.ownerSocketPath,
        `/tmp/star-1000/own-${viaRealB.stateDirRealpathHash.slice(0, 24)}.sock`,
      );
      assert.equal(existsSync(realTarget), false);

      // Default node ID uses sanitized hostname + random short hex (never cwd).
      const id1 = generateDefaultNodeId("My Host!Name.local");
      const id2 = generateDefaultNodeId("My Host!Name.local");
      assert.match(id1, /^My-Host-Name\.local-[0-9a-f]{6}$/u);
      assert.notEqual(id1, id2);
      assert.match(generateDefaultNodeId("..."), /^node-[0-9a-f]{6}$/u);
      assert.ok(generateDefaultNodeId("a".repeat(200)).length <= 128);

      // Validate STAR_NODE_NAME strictly when provided.
      assert.deepStrictEqual(validateNodeNameEnv({}), {
        ok: true,
        nodeName: undefined,
      });
      assert.deepStrictEqual(validateNodeNameEnv({ STAR_NODE_NAME: "" }), {
        ok: true,
        nodeName: undefined,
      });
      assert.equal(validateNodeNameEnv({ STAR_NODE_NAME: "   " }).ok, false);
      assert.equal(
        validateNodeNameEnv({ STAR_NODE_NAME: "bad name" }).ok,
        false,
      );
      assert.equal(validateNodeNameEnv({ STAR_NODE_NAME: ".." }).ok, false);
      assert.deepStrictEqual(
        validateNodeNameEnv({ STAR_NODE_NAME: "node-alpha_1" }),
        {
          ok: true,
          nodeName: "node-alpha_1",
        },
      );

      // Atomic config persistence with 0o600 permissions and immutable nodeId.
      mkdirSync(realTarget, { recursive: true, mode: 0o700 });
      const missingCfg = readNodeConfig(realTarget);
      assert.equal(missingCfg.kind, "missing");

      const persisted = ensurePersistedNodeId(realTarget, "node-alpha");
      assert.equal(persisted.kind, "ok");
      if (persisted.kind === "ok") {
        assert.equal(persisted.config.nodeId, "node-alpha");
        assert.equal(statSync(persisted.configPath).mode & 0o077, 0);
      }

      // Calling ensurePersistedNodeId again never overwrites existing nodeId.
      const kept = ensurePersistedNodeId(realTarget, "node-beta");
      assert.equal(kept.kind, "ok");
      if (kept.kind === "ok") {
        assert.equal(kept.config.nodeId, "node-alpha");
      }

      // Corrupt config.json is detected and never overwritten.
      writeFileSync(
        path.join(realTarget, "config.json"),
        "{broken json",
        "utf8",
      );
      const corrupt = readNodeConfig(realTarget);
      assert.equal(corrupt.kind, "corrupt");
      const afterCorrupt = ensurePersistedNodeId(realTarget, "node-gamma");
      assert.equal(afterCorrupt.kind, "corrupt");

      // StarStorage reports whether node_id was already initialized prior to open.
      const dbPath = path.join(realTarget, "star.sqlite");
      const s1 = new StarStorage({
        dbPath,
        stateDir: realTarget,
        nodeId: "node-alpha",
      });
      assert.equal(s1.wasNodeInitializedBeforeOpen, false);
      assert.equal(s1.nodeId, "node-alpha");
      assert.deepStrictEqual(s1.getDaemonRuntimeCounts(), {
        openSessionsCount: 0,
        activeTurnsCount: 0,
        unknownTurnsCount: 0,
        stopBlockers: [],
      });
      s1.close();

      const s2 = new StarStorage({
        dbPath,
        stateDir: realTarget,
        nodeId: "node-beta",
      });
      assert.equal(s2.wasNodeInitializedBeforeOpen, true);
      assert.equal(s2.nodeId, "node-alpha");
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
