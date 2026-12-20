import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { canonicalSha256, portableExportRecordSchema } from "@star/protocol";

import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import {
  ensureNodeIdentityAnchor,
  ensurePersistedNodeId,
  generateDefaultNodeId,
  parseIngestTokenFromStdin,
  persistedNodeConfigSchema,
  readNodeConfig,
  readNodeIdentityAnchor,
  readPersistedDiagnosticsSnapshot,
  validateNodeNameEnv,
  writeNodeConfigAtomic,
  writePersistedDiagnosticsSnapshotAtomic,
} from "../../src/shared/node-config.ts";
import {
  canonicalizePath,
  ensureCanonicalDirectory,
  resolveCanonicalPathWithoutCreate,
  resolveStarPaths,
} from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { sanitizeIsolatedBaseEnv } from "../support/codex-test-env.ts";

function killGroupBestEffort(pid: number | undefined): void {
  if (pid === undefined || pid <= 0) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

async function waitPidGone(pid: number): Promise<void> {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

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

  void it("strips host STAR_WORKTREES_DIR, STAR_STATE_DIR, STAR_SOCKET_PATH, and STAR_HUB_* in sanitizeIsolatedBaseEnv and buildManagedHarnessEnv", () => {
    const cleaned = sanitizeIsolatedBaseEnv({
      PATH: "/usr/bin",
      STAR_WORKTREES_DIR: "/host/leaked-worktrees",
      STAR_STATE_DIR: "/host/leaked-state",
      STAR_SOCKET_PATH: "/host/leaked.sock",
      STAR_HUB_INGEST_URL: "http://host-hub-ingest.local",
      STAR_HUB_INGEST_TOKEN: "tok-ingest",
      STAR_HUB_READ_URL: "http://host-hub-read.local",
      STAR_HUB_READ_TOKEN: "tok-read",
      STAR_HUB_URL: "http://host-hub.local",
      STAR_MANAGED: "1",
      STAR_FAKE_ACP_CONFIG: "/host/fake.json",
    });
    assert.equal(cleaned.PATH, "/usr/bin");
    assert.equal(cleaned.STAR_WORKTREES_DIR, undefined);
    assert.equal(cleaned.STAR_STATE_DIR, undefined);
    assert.equal(cleaned.STAR_SOCKET_PATH, undefined);
    assert.equal(cleaned.STAR_HUB_INGEST_URL, undefined);
    assert.equal(cleaned.STAR_HUB_INGEST_TOKEN, undefined);
    assert.equal(cleaned.STAR_HUB_READ_URL, undefined);
    assert.equal(cleaned.STAR_HUB_READ_TOKEN, undefined);
    assert.equal(cleaned.STAR_HUB_URL, undefined);
    assert.equal(cleaned.STAR_MANAGED, undefined);
    assert.equal(cleaned.STAR_FAKE_ACP_CONFIG, undefined);

    const managedEnv = buildManagedHarnessEnv({
      PATH: "/usr/bin",
      STAR_HUB_INGEST_URL: "http://hub-a.local",
      STAR_HUB_INGEST_TOKEN: "tok-ingest-secret",
      STAR_HUB_READ_URL: "http://hub-b.local",
      STAR_HUB_READ_TOKEN: "tok-read-secret",
      STAR_HUB_EXTRA: "extra-secret",
      CODEX_THREAD_ID: "parent-thread",
    });
    assert.equal(managedEnv.PATH, "/usr/bin");
    assert.equal(managedEnv.STAR_MANAGED, "1");
    assert.equal(managedEnv.STAR_HUB_INGEST_URL, undefined);
    assert.equal(managedEnv.STAR_HUB_INGEST_TOKEN, undefined);
    assert.equal(managedEnv.STAR_HUB_READ_URL, undefined);
    assert.equal(managedEnv.STAR_HUB_READ_TOKEN, undefined);
    assert.equal(managedEnv.STAR_HUB_EXTRA, undefined);
    assert.equal(managedEnv.CODEX_THREAD_ID, undefined);

    const withOverrides = sanitizeIsolatedBaseEnv(
      {
        STAR_WORKTREES_DIR: "/host/leaked-worktrees",
        STAR_STATE_DIR: "/host/leaked-state",
        STAR_SOCKET_PATH: "/host/leaked.sock",
      },
      {
        STAR_WORKTREES_DIR: "/override/worktrees",
        STAR_STATE_DIR: "/override/state",
        STAR_SOCKET_PATH: "/override/d.sock",
      },
    );
    assert.equal(withOverrides.STAR_WORKTREES_DIR, "/override/worktrees");
    assert.equal(withOverrides.STAR_STATE_DIR, "/override/state");
    assert.equal(withOverrides.STAR_SOCKET_PATH, "/override/d.sock");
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
      const beforeFoldTx = storage.listTranscriptPage({
        scope: "session",
        sessionId: first.session.sessionId,
      });
      assert.equal(beforeFoldTx.ok, true);
      if (!beforeFoldTx.ok) throw new Error("Expected transcript page");
      assert.equal(
        new Set(
          beforeFoldTx.page.items
            .map((i) => i.contentBlobHash)
            .filter((h) => h !== undefined),
        ).size,
        3,
      );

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

      const tx = storage.listTranscriptPage({
        scope: "session",
        sessionId: first.session.sessionId,
      });
      assert.equal(tx.ok, true);
      if (!tx.ok) throw new Error("Expected transcript page");
      const assistantEntries = tx.page.items.filter(
        (item) => item.kind === "assistant_message",
      );
      assert.equal(assistantEntries.length, 1);
      assert.equal(assistantEntries[0]?.role, "final");
      assert.equal(
        new Set(
          tx.page.items
            .map((i) => i.contentBlobHash)
            .filter((h) => h !== undefined),
        ).size,
        2,
      );
      const expectedFoldedBlobBytes =
        Buffer.byteLength("hello", "utf8") +
        Buffer.byteLength("Hello world", "utf8");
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

        const sessionStatus = reopened.getSessionStatus(
          first.session.sessionId,
        );
        assert.equal(sessionStatus?.session.summaryStatus, "unknown");
        const deadStatus = reopened.getSessionStatus(
          deadSession.session.sessionId,
        );
        assert.equal(deadStatus?.session.summaryStatus, "lost");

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

      // Regression: symlinked intermediate parent + relative dangling leaf symlink
      const realParent = path.join(dir, "a", "b", "real-parent");
      mkdirSync(realParent, { recursive: true });
      const aliasParent = path.join(dir, "alias-parent");
      symlinkSync(realParent, aliasParent);

      const expectedSharedState = resolveCanonicalPathWithoutCreate(
        path.join(dir, "a", "b", "shared-state"),
      );
      const wrongSharedState = path.join(dir, "shared-state");
      const leafLink = path.join(realParent, "state-link");
      symlinkSync("../shared-state", leafLink);

      const viaAliasParent = path.join(aliasParent, "state-link");
      const viaRealParent = path.join(realParent, "state-link");

      assert.equal(
        resolveCanonicalPathWithoutCreate(viaAliasParent),
        expectedSharedState,
      );
      assert.equal(
        resolveCanonicalPathWithoutCreate(viaRealParent),
        expectedSharedState,
      );
      assert.equal(canonicalizePath(viaAliasParent), expectedSharedState);
      assert.equal(
        resolveCanonicalPathWithoutCreate(
          `${aliasParent}${path.sep}..${path.sep}shared-state`,
        ),
        expectedSharedState,
      );

      // ELOOP protection: symlink cycles must throw in resolveCanonicalPathWithoutCreate.
      const loopA = path.join(dir, "loop-a");
      const loopB = path.join(dir, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      assert.throws(
        () => resolveCanonicalPathWithoutCreate(loopA),
        /symbolic links/iu,
      );
      assert.throws(
        () => resolveCanonicalPathWithoutCreate(path.join(loopA, "leaf")),
        /symbolic links/iu,
      );

      const aliasPaths = resolveStarPaths(
        { STAR_STATE_DIR: viaAliasParent },
        "/home/tester",
        "linux",
        1000,
      );
      const realPaths = resolveStarPaths(
        { STAR_STATE_DIR: viaRealParent },
        "/home/tester",
        "linux",
        1000,
      );
      assert.equal(aliasPaths.stateDirRealpath, expectedSharedState);
      assert.equal(aliasPaths.stateDirRealpath, realPaths.stateDirRealpath);
      assert.equal(aliasPaths.ownerSocketPath, realPaths.ownerSocketPath);
      assert.equal(existsSync(expectedSharedState), false);
      assert.equal(existsSync(wrongSharedState), false);

      const ensured = ensureCanonicalDirectory(viaAliasParent, 0o700);
      assert.equal(ensured, expectedSharedState);
      assert.equal(existsSync(expectedSharedState), true);
      assert.equal(existsSync(viaAliasParent), true);
      assert.equal(existsSync(wrongSharedState), false);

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

      // Atomic node-identity.json anchor persistence with 0o600 permissions and passive read.
      const uninitDir = path.join(dir, "uninit-anchor");
      assert.equal(readNodeIdentityAnchor(uninitDir).kind, "missing");
      assert.equal(existsSync(uninitDir), false);

      const anchored = ensureNodeIdentityAnchor(realTarget, "node-alpha");
      assert.equal(anchored.kind, "ok");
      if (anchored.kind === "ok") {
        assert.equal(anchored.identity.nodeId, "node-alpha");
        assert.equal(statSync(anchored.anchorPath).mode & 0o077, 0);
      }
      const anchorConflict = ensureNodeIdentityAnchor(realTarget, "node-beta");
      assert.equal(anchorConflict.kind, "corrupt");
      const anchorReRead = readNodeIdentityAnchor(realTarget);
      assert.equal(anchorReRead.kind, "ok");
      if (anchorReRead.kind === "ok") {
        assert.equal(anchorReRead.identity.nodeId, "node-alpha");
      }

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

      // Calling ensurePersistedNodeId with a conflicting nodeId flags conflict without overwriting disk config.json.
      const kept = ensurePersistedNodeId(realTarget, "node-beta");
      assert.equal(kept.kind, "corrupt");
      if (kept.kind === "corrupt") {
        assert.match(kept.error, /node-alpha/u);
        assert.match(kept.error, /node-beta/u);
      }
      const persistedAfterConflict = readNodeConfig(realTarget);
      assert.equal(persistedAfterConflict.kind, "ok");
      if (persistedAfterConflict.kind === "ok") {
        assert.equal(persistedAfterConflict.config.nodeId, "node-alpha");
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

      // Corrupt JSON near ingestToken must never leak raw V8 SyntaxError context fragments.
      const bareSyntaxSecret = "TOP_SECRET_BARE_SYNTAX_4411";
      writeFileSync(
        path.join(realTarget, "config.json"),
        `{"schemaVersion":2,"defaultHubUrl":null,"hubs":{"http://127.0.0.1:4310":{"ingestToken":${bareSyntaxSecret},"updatedAt":"2026-01-01T00:00:00.000Z"}},"updatedAt":"2026-01-01T00:00:00.000Z"}`,
        "utf8",
      );
      const bareSyntaxCorrupt = readNodeConfig(realTarget);
      assert.equal(bareSyntaxCorrupt.kind, "corrupt");
      if (bareSyntaxCorrupt.kind === "corrupt") {
        assert.equal(bareSyntaxCorrupt.corruptReason, "invalid_json");
        assert.equal(bareSyntaxCorrupt.error.includes(bareSyntaxSecret), false);
        assert.equal(bareSyntaxCorrupt.error.includes("TOP_SECRET"), false);
        assert.equal(bareSyntaxCorrupt.error.includes('"estToken"'), false);
      }

      // Invalid hubs URL keys with embedded credentials or query tokens must be redacted in schema paths and errors.
      const embeddedPass = "EMBEDDED_SECRET_7766";
      const querySecret = "QUERY_SECRET_8899";
      const badHubInputs = [
        {
          url: `http://admin:${embeddedPass}@127.0.0.1:4310`,
          secret: embeddedPass,
          ingestToken: "tok_val_1",
        },
        {
          url: `http://127.0.0.1:4310?token=${querySecret}`,
          secret: querySecret,
          ingestToken: "tok_val_2",
        },
        {
          url: `http://admin:${embeddedPass}@127.0.0.1:4310`,
          secret: embeddedPass,
          ingestToken: "",
        },
      ] as const;
      for (const badCase of badHubInputs) {
        const candidateCfg = {
          schemaVersion: 2,
          defaultHubUrl: null,
          hubs: {
            [badCase.url]: {
              ingestToken: badCase.ingestToken,
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        const schemaCheck = persistedNodeConfigSchema.safeParse(candidateCfg);
        assert.equal(schemaCheck.success, false);
        if (!schemaCheck.success && badCase.ingestToken.length > 0) {
          assert.equal(
            schemaCheck.error.issues.some((i) => i.path.includes(badCase.url)),
            false,
          );
        }
        writeFileSync(
          path.join(realTarget, "config.json"),
          JSON.stringify(candidateCfg, null, 2),
          "utf8",
        );
        const badHubCorrupt = readNodeConfig(realTarget);
        assert.equal(badHubCorrupt.kind, "corrupt");
        if (badHubCorrupt.kind === "corrupt") {
          assert.equal(badHubCorrupt.corruptReason, "invalid_schema");
          assert.match(badHubCorrupt.error, /hubs\[<invalid-url>\]/u);
          assert.equal(badHubCorrupt.error.includes(badCase.secret), false);
          assert.equal(badHubCorrupt.error.includes(badCase.url), false);
        }
      }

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

  void it("migrates legacy v1 turns, tracks daemon ownership and start ticks, reconciles existing unknown turns, prevents PID reuse, and keeps re-verification idempotent", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-storage-v1-"));
    const liveProcessesToCleanup: number[] = [];

    try {
      const dbPath = path.join(dir, "legacy-v1.sqlite");
      const now = new Date().toISOString();
      const deadRun = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      assert.ok(deadRun.pid !== undefined && deadRun.pid > 0);

      const legacyLive = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        { detached: true, stdio: "ignore" },
      );
      assert.ok(legacyLive.pid !== undefined && legacyLive.pid > 0);
      liveProcessesToCleanup.push(legacyLive.pid);

      // Build an exact v1 SQLite database without turn ownership and recovery columns.
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec(`
        CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          lifecycle TEXT NOT NULL,
          harness TEXT NOT NULL,
          model TEXT NOT NULL,
          effort TEXT,
          effort_selection TEXT NOT NULL,
          observed_harness_version TEXT,
          observed_provider TEXT,
          observed_model TEXT,
          observed_effort TEXT,
          observed_native_session_id TEXT,
          workspace_mode TEXT NOT NULL,
          requested_cwd TEXT NOT NULL,
          effective_cwd TEXT NOT NULL,
          repo_root TEXT,
          repo_relative_cwd TEXT,
          worktree_path TEXT,
          base_commit TEXT,
          head_commit TEXT,
          dirty_json TEXT,
          keep_worktree INTEGER NOT NULL,
          worktree_retained INTEGER NOT NULL,
          preserved_git_ref TEXT,
          archive_mode TEXT NOT NULL,
          archive_hub_url TEXT,
          native_context_recoverable INTEGER NOT NULL,
          turn_seq_counter INTEGER NOT NULL DEFAULT 0,
          transcript_seq_counter INTEGER NOT NULL DEFAULT 0,
          milestone_seq_counter INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          closed_at TEXT
        ) STRICT;
        CREATE TABLE turns (
          turn_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id),
          turn_seq INTEGER NOT NULL,
          status TEXT NOT NULL,
          requested_harness TEXT NOT NULL,
          requested_model TEXT NOT NULL,
          requested_effort TEXT,
          effort_selection TEXT NOT NULL,
          observed_harness_version TEXT,
          observed_provider TEXT,
          observed_model TEXT,
          observed_effort TEXT,
          observed_native_session_id TEXT,
          target_divergence_json TEXT,
          prompt_blob_hash TEXT,
          result_blob_hash TEXT,
          error_json TEXT,
          has_transcript_gap INTEGER NOT NULL DEFAULT 0,
          worker_pid INTEGER,
          worker_pgid INTEGER,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          UNIQUE(session_id, turn_seq)
        ) STRICT;
        CREATE TABLE transcript_entries (
          entry_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id),
          sequence INTEGER NOT NULL,
          turn_id TEXT,
          observed_at TEXT NOT NULL,
          source TEXT NOT NULL,
          harness TEXT,
          harness_version TEXT,
          kind TEXT NOT NULL,
          native_type TEXT,
          native_item_id TEXT,
          tool_call_id TEXT,
          parent_tool_call_id TEXT,
          role TEXT NOT NULL,
          blob_hash TEXT,
          replaces_entry_ids_json TEXT,
          byte_length INTEGER NOT NULL,
          completeness TEXT NOT NULL,
          omitted_bytes INTEGER,
          summary TEXT,
          attachment_id TEXT,
          native_payload_json TEXT,
          extra_json TEXT,
          outbox_locked INTEGER NOT NULL DEFAULT 0,
          hub_confirmed INTEGER NOT NULL DEFAULT 0,
          UNIQUE(session_id, sequence)
        ) STRICT;
        CREATE TABLE milestones (
          milestone_id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL REFERENCES sessions(session_id),
          sequence INTEGER NOT NULL,
          turn_id TEXT,
          kind TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          summary TEXT NOT NULL,
          byte_length INTEGER,
          duration_ms INTEGER,
          completeness TEXT,
          turn_status TEXT,
          tool_call_id TEXT,
          tool_name TEXT,
          error_code TEXT,
          UNIQUE(session_id, sequence)
        ) STRICT;
      `);
      rawDb
        .prepare(
          "INSERT INTO node_meta (key, value) VALUES ('storage_generation', '2'), ('schema_version', '2'), ('node_id', 'v1-node')",
        )
        .run();

      const insertLegacySession = (sid: string, recoverable = 0) => {
        rawDb
          .prepare(
            `INSERT INTO sessions (
              session_id, node_id, lifecycle, harness, model, effort_selection,
              workspace_mode, requested_cwd, effective_cwd, keep_worktree,
              worktree_retained, archive_mode, native_context_recoverable,
              turn_seq_counter, transcript_seq_counter, milestone_seq_counter,
              created_at, updated_at
            ) VALUES (?, 'v1-node', 'open', 'mcode', 'acme/m1', 'harness_default', 'inherit', ?, ?, 0, 0, 'local_only', ?, 1, 1, 1, ?, ?)`,
          )
          .run(sid, dir, dir, recoverable, now, now);
      };

      // 1) Legacy unknown turn whose worker PID+PGID exited -> must converge to lost on startup!
      insertLegacySession("ses_v1_unk_dead", 0);
      rawDb
        .prepare(
          `INSERT INTO turns (
            turn_id, session_id, turn_seq, status, requested_harness, requested_model,
            effort_selection, has_transcript_gap, worker_pid, worker_pgid, started_at
          ) VALUES ('trn_v1_unk_dead', 'ses_v1_unk_dead', 1, 'unknown', 'mcode', 'acme/m1', 'harness_default', 1, ?, ?, ?)`,
        )
        .run(deadRun.pid, deadRun.pid, now);
      rawDb
        .prepare(
          `INSERT INTO transcript_entries (
            entry_id, session_id, sequence, turn_id, observed_at, source, kind, role, byte_length, completeness, summary
          ) VALUES ('ent_v1_gap', 'ses_v1_unk_dead', 1, 'trn_v1_unk_dead', ?, 'star', 'gap', 'gap', 0, 'missing_gap', 'prior gap')`,
        )
        .run(now);
      rawDb
        .prepare(
          `INSERT INTO milestones (
            milestone_id, session_id, sequence, turn_id, kind, observed_at, summary, turn_status
          ) VALUES ('mil_v1_unk', 'ses_v1_unk_dead', 1, 'trn_v1_unk_dead', 'turn.status_changed', ?, 'prior unknown', 'unknown')`,
        )
        .run(now);

      // 2) Legacy unknown turn with live PID but NO start ticks (unverified legacy PID) -> stays unknown with reason, zero duplicate gaps/milestones!
      insertLegacySession("ses_v1_unk_unverified", 0);
      rawDb
        .prepare(
          `INSERT INTO turns (
            turn_id, session_id, turn_seq, status, requested_harness, requested_model,
            effort_selection, has_transcript_gap, worker_pid, worker_pgid, started_at
          ) VALUES ('trn_v1_unk_unverified', 'ses_v1_unk_unverified', 1, 'unknown', 'mcode', 'acme/m1', 'harness_default', 1, ?, ?, ?)`,
        )
        .run(legacyLive.pid, legacyLive.pid, now);
      rawDb
        .prepare(
          `INSERT INTO transcript_entries (
            entry_id, session_id, sequence, turn_id, observed_at, source, kind, role, byte_length, completeness, summary
          ) VALUES ('ent_v1_unv_gap', 'ses_v1_unk_unverified', 1, 'trn_v1_unk_unverified', ?, 'star', 'gap', 'gap', 0, 'missing_gap', 'prior gap')`,
        )
        .run(now);
      rawDb
        .prepare(
          `INSERT INTO milestones (
            milestone_id, session_id, sequence, turn_id, kind, observed_at, summary, turn_status
          ) VALUES ('mil_v1_unv', 'ses_v1_unk_unverified', 1, 'trn_v1_unk_unverified', 'turn.status_changed', ?, 'prior unknown', 'unknown')`,
        )
        .run(now);

      // 3) Legacy running turn with missing worker_pgid on POSIX (worker_pid exited, pgid NULL) -> stays unknown because group cannot be confirmed stopped.
      insertLegacySession("ses_v1_no_pgid", 0);
      rawDb
        .prepare(
          `INSERT INTO turns (
            turn_id, session_id, turn_seq, status, requested_harness, requested_model,
            effort_selection, has_transcript_gap, worker_pid, worker_pgid, started_at
          ) VALUES ('trn_v1_no_pgid', 'ses_v1_no_pgid', 1, 'running', 'mcode', 'acme/m1', 'harness_default', 0, ?, NULL, ?)`,
        )
        .run(deadRun.pid, now);
      rawDb.close();

      // Open StarStorage -> idempotent migration + reconcileInflightTurnsOnStartup covers running, stopping, AND unknown!
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "v1-node",
        daemonInstanceId: "dmn_migrated_1",
        minFreeDiskBytes: 0,
      });

      const reconciled = storage.reconcileInflightTurnsOnStartup();
      const reconciledMap = new Map(reconciled.map((t) => [t.turnId, t]));
      assert.equal(reconciledMap.get("trn_v1_unk_dead")?.status, "lost");
      assert.equal(reconciledMap.get("trn_v1_no_pgid")?.status, "unknown");
      // Existing unknown -> unknown must NOT emit duplicate changes, gaps, or milestones.
      assert.equal(reconciledMap.has("trn_v1_unk_unverified"), false);
      assert.equal(storage.getTurn("trn_v1_unk_unverified")?.status, "unknown");

      const deadOwnership = storage.getTurnOwnership("trn_v1_unk_dead");
      assert.equal(deadOwnership?.ownerDaemonInstanceId, undefined);
      assert.equal(deadOwnership?.dispatchState, "confirmed");
      const deadTx = storage.listTranscriptPage({
        scope: "session",
        sessionId: "ses_v1_unk_dead",
      });
      assert.equal(deadTx.ok, true);
      assert.equal(
        deadTx.ok
          ? deadTx.page.items.filter((i) => i.kind === "gap").length
          : -1,
        1,
      );

      const unvOwnership = storage.getTurnOwnership("trn_v1_unk_unverified");
      assert.equal(unvOwnership?.ownerDaemonInstanceId, undefined);
      assert.equal(unvOwnership?.unknownReason, "daemon_restarted");
      assert.match(
        unvOwnership?.unknownDetail ?? "",
        /start time|legacy|verified/iu,
      );
      const unvTx1 = storage.listTranscriptPage({
        scope: "session",
        sessionId: "ses_v1_unk_unverified",
      });
      assert.equal(unvTx1.ok, true);
      assert.equal(
        unvTx1.ok
          ? unvTx1.page.items.filter((i) => i.kind === "gap").length
          : -1,
        1,
      );
      assert.equal(
        storage.getMilestones("ses_v1_unk_unverified", {}).length,
        1,
      );

      // Re-running reverifyTurn repeatedly on unchanged unknown or terminal lost is strictly idempotent.
      const reverifyUnv = storage.reverifyTurn("trn_v1_unk_unverified");
      assert.equal(reverifyUnv?.changed, false);
      assert.equal(reverifyUnv?.turn.status, "unknown");
      const unvTx2 = storage.listTranscriptPage({
        scope: "session",
        sessionId: "ses_v1_unk_unverified",
      });
      assert.equal(unvTx2.ok, true);
      assert.equal(
        unvTx2.ok
          ? unvTx2.page.items.filter((i) => i.kind === "gap").length
          : -1,
        1,
      );
      assert.equal(
        storage.getMilestones("ses_v1_unk_unverified", {}).length,
        1,
      );

      const reverifyDead = storage.reverifyTurn("trn_v1_unk_dead");
      assert.equal(reverifyDead?.changed, false);
      assert.equal(reverifyDead?.turn.status, "lost");

      // New turns record daemonInstanceId, dispatchState, nativeTurnId, and workerStartTicks;
      // PID reuse (startTicks mismatch) must converge to lost instead of thinking the worker is alive!
      const reusedProc = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        { detached: true, stdio: "ignore" },
      );
      assert.ok(reusedProc.pid !== undefined && reusedProc.pid > 0);
      liveProcessesToCleanup.push(reusedProc.pid);

      const reuseSession = storage.acceptInvoke({
        requestHash: "hash-reuse",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "reuse-check",
        archiveMode: "local_only",
      });
      assert.equal(reuseSession.kind, "accepted");
      if (reuseSession.kind !== "accepted") return;

      const initialOwnership = storage.getTurnOwnership(
        reuseSession.turn.turnId,
      );
      assert.equal(initialOwnership?.ownerDaemonInstanceId, "dmn_migrated_1");
      assert.equal(initialOwnership?.dispatchState, "dispatching");

      storage.markTurnDispatchConfirmed(
        reuseSession.turn.turnId,
        "codex_turn_1",
      );
      storage.attachTurnWorkerProcess(
        reuseSession.turn.turnId,
        reusedProc.pid,
        reusedProc.pid,
        { startTicks: 1 },
      );

      const confirmedOwnership = storage.getTurnOwnership(
        reuseSession.turn.turnId,
      );
      assert.equal(confirmedOwnership?.dispatchState, "confirmed");
      assert.equal(confirmedOwnership?.nativeTurnId, "codex_turn_1");
      assert.equal(confirmedOwnership?.workerStartTicks, 1);

      storage.close();
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "v1-node",
        daemonInstanceId: "dmn_migrated_2",
        minFreeDiskBytes: 0,
      });
      const afterReuseStartup = storage2.reconcileInflightTurnsOnStartup();
      const reuseTurnAfter = afterReuseStartup.find(
        (t) => t.turnId === reuseSession.turn.turnId,
      );
      assert.equal(reuseTurnAfter?.status, "lost");
      assert.equal(
        storage2.getTurnOwnership(reuseSession.turn.turnId)
          ?.ownerDaemonInstanceId,
        "dmn_migrated_1",
      );

      // Now test real worker surviving startup -> unknown, then exiting -> reverifyTurn converges unknown -> lost!
      const workerChild = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        { detached: true, stdio: "ignore" },
      );
      assert.ok(workerChild.pid !== undefined && workerChild.pid > 0);
      liveProcessesToCleanup.push(workerChild.pid);

      const twoStep = storage2.acceptInvoke({
        requestHash: "hash-twostep",
        requestedTarget: { harness: "mcode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "two-step",
        archiveMode: "local_only",
      });
      assert.equal(twoStep.kind, "accepted");
      if (twoStep.kind !== "accepted") return;

      storage2.attachTurnWorkerProcess(
        twoStep.turn.turnId,
        workerChild.pid,
        workerChild.pid,
      );
      const attachedOwnership = storage2.getTurnOwnership(twoStep.turn.turnId);
      assert.ok(
        attachedOwnership?.workerStartTicks !== undefined &&
          attachedOwnership.workerStartTicks > 0,
      );
      assert.ok(attachedOwnership.workerStartedAt !== undefined);

      // Daemon 2 crashes -> Daemon 3 starts up while worker is alive -> unknown
      storage2.close();
      const storage3 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "v1-node",
        daemonInstanceId: "dmn_migrated_3",
        minFreeDiskBytes: 0,
      });
      const step1 = storage3.reconcileInflightTurnsOnStartup();
      assert.equal(
        step1.find((t) => t.turnId === twoStep.turn.turnId)?.status,
        "unknown",
      );
      assert.match(
        storage3.getTurnOwnership(twoStep.turn.turnId)?.unknownDetail ?? "",
        /still running/iu,
      );

      // Missing worker_pid on unknown turn keeps unknown with explicit explanation.
      const nullPidSes = storage3.acceptInvoke({
        requestHash: "hash-null-pid",
        requestedTarget: { harness: "mcode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "null-pid",
        archiveMode: "local_only",
      });
      assert.equal(nullPidSes.kind, "accepted");
      if (nullPidSes.kind !== "accepted") return;
      storage3.reconcileInflightTurnsOnStartup();
      assert.equal(storage3.getTurn(nullPidSes.turn.turnId)?.status, "unknown");
      assert.match(
        storage3.getTurnOwnership(nullPidSes.turn.turnId)?.unknownDetail ?? "",
        /not recorded|Worker process ID/iu,
      );
      assert.equal(
        storage3.reverifyTurn(nullPidSes.turn.turnId)?.changed,
        false,
      );

      // Worker leader exited, but child tool in same process group (-pgid) survives -> stays unknown until child exits!
      const groupLeader = spawn(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
           process.stdout.write(String(c.pid) + "\\n");
           process.exit(0);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      assert.ok(groupLeader.pid !== undefined && groupLeader.pid > 0);
      liveProcessesToCleanup.push(groupLeader.pid);
      let grandchildPid = 0;
      await new Promise<void>((resolve, reject) => {
        let out = "";
        groupLeader.stdout.setEncoding("utf8");
        groupLeader.stdout.on("data", (chunk: string) => {
          out += chunk;
          const parsed = Number.parseInt(out.trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            grandchildPid = parsed;
            resolve();
          }
        });
        groupLeader.once("error", reject);
      });
      await waitPidGone(groupLeader.pid);

      const groupSes = storage3.acceptInvoke({
        requestHash: "hash-group-alive",
        requestedTarget: { harness: "mcode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "group-alive",
        archiveMode: "local_only",
      });
      assert.equal(groupSes.kind, "accepted");
      if (groupSes.kind !== "accepted") return;
      storage3.attachTurnWorkerProcess(
        groupSes.turn.turnId,
        groupLeader.pid,
        groupLeader.pid,
        { startTicks: 1 },
      );
      storage3.reconcileInflightTurnsOnStartup();
      assert.equal(storage3.getTurn(groupSes.turn.turnId)?.status, "unknown");
      assert.match(
        storage3.getTurnOwnership(groupSes.turn.turnId)?.unknownDetail ?? "",
        /process group/iu,
      );
      assert.equal(storage3.reverifyTurn(groupSes.turn.turnId)?.changed, false);

      // Now grandchild tool exits -> reverifyTurn converges unknown -> lost!
      killGroupBestEffort(groupLeader.pid);
      await waitPidGone(grandchildPid);
      const groupSettled = storage3.reverifyTurn(groupSes.turn.turnId);
      assert.equal(groupSettled?.changed, true);
      assert.equal(groupSettled?.turn.status, "lost");

      // Repeated reverify while worker alive -> no change, no duplicate gap/milestone
      const stillAlive = storage3.reverifyTurn(twoStep.turn.turnId);
      assert.equal(stillAlive?.changed, false);
      assert.equal(stillAlive?.turn.status, "unknown");
      const aliveTx = storage3.listTranscriptPage({
        scope: "session",
        sessionId: twoStep.session.sessionId,
      });
      assert.equal(aliveTx.ok, true);
      assert.equal(
        aliveTx.ok
          ? aliveTx.page.items.filter((i) => i.kind === "gap").length
          : -1,
        1,
      );

      // Worker exits on its own -> reverifyTurn converges unknown -> lost!
      killGroupBestEffort(workerChild.pid);
      await waitPidGone(workerChild.pid);
      const converged = storage3.reverifyTurn(twoStep.turn.turnId);
      assert.equal(converged?.changed, true);
      assert.equal(converged?.turn.status, "lost");
      const convergedTx = storage3.listTranscriptPage({
        scope: "session",
        sessionId: twoStep.session.sessionId,
      });
      assert.equal(convergedTx.ok, true);
      assert.equal(
        convergedTx.ok
          ? convergedTx.page.items.filter((i) => i.kind === "gap").length
          : -1,
        1,
      );
      // Terminal state stays lost forever
      const afterConverged = storage3.reverifyTurn(twoStep.turn.turnId);
      assert.equal(afterConverged?.changed, false);
      assert.equal(afterConverged?.turn.status, "lost");

      // Live worker process or live process group must block even an explicit recoveredOutcome from settling early.
      const guardWorker = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 10000)"],
        { detached: true, stdio: "ignore" },
      );
      assert.ok(guardWorker.pid !== undefined && guardWorker.pid > 0);
      liveProcessesToCleanup.push(guardWorker.pid);

      const guardSes = storage3.acceptInvoke({
        requestHash: "hash-live-guard",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "live-guard",
        archiveMode: "local_only",
      });
      assert.equal(guardSes.kind, "accepted");
      if (guardSes.kind !== "accepted") return;

      storage3.attachTurnWorkerProcess(
        guardSes.turn.turnId,
        guardWorker.pid,
        guardWorker.pid,
      );
      const prematureOutcome = {
        status: "completed" as const,
        resultText: "Premature recovered result",
        nativeContextRecoverable: true,
        hasTranscriptGap: true,
      };
      const startupBlocked = storage3.reconcileStartupTurn(
        guardSes.turn.turnId,
        prematureOutcome,
      );
      assert.equal(startupBlocked?.changed, true);
      assert.equal(startupBlocked?.turn.status, "unknown");
      assert.match(
        storage3.getTurnOwnership(guardSes.turn.turnId)?.unknownDetail ?? "",
        /still running/iu,
      );

      const runtimeBlocked = storage3.reverifyTurn(
        guardSes.turn.turnId,
        prematureOutcome,
      );
      assert.equal(runtimeBlocked?.changed, false);
      assert.equal(runtimeBlocked?.turn.status, "unknown");

      // Also verify live process group (`worker_group_alive`) blocks recoveredOutcome even after leader PID exits.
      const guardGroupLeader = spawn(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
           const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
           process.stdout.write(String(c.pid) + "\\n");
           process.exit(0);`,
        ],
        { detached: true, stdio: ["ignore", "pipe", "ignore"] },
      );
      assert.ok(guardGroupLeader.pid !== undefined && guardGroupLeader.pid > 0);
      liveProcessesToCleanup.push(guardGroupLeader.pid);
      let guardGrandchildPid = 0;
      await new Promise<void>((resolve, reject) => {
        let out = "";
        guardGroupLeader.stdout.setEncoding("utf8");
        guardGroupLeader.stdout.on("data", (chunk: string) => {
          out += chunk;
          const parsed = Number.parseInt(out.trim(), 10);
          if (Number.isInteger(parsed) && parsed > 0) {
            guardGrandchildPid = parsed;
            resolve();
          }
        });
        guardGroupLeader.once("error", reject);
      });
      await waitPidGone(guardGroupLeader.pid);

      const groupGuardSes = storage3.acceptInvoke({
        requestHash: "hash-group-guard",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "group-guard",
        archiveMode: "local_only",
      });
      assert.equal(groupGuardSes.kind, "accepted");
      if (groupGuardSes.kind !== "accepted") return;
      storage3.attachTurnWorkerProcess(
        groupGuardSes.turn.turnId,
        guardGroupLeader.pid,
        guardGroupLeader.pid,
        { startTicks: 1 },
      );

      const groupBlocked = storage3.reconcileStartupTurn(
        groupGuardSes.turn.turnId,
        prematureOutcome,
      );
      assert.equal(groupBlocked?.changed, true);
      assert.equal(groupBlocked?.turn.status, "unknown");
      assert.match(
        storage3.getTurnOwnership(groupGuardSes.turn.turnId)?.unknownDetail ??
          "",
        /process group/iu,
      );

      // Once grandchild exits, reverifyTurn accepts recoveredOutcome.
      killGroupBestEffort(guardGroupLeader.pid);
      await waitPidGone(guardGrandchildPid);
      const groupSettledRecovered = storage3.reverifyTurn(
        groupGuardSes.turn.turnId,
        prematureOutcome,
      );
      assert.equal(groupSettledRecovered?.changed, true);
      assert.equal(groupSettledRecovered?.turn.status, "completed");

      // Once main worker exits, reverifyTurn accepts recoveredOutcome too.
      killGroupBestEffort(guardWorker.pid);
      await waitPidGone(guardWorker.pid);
      const workerSettledRecovered = storage3.reverifyTurn(
        guardSes.turn.turnId,
        prematureOutcome,
      );
      assert.equal(workerSettledRecovered?.changed, true);
      assert.equal(workerSettledRecovered?.turn.status, "completed");

      // Direct startup settlement from running -> completed with hasTranscriptGap: true must emit a symmetric gap entry,
      // and a prior commentary assistant_message (role: "final") must NOT suppress recording a distinct final answer.
      const gapAndMsgSes = storage3.acceptInvoke({
        requestHash: "hash-gap-and-msg",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "commentary-then-recover",
        archiveMode: "local_only",
      });
      assert.equal(gapAndMsgSes.kind, "accepted");
      if (gapAndMsgSes.kind !== "accepted") return;

      storage3.attachTurnWorkerProcess(
        gapAndMsgSes.turn.turnId,
        deadRun.pid,
        deadRun.pid,
      );
      storage3.appendTranscriptEntry({
        sessionId: gapAndMsgSes.session.sessionId,
        turnId: gapAndMsgSes.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "Checking repo state before crash...",
        completeness: "complete",
      });

      const directRecovered = storage3.reconcileStartupTurn(
        gapAndMsgSes.turn.turnId,
        {
          status: "completed",
          resultText: "Recovered final answer after commentary",
          nativeContextRecoverable: true,
          hasTranscriptGap: true,
        },
      );
      assert.equal(directRecovered?.changed, true);
      assert.equal(directRecovered?.turn.status, "completed");
      assert.equal(directRecovered?.turn.hasTranscriptGap, true);

      const gapAndMsgStatus = storage3.getSessionStatus(
        gapAndMsgSes.session.sessionId,
      );
      const gapAndMsgTx = storage3.listTranscriptPage({
        scope: "session",
        sessionId: gapAndMsgSes.session.sessionId,
        limit: 1000,
      });
      assert.equal(gapAndMsgTx.ok, true);
      if (!gapAndMsgTx.ok) return;
      assert.equal(gapAndMsgStatus?.transcriptGapsCount, 1);
      assert.equal(
        gapAndMsgTx.page.items.filter((e) => e.kind === "gap").length,
        1,
      );
      const assistantTexts = gapAndMsgTx.page.items
        .filter((e) => e.kind === "assistant_message")
        .map((e) => storage3.getTranscriptRecord(e.entryId)?.contentText);
      assert.deepStrictEqual(assistantTexts, [
        "Checking repo state before crash...",
        "Recovered final answer after commentary",
      ]);

      // Conversely, when the exact same final answer blob was already recorded, recovery must NOT duplicate it.
      const dedupeSes = storage3.acceptInvoke({
        requestHash: "hash-dedupe-same-final",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "dedupe-same-final",
        archiveMode: "local_only",
      });
      assert.equal(dedupeSes.kind, "accepted");
      if (dedupeSes.kind !== "accepted") return;

      storage3.attachTurnWorkerProcess(
        dedupeSes.turn.turnId,
        deadRun.pid,
        deadRun.pid,
      );
      storage3.appendTranscriptEntry({
        sessionId: dedupeSes.session.sessionId,
        turnId: dedupeSes.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "Exact final answer already streamed",
        completeness: "complete",
      });
      storage3.reconcileStartupTurn(dedupeSes.turn.turnId, {
        status: "completed",
        resultText: "Exact final answer already streamed",
        nativeContextRecoverable: true,
        hasTranscriptGap: true,
      });
      const dedupeStatus = storage3.getSessionStatus(
        dedupeSes.session.sessionId,
      );
      const dedupeTx = storage3.listTranscriptPage({
        scope: "session",
        sessionId: dedupeSes.session.sessionId,
        limit: 1000,
      });
      assert.equal(dedupeTx.ok, true);
      if (!dedupeTx.ok) return;
      assert.equal(dedupeStatus?.transcriptGapsCount, 1);
      assert.equal(
        dedupeTx.page.items.filter((e) => e.kind === "assistant_message")
          .length,
        1,
      );

      storage3.close();
    } finally {
      for (const pid of liveProcessesToCleanup) {
        killGroupBestEffort(pid);
      }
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

  void it("validates stdin ingest tokens without echoing secrets and tightens state dir/config permissions on save", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-token-cfg-"));
    try {
      assert.deepStrictEqual(parseIngestTokenFromStdin("tok_secret_1\n"), {
        ok: true,
        token: "tok_secret_1",
      });
      assert.deepStrictEqual(parseIngestTokenFromStdin("tok_secret_2\r\n"), {
        ok: true,
        token: "tok_secret_2",
      });
      assert.deepStrictEqual(parseIngestTokenFromStdin("tok_secret_3"), {
        ok: true,
        token: "tok_secret_3",
      });

      const invalidCases = [
        { input: "", secret: "" },
        { input: "\n", secret: "" },
        { input: "\r\n", secret: "" },
        { input: "   \n", secret: "" },
        { input: "secret_multi\n\n", secret: "secret_multi" },
        { input: "secret_a\nsecret_b\n", secret: "secret_a" },
        { input: "secret_with space", secret: "secret_with" },
        { input: "secret_with\ttab", secret: "secret_with" },
        { input: "secret_with\x00nul", secret: "secret_with" },
        { input: "secret_with\rcr", secret: "secret_with" },
        { input: "secret_with\x7fdel", secret: "secret_with" },
        { input: "secret_with_é_latin1", secret: "secret_with" },
        { input: "secret_with_中文", secret: "secret_with" },
        { input: `${"secret_long_".repeat(400)}tail`, secret: "secret_long_" },
      ];
      for (const tc of invalidCases) {
        const res = parseIngestTokenFromStdin(tc.input);
        assert.equal(
          res.ok,
          false,
          `Expected failure for stdin token case: ${JSON.stringify(tc.input)}`,
        );
        if (!res.ok) {
          assert.equal(res.code, "INVALID_INGEST_TOKEN");
          if (tc.secret.length > 0) {
            assert.equal(
              res.message.includes(tc.secret),
              false,
              `Token error message leaked secret fragment: ${res.message}`,
            );
          }
        }
      }

      // Broad existing stateDir permissions (0o755) must be tightened to 0o700,
      // and config.json written atomically with 0o600 permissions.
      const stateDir = path.join(dir, "state");
      mkdirSync(stateDir, { mode: 0o755 });
      chmodSync(stateDir, 0o755);
      const saved = writeNodeConfigAtomic(stateDir, {
        schemaVersion: 2,
        defaultHubUrl: "http://127.0.0.1:4310",
        hubs: {
          "http://127.0.0.1:4310": {
            ingestToken: "tok_secret_1",
            updatedAt: new Date().toISOString(),
          },
        },
        updatedAt: new Date().toISOString(),
      });
      assert.equal(statSync(stateDir).mode & 0o077, 0);
      assert.equal(statSync(saved.configPath).mode & 0o777, 0o600);

      // Symlinked or non-regular config.json and node-identity.json must fail reads as corrupt
      // (even when dangling) and refuse writes without modifying symlink targets.
      const symDir = mkdtempSync(path.join(dir, "sym-"));
      const extConfig = path.join(dir, "ext-config.json");
      const extBody = JSON.stringify({
        schemaVersion: 2,
        defaultHubUrl: null,
        hubs: {},
        updatedAt: new Date().toISOString(),
      });
      writeFileSync(extConfig, extBody, "utf8");
      const cfgLink = path.join(symDir, "config.json");
      symlinkSync(extConfig, cfgLink);
      assert.equal(readNodeConfig(symDir).kind, "corrupt");
      assert.throws(() =>
        writeNodeConfigAtomic(symDir, {
          schemaVersion: 2,
          defaultHubUrl: null,
          hubs: {},
          updatedAt: new Date().toISOString(),
        }),
      );
      assert.equal(lstatSync(cfgLink).isSymbolicLink(), true);
      assert.equal(readFileSync(extConfig, "utf8"), extBody);

      unlinkSync(cfgLink);
      const danglingCfgTarget = path.join(dir, "dangling-cfg.json");
      symlinkSync(danglingCfgTarget, cfgLink);
      assert.equal(readNodeConfig(symDir).kind, "corrupt");
      assert.throws(() =>
        writeNodeConfigAtomic(symDir, {
          schemaVersion: 2,
          defaultHubUrl: null,
          hubs: {},
          updatedAt: new Date().toISOString(),
        }),
      );
      assert.equal(existsSync(danglingCfgTarget), false);

      const anchorLink = path.join(symDir, "node-identity.json");
      symlinkSync(path.join(dir, "dangling-anchor.json"), anchorLink);
      assert.equal(readNodeIdentityAnchor(symDir).kind, "corrupt");
      assert.equal(
        ensureNodeIdentityAnchor(symDir, "node-sym").kind,
        "corrupt",
      );
      assert.equal(existsSync(path.join(dir, "dangling-anchor.json")), false);

      // Read-only owner directory (0o500) must not have write permissions restored by writeNodeConfigAtomic.
      if (process.getuid?.() !== 0) {
        const roDir = mkdtempSync(path.join(dir, "ro-"));
        chmodSync(roDir, 0o500);
        assert.throws(() =>
          writeNodeConfigAtomic(roDir, {
            schemaVersion: 2,
            defaultHubUrl: null,
            hubs: {},
            updatedAt: new Date().toISOString(),
          }),
        );
        assert.equal(statSync(roDir).mode & 0o777, 0o500);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("preserves valid watermarks and 429 errors across harness_quota_state transitions and filters local_only_turn snapshots", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-qstate-"));
    try {
      const storage = new StarStorage({
        dbPath: path.join(dir, "star.sqlite"),
        stateDir: dir,
        nodeId: "node-qstate",
        daemonInstanceId: "dmn_qstate",
        minFreeDiskBytes: 0,
      });

      const validSnap = storage.saveQuotaSnapshot(
        {
          harness: "mcode",
          observedAt: "2026-01-01T00:00:00.000Z",
          windows: [
            {
              scope: "account",
              windowKey: "daily",
              usedPercent: 30,
              remainingPercent: 70,
            },
          ],
        },
        {
          targetHubUrl: "http://127.0.0.1:9999",
          originScope: "node_probe",
        },
      );
      const localTurnSnap = storage.saveQuotaSnapshot(
        {
          harness: "mcode",
          observedAt: "2026-01-01T00:05:00.000Z",
          rateLimitError: "429 Too Many Requests",
          windows: [],
        },
        {
          targetHubUrl: "http://127.0.0.1:9999",
          originScope: "local_only_turn",
        },
      );
      assert.equal(localTurnSnap.rateLimitError, "429 Too Many Requests");

      // Only the node_probe snapshot is queued for hub sync; local_only_turn is never enqueued or reported to hub telemetry.
      const nodeProbeMcode = storage.getLatestQuotaSnapshots({
        harness: "mcode",
        originScopes: ["node_probe"],
      });
      assert.equal(nodeProbeMcode.length, 1);
      assert.deepStrictEqual(nodeProbeMcode[0], validSnap);
      assert.equal(
        canonicalSha256(nodeProbeMcode[0]),
        canonicalSha256(validSnap),
      );

      // Snapshot rows are immutable per snapshotId: validSnap is returned verbatim rather than rewriting localTurnSnap.snapshotId.
      const projectedMcode = storage.getLatestQuotaSnapshots({
        harness: "mcode",
      })[0];
      assert.deepStrictEqual(projectedMcode, validSnap);
      assert.equal(canonicalSha256(projectedMcode), canonicalSha256(validSnap));

      // Archiveable business-turn 429 snapshots after a valid node_probe snapshot must ALSO keep every snapshotId immutable in getLatestQuotaSnapshots() and outbox.
      const codexValidSnap = storage.saveQuotaSnapshot(
        {
          harness: "codex",
          observedAt: "2026-01-01T00:02:00.000Z",
          windows: [
            {
              scope: "account",
              windowKey: "five_hour",
              usedPercent: 25,
              remainingPercent: 75,
            },
          ],
        },
        {
          targetHubUrl: "http://127.0.0.1:9999",
          originScope: "node_probe",
        },
      );
      const codexArchiveTurnSnap = storage.saveQuotaSnapshot(
        {
          harness: "codex",
          observedAt: "2026-01-01T00:06:00.000Z",
          rateLimitError: "429 Too Many Requests",
          windows: [],
        },
        {
          targetHubUrl: "http://127.0.0.1:9999",
          originScope: "archiveable_turn",
        },
      );
      const pendingBatch = storage.readPendingOutboxBatch({
        targetHubUrl: "http://127.0.0.1:9999",
      });
      const outboxQuotaRows = (pendingBatch?.sentRows ?? []).filter(
        (row) => row.factKind === "quota_snapshot",
      );
      assert.equal(
        outboxQuotaRows.find((r) => r.objectId === codexValidSnap.snapshotId)
          ?.objectHash,
        canonicalSha256(codexValidSnap),
      );
      assert.equal(
        outboxQuotaRows.find(
          (r) => r.objectId === codexArchiveTurnSnap.snapshotId,
        )?.objectHash,
        canonicalSha256(codexArchiveTurnSnap),
      );

      // Telemetry (`originScopes: ["node_probe"]`) and unfiltered snapshot lookups MUST both return raw immutable codexValidSnap.
      const codexTelemetry = storage.getLatestQuotaSnapshots({
        harness: "codex",
        originScopes: ["node_probe"],
      })[0];
      assert.deepStrictEqual(codexTelemetry, codexValidSnap);
      assert.equal(
        canonicalSha256(codexTelemetry),
        canonicalSha256(codexValidSnap),
      );
      const codexUnfiltered = storage.getLatestQuotaSnapshots({
        harness: "codex",
      })[0];
      assert.deepStrictEqual(codexUnfiltered, codexValidSnap);
      assert.equal(
        canonicalSha256(codexUnfiltered),
        canonicalSha256(codexValidSnap),
      );

      // Recording no_data / probe_failed refresh outcomes in harness_quota_state preserves both lastValidWindows and 429 rateLimitError across scopes.
      storage.recordHarnessQuotaState({
        harness: "mcode",
        lastRefreshAt: "2026-01-01T00:10:00.000Z",
        lastRefreshOutcome: "no_data",
      });
      storage.recordHarnessQuotaState({
        harness: "codex",
        lastRefreshAt: "2026-01-01T00:10:00.000Z",
        lastRefreshOutcome: "probe_failed",
        lastRefreshError: "429 Too Many Requests",
      });

      const states = storage.listHarnessQuotaStates({
        knownHarnesses: ["codex", "opencode", "agy", "mcode"],
      });
      const mcodeState = states.find((entry) => entry.harness === "mcode");
      assert.equal(mcodeState?.lastRefreshOutcome, "no_data");
      assert.equal(mcodeState?.lastRefreshAt, "2026-01-01T00:10:00.000Z");
      assert.equal(mcodeState?.lastValidObservedAt, "2026-01-01T00:00:00.000Z");
      assert.equal(mcodeState?.lastValidWindows?.[0]?.usedPercent, 30);
      assert.equal(mcodeState?.rateLimitError, "429 Too Many Requests");
      assert.equal(mcodeState?.rateLimitObservedAt, "2026-01-01T00:05:00.000Z");

      const codexState = states.find((entry) => entry.harness === "codex");
      assert.equal(codexState?.lastRefreshOutcome, "probe_failed");
      assert.equal(codexState?.lastRefreshError, "429 Too Many Requests");
      assert.equal(codexState?.lastValidObservedAt, "2026-01-01T00:02:00.000Z");
      assert.equal(codexState?.lastValidWindows?.[0]?.usedPercent, 25);
      assert.equal(codexState?.rateLimitError, "429 Too Many Requests");
      assert.equal(codexState?.rateLimitObservedAt, "2026-01-01T00:06:00.000Z");

      // Error-only harness returns raw error snapshot verbatim when no valid watermark exists.
      const opencodeAuthSnap = storage.saveQuotaSnapshot(
        {
          harness: "opencode",
          observedAt: "2026-01-01T00:07:00.000Z",
          authError: "401 Unauthorized",
          windows: [],
        },
        {
          targetHubUrl: "http://127.0.0.1:9999",
          originScope: "local_only_turn",
        },
      );
      const opencodeLatest = storage.getLatestQuotaSnapshots({
        harness: "opencode",
      })[0];
      assert.deepStrictEqual(opencodeLatest, opencodeAuthSnap);
      assert.equal(
        canonicalSha256(opencodeLatest),
        canonicalSha256(opencodeAuthSnap),
      );

      // A newer healthy snapshot clears stale rateLimitError while keeping latest valid windows.
      storage.saveQuotaSnapshot({
        harness: "mcode",
        observedAt: "2026-01-01T00:15:00.000Z",
        windows: [
          {
            scope: "account",
            windowKey: "daily",
            usedPercent: 10,
            remainingPercent: 90,
          },
        ],
      });
      storage.recordHarnessQuotaState({
        harness: "mcode",
        lastRefreshAt: "2026-01-01T00:15:00.000Z",
        lastRefreshOutcome: "updated",
      });
      const recovered = storage
        .listHarnessQuotaStates({ harness: "mcode" })
        .find((entry) => entry.harness === "mcode");
      assert.equal(recovered?.lastRefreshOutcome, "updated");
      assert.equal(recovered?.rateLimitError, undefined);
      assert.equal(recovered?.lastValidWindows?.[0]?.remainingPercent, 90);
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("tracks and filters quota_snapshots by origin_scope and never enqueues local_only_turn snapshots to outbox", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-quota-scope-"));
    try {
      const dbPath = path.join(dir, "state.db");
      const hubA = "http://127.0.0.1:4310";

      // Simulate a generation-2 DB lacking the `origin_scope` column on `quota_snapshots`.
      const legacyDb = new DatabaseSync(dbPath);
      legacyDb.exec(`
        CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO node_meta (key, value) VALUES ('storage_generation', '2'), ('schema_version', '2');
        CREATE TABLE quota_snapshots (
          snapshot_id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          harness TEXT NOT NULL,
          observed_at TEXT NOT NULL,
          auth_error TEXT,
          rate_limit_error TEXT,
          windows_json TEXT NOT NULL
        );
        INSERT INTO quota_snapshots (
          snapshot_id, node_id, harness, observed_at, auth_error, rate_limit_error, windows_json
        ) VALUES (
          'q_legacy_1',
          'node-scope-test',
          'codex',
          '2026-12-13T00:00:00.000Z',
          NULL,
          NULL,
          '[]'
        );
      `);
      legacyDb.close();

      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-scope-test",
        minFreeDiskBytes: 0,
      });

      const probeSnap = storage.saveQuotaSnapshot(
        {
          harness: "codex",
          observedAt: "2026-12-14T00:01:00.000Z",
          windows: [],
        },
        { targetHubUrl: hubA, originScope: "node_probe" },
      );
      const archiveableTurnSnap = storage.saveQuotaSnapshot(
        {
          harness: "codex",
          observedAt: "2026-12-14T00:02:00.000Z",
          windows: [],
        },
        { targetHubUrl: hubA, originScope: "archiveable_turn" },
      );
      const localOnlyTurnSnap = storage.saveQuotaSnapshot(
        {
          harness: "codex",
          observedAt: "2026-12-14T00:03:00.000Z",
          windows: [],
        },
        { targetHubUrl: hubA, originScope: "local_only_turn" },
      );

      // Even if a caller passes targetHubUrl alongside `local_only_turn`, outbox MUST remain empty of it.
      const pending = storage.readPendingOutboxBatch({ targetHubUrl: hubA });
      assert.ok(pending !== undefined);
      const queuedIds = pending.sentRows
        .filter((row) => row.factKind === "quota_snapshot")
        .map((row) => row.objectId);
      assert.deepStrictEqual(queuedIds, [
        probeSnap.snapshotId,
        archiveableTurnSnap.snapshotId,
      ]);
      assert.equal(queuedIds.includes(localOnlyTurnSnap.snapshotId), false);

      // Unfiltered reads retain local visibility (e.g. `star quota` on this machine).
      const unfiltered = storage.getLatestQuotaSnapshots();
      assert.equal(unfiltered.length, 1);
      assert.equal(unfiltered[0]?.snapshotId, localOnlyTurnSnap.snapshotId);

      // Scoped queries isolate `node_probe` and `archiveable_turn` from `local_only_turn`.
      assert.equal(
        storage.getLatestQuotaSnapshotForHarness("codex", {
          originScopes: ["node_probe"],
        })?.snapshotId,
        probeSnap.snapshotId,
      );
      assert.deepStrictEqual(
        storage
          .getLatestQuotaSnapshots({
            originScopes: ["node_probe", "archiveable_turn"],
          })
          .map((s) => s.snapshotId),
        [archiveableTurnSnap.snapshotId],
      );
      assert.equal(
        storage.getLatestQuotaSnapshotForHarness("codex", {
          originScopes: [],
        }),
        undefined,
      );

      storage.close();

      // Verify persisted column + migrated legacy default directly in SQLite.
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
      const rows = inspectDb
        .prepare(
          "SELECT snapshot_id, origin_scope FROM quota_snapshots ORDER BY observed_at ASC",
        )
        .all() as { snapshot_id: string; origin_scope: string }[];
      inspectDb.close();
      assert.deepStrictEqual(
        rows.map((r) => ({
          snapshot_id: r.snapshot_id,
          origin_scope: r.origin_scope,
        })),
        [
          { snapshot_id: "q_legacy_1", origin_scope: "node_probe" },
          { snapshot_id: probeSnap.snapshotId, origin_scope: "node_probe" },
          {
            snapshot_id: archiveableTurnSnap.snapshotId,
            origin_scope: "archiveable_turn",
          },
          {
            snapshot_id: localOnlyTurnSnap.snapshotId,
            origin_scope: "local_only_turn",
          },
        ],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("iterates portable export records from SQLite and streams /v1/sessions/:sessionId/export/jsonl", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-storage-export-"));
    let coordinator: DaemonCoordinator | undefined;
    let storage: StarStorage | undefined;
    try {
      storage = new StarStorage({
        dbPath: path.join(dir, "star.sqlite"),
        stateDir: dir,
        nodeId: "node-local-export",
        minFreeDiskBytes: 0,
      });

      assert.deepStrictEqual(
        [...storage.iterateSessionExportRecords("ses_missing")],
        [],
      );

      const emptySession = storage.acceptCreate({
        sessionId: "ses_exp_empty",
        requestHash: "hash-exp-empty",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "local_only",
      });
      assert.equal(emptySession.kind, "accepted");
      if (emptySession.kind !== "accepted") return;
      assert.deepStrictEqual(
        [
          ...storage.iterateSessionExportRecords(
            emptySession.session.sessionId,
          ),
        ],
        [],
      );

      const created = storage.acceptInvoke({
        requestHash: "hash-exp-1",
        requestedTarget: { harness: "fake", model: "prov-a/model-1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "run export check",
        archiveMode: "local_only",
      });
      assert.equal(created.kind, "accepted");
      if (created.kind !== "accepted") return;

      const sid = created.session.sessionId;
      const t1 = created.turn.turnId;

      storage.upsertToolCall({
        toolCallId: "tc_exp_1",
        sessionId: sid,
        turnId: t1,
        toolName: "shell",
        status: "completed",
        completeness: "complete",
        startedAt: "2026-04-01T00:00:01.000Z",
        endedAt: "2026-04-01T00:00:02.000Z",
      });
      storage.appendUsageLedger({
        sessionId: sid,
        turnId: t1,
        harness: "fake",
        observedAt: "2026-04-01T02:00:03.000+02:00",
        tokens: { inputTokens: 10, outputTokens: 5 },
      });
      storage.appendUsageLedger({
        sessionId: sid,
        turnId: t1,
        harness: "fake",
        observedAt: "2026-04-01T00:00:02.500Z",
        tokens: { inputTokens: 3, outputTokens: 2 },
      });
      storage.appendTranscriptEntry({
        sessionId: sid,
        turnId: t1,
        source: "harness",
        harness: "fake",
        kind: "tool_call",
        role: "final",
        toolCallId: "tc_exp_1",
        contentText: "tool done",
        completeness: "complete",
        extraFields: { customTraceId: "trace-42" },
      });
      storage.appendTranscriptEntry({
        sessionId: sid,
        turnId: t1,
        source: "harness",
        harness: "fake",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          attachmentId: "att_exp_inline",
          delivery: "inline_bytes",
          originalName: "../escape.txt",
          mediaType: "text/plain",
          bytes: new Uint8Array(Buffer.from("hello-export", "utf8")),
        },
      });
      storage.appendTranscriptEntry({
        sessionId: sid,
        turnId: t1,
        source: "harness",
        harness: "fake",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          attachmentId: "att_exp_ext",
          delivery: "external_reference",
          externalUri: "https://example.invalid/artifact.bin",
        },
      });
      storage.settleTurn({
        turnId: t1,
        status: "completed",
        resultText: "tool done",
        observedTarget: { nativeSessionId: "nat-exp-1", provider: "prov-a" },
        nativeContextRecoverable: true,
      });

      const records = [...storage.iterateSessionExportRecords(sid)];
      assert.equal(records.length, 4);
      for (const rec of records) {
        assert.doesNotThrow(() => portableExportRecordSchema.parse(rec));
      }
      assert.equal(records[0]?.kind, "user_prompt");
      assert.equal(records[1]?.customTraceId, "trace-42");
      assert.equal(records[1]?.toolCall?.toolCallId, "tc_exp_1");
      assert.equal(records[1]?.observedTarget?.nativeSessionId, "nat-exp-1");
      assert.equal(records[1]?.usageLedger?.length, 2);
      assert.ok(
        Date.parse(records[1].usageLedger[0]!.observedAt) <=
          Date.parse(records[1].usageLedger[1]!.observedAt),
      );
      assert.match(
        records[2]?.attachment?.relativeExportPath ?? "",
        /^attachments\/att_exp_inline-/u,
      );
      assert.equal(records[3]?.attachment?.delivery, "external_reference");

      coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: {
          STAR_STATE_DIR: dir,
        },
        dbInitMs: 1,
      });
      const app = createDaemonApp(coordinator);

      const missingRes = await app.request(
        "/v1/sessions/ses_missing/export/jsonl",
      );
      assert.equal(missingRes.status, 404);
      const missingJson = (await missingRes.json()) as {
        readonly code: string;
      };
      assert.equal(missingJson.code, "SESSION_NOT_FOUND");

      const emptyRes = await app.request(
        `/v1/sessions/${emptySession.session.sessionId}/export/jsonl`,
      );
      assert.equal(emptyRes.status, 200);
      assert.match(
        emptyRes.headers.get("content-type") ?? "",
        /^application\/x-ndjson\b/u,
      );
      assert.equal(await emptyRes.text(), "");

      const exportRes = await app.request(`/v1/sessions/${sid}/export/jsonl`);
      assert.equal(exportRes.status, 200);
      assert.match(
        exportRes.headers.get("content-type") ?? "",
        /^application\/x-ndjson\b/u,
      );
      const bodyText = await exportRes.text();
      const lines = bodyText
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepStrictEqual(lines, records);
    } finally {
      await coordinator?.shutdown();
      storage?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("isolates attachment bytes from transcript text decoding when SHA-256 hashes collide and preserves explicit attachment contentText", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-blob-collision-"));
    try {
      const dbPath = path.join(dir, "star.sqlite");
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-collision",
        minFreeDiskBytes: 0,
      });

      const payloadA = "SHARED_PAYLOAD_TEXT";
      const payloadB = "initial prompt";
      const captionDistinct = "Explicit attachment caption";

      // Turn 1 starts with promptText = payloadB ("utf8" blob first -> Counterexample B).
      const turn1Res = storage.acceptInvoke({
        sessionId: "ses_blob_col",
        requestHash: "req_blob_col_t1",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: payloadB,
        archiveMode: "local_only",
      });
      assert.equal(turn1Res.kind, "accepted");
      if (turn1Res.kind !== "accepted") return;

      // Counterexample A step 1: inline attachment writes payloadA ("binary" blob first).
      const attARes = storage.appendTranscriptEntry({
        sessionId: "ses_blob_col",
        turnId: turn1Res.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          attachmentId: "att_col_a",
          delivery: "inline_bytes",
          originalName: "shared-a.txt",
          bytes: Buffer.from(payloadA, "utf8"),
        },
      });

      // Counterexample A step 2: text entry + turn.resultText reuse payloadA's SHA-256.
      const textARes = storage.appendTranscriptEntry({
        sessionId: "ses_blob_col",
        turnId: turn1Res.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "assistant_message",
        role: "final",
        contentText: payloadA,
        completeness: "complete",
      });

      storage.settleTurn({
        turnId: turn1Res.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_blob_col_1" },
        resultText: payloadA,
        nativeContextRecoverable: true,
      });

      // Counterexample B step 2: inline attachment writes payloadB without contentText.
      const turn2Res = storage.acceptSend({
        sessionId: "ses_blob_col",
        requestHash: "req_blob_col_t2",
        prompt: payloadA,
      });
      assert.equal(turn2Res.kind, "accepted");
      if (turn2Res.kind !== "accepted") return;

      const attBRes = storage.appendTranscriptEntry({
        sessionId: "ses_blob_col",
        turnId: turn2Res.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          attachmentId: "att_col_b",
          delivery: "inline_bytes",
          originalName: "prompt-copy.bin",
          bytes: Buffer.from(payloadB, "utf8"),
        },
      });

      // Explicit contentText on attachments (both distinct and same-bytes as attachment.bytes).
      const attExplicitDistinct = storage.appendTranscriptEntry({
        sessionId: "ses_blob_col",
        turnId: turn2Res.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "attachment",
        role: "standalone",
        contentText: captionDistinct,
        completeness: "complete",
        attachment: {
          attachmentId: "att_col_exp_dist",
          delivery: "inline_bytes",
          originalName: "caption.bin",
          bytes: Buffer.from("binary-caption-body", "utf8"),
        },
      });
      const attExplicitSame = storage.appendTranscriptEntry({
        sessionId: "ses_blob_col",
        turnId: turn2Res.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "attachment",
        role: "standalone",
        contentText: payloadA,
        completeness: "complete",
        attachment: {
          attachmentId: "att_col_exp_same",
          delivery: "inline_bytes",
          originalName: "same.txt",
          bytes: Buffer.from(payloadA, "utf8"),
        },
      });

      storage.settleTurn({
        turnId: turn2Res.turn.turnId,
        status: "completed",
        resultText: payloadB,
        nativeContextRecoverable: true,
      });

      // Verify getTurn / listTurnsPage promptText & resultText survive binary-first collision.
      const turnsRes = storage.listTurnsPage({
        sessionId: "ses_blob_col",
        limit: 1000,
      });
      assert.equal(turnsRes.ok, true);
      if (!turnsRes.ok) return;
      assert.equal(
        storage.getTurn(turnsRes.items[0]!.turnId)?.promptText,
        payloadB,
      );
      assert.equal(
        storage.getTurn(turnsRes.items[0]!.turnId)?.resultText,
        payloadA,
      );
      assert.equal(
        storage.getTurn(turnsRes.items[1]!.turnId)?.promptText,
        payloadA,
      );
      assert.equal(
        storage.getTurn(turnsRes.items[1]!.turnId)?.resultText,
        payloadB,
      );

      // Verify getTranscriptRecord.
      assert.equal(
        storage.getTranscriptRecord(attARes.entryId)?.contentText,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord(attARes.entryId)?.contentBlobHash,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord(textARes.entryId)?.contentText,
        payloadA,
      );
      assert.equal(
        storage.getTranscriptRecord(attBRes.entryId)?.contentText,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord(attBRes.entryId)?.contentBlobHash,
        undefined,
      );
      assert.equal(
        storage.getTranscriptRecord(attExplicitDistinct.entryId)?.contentText,
        captionDistinct,
      );
      assert.equal(
        storage.getTranscriptRecord(attExplicitSame.entryId)?.contentText,
        payloadA,
      );

      // Verify iterateSessionExportRecords matches.
      const exported = [...storage.iterateSessionExportRecords("ses_blob_col")];
      const byId = new Map(exported.map((r) => [r.entryId, r]));
      assert.equal(byId.get(attARes.entryId)?.contentText, undefined);
      assert.equal(byId.get(attARes.entryId)?.contentBlobHash, undefined);
      assert.equal(byId.get(textARes.entryId)?.contentText, payloadA);
      assert.equal(byId.get(attBRes.entryId)?.contentText, undefined);
      assert.equal(byId.get(attBRes.entryId)?.contentBlobHash, undefined);
      assert.equal(
        byId.get(attExplicitDistinct.entryId)?.contentText,
        captionDistinct,
      );
      assert.equal(byId.get(attExplicitSame.entryId)?.contentText, payloadA);
      assert.equal(
        Buffer.from(storage.getAttachmentContent("att_col_a")!.bytes!).toString(
          "utf8",
        ),
        payloadA,
      );
      assert.equal(
        Buffer.from(storage.getAttachmentContent("att_col_b")!.bytes!).toString(
          "utf8",
        ),
        payloadB,
      );
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("isolates persisted diagnostics snapshots per directory and safely handles legacy single-snapshot files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-persisted-diag-"));
    try {
      const stateDir = path.join(dir, "state");
      const dirA = path.join(dir, "proj-a");
      const dirB = path.join(dir, "proj-b");
      const dirC = path.join(dir, "proj-c");
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(dirA, { recursive: true });
      mkdirSync(dirB, { recursive: true });
      mkdirSync(dirC, { recursive: true });

      const baseDiag = (
        observedAt: string,
        harnessStatus: "ready" | "not_found",
        observedCwd?: string,
      ) => ({
        nodeId: "node-diag-test",
        pid: 4242,
        startedAt: "2026-01-01T00:00:00.000Z",
        observedAt,
        ...(observedCwd !== undefined ? { observedCwd } : {}),
        tracingEnabled: false,
        workerPool: { hits: 0, misses: 0, evictions: 0, managedProcesses: [] },
        phaseTimingsMs: {},
        storage: { dbBytes: 128, blobBytes: 0, capacityBlocked: false },
        outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
        harnesses: [{ harness: "mcode", status: harnessStatus, observedAt }],
        transcriptGapsCount: 0,
      });

      // 1. Legacy single snapshot WITHOUT observedCwd must not be attributed to any directory.
      writeFileSync(
        path.join(stateDir, "last-diagnostics.json"),
        JSON.stringify(baseDiag("2026-01-01T00:01:00.000Z", "ready")),
        "utf8",
      );
      const legacyUnknown = readPersistedDiagnosticsSnapshot(stateDir, dirA);
      assert.equal(legacyUnknown.kind, "ok");
      if (legacyUnknown.kind === "ok") {
        assert.equal(legacyUnknown.entry, undefined);
        assert.equal(legacyUnknown.nodeReportedAt, "2026-01-01T00:01:00.000Z");
      }

      // 2. Legacy single snapshot WITH observedCwd=dirA matches dirA only, never dirB.
      writeFileSync(
        path.join(stateDir, "last-diagnostics.json"),
        JSON.stringify(baseDiag("2026-01-01T00:02:00.000Z", "ready", dirA)),
        "utf8",
      );
      const legacyMatchA = readPersistedDiagnosticsSnapshot(stateDir, dirA);
      assert.equal(legacyMatchA.kind, "ok");
      if (legacyMatchA.kind === "ok") {
        assert.equal(legacyMatchA.entry?.observedCwd, canonicalizePath(dirA));
        assert.equal(
          legacyMatchA.entry?.observedAt,
          "2026-01-01T00:02:00.000Z",
        );
      }
      const legacyMissB = readPersistedDiagnosticsSnapshot(stateDir, dirB);
      assert.equal(legacyMissB.kind, "ok");
      if (legacyMissB.kind === "ok") {
        assert.equal(legacyMissB.entry, undefined);
        assert.equal(legacyMissB.nodeReportedCwd, canonicalizePath(dirA));
      }

      // 3. Multi-directory v2 writes preserve dirA while adding dirB, leaving dirC absent.
      writePersistedDiagnosticsSnapshotAtomic(stateDir, {
        diagnostics: baseDiag("2026-01-01T00:03:00.000Z", "not_found", dirB),
        observedCwd: dirB,
        observedAt: "2026-01-01T00:03:00.000Z",
        nodeReportedCwd: dirA,
        nodeReportedAt: "2026-01-01T00:02:30.000Z",
      });
      const readA = readPersistedDiagnosticsSnapshot(stateDir, dirA);
      const readB = readPersistedDiagnosticsSnapshot(stateDir, dirB);
      const readC = readPersistedDiagnosticsSnapshot(stateDir, dirC);
      assert.equal(readA.kind, "ok");
      assert.equal(readB.kind, "ok");
      assert.equal(readC.kind, "ok");
      if (readA.kind === "ok" && readB.kind === "ok" && readC.kind === "ok") {
        assert.equal(readA.entry?.diagnostics.harnesses[0]?.status, "ready");
        assert.equal(
          readB.entry?.diagnostics.harnesses[0]?.status,
          "not_found",
        );
        assert.equal(readB.entry?.observedAt, "2026-01-01T00:03:00.000Z");
        assert.equal(readC.entry, undefined);
        assert.equal(readC.nodeReportedCwd, canonicalizePath(dirA));
        assert.equal(readC.nodeReportedAt, "2026-01-01T00:02:30.000Z");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("marks turn.hasTranscriptGap and counts role='gap' and completeness='missing_gap' in local SQLite gap queries", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-role-gap-local-"));
    try {
      const storage = new StarStorage({
        stateDir: dir,
        dbPath: path.join(dir, "star.sqlite"),
        nodeId: "node-role-gap-local",
      });
      try {
        const accepted1 = storage.acceptInvoke({
          requestHash: "req-role-gap-1",
          requestedTarget: { harness: "codex", model: "gpt-5.4" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: dir,
            effectiveCwd: dir,
            keepWorktree: false,
            worktreeRetained: false,
          },
          prompt: "turn 1",
          archiveMode: "local_only",
        });
        assert.equal(accepted1.kind, "accepted");
        if (accepted1.kind !== "accepted") {
          return;
        }
        const sessionId = accepted1.session.sessionId;
        const turn1Id = accepted1.turn.turnId;

        storage.appendTranscriptEntry({
          sessionId,
          turnId: turn1Id,
          source: "harness",
          harness: "codex",
          kind: "thought",
          role: "gap",
          completeness: "partial_interrupted",
          omittedBytes: 128,
          summary: "Interrupted thought with role=gap",
        });

        const turn1 = storage.getTurn(turn1Id);
        assert.equal(turn1?.hasTranscriptGap, true);
        assert.equal(
          storage.getSessionStatus(sessionId)?.transcriptGapsCount,
          1,
        );
        assert.equal(storage.getStorageAndOutboxStats().transcriptGapsCount, 1);

        storage.settleTurn({
          turnId: turn1Id,
          status: "completed",
          observedTarget: { nativeSessionId: "native-1" },
          nativeContextRecoverable: true,
        });

        const turn2Accepted = storage.acceptSend({
          sessionId,
          requestHash: "req-role-gap-2",
          prompt: "turn 2",
        });
        assert.equal(turn2Accepted.kind, "accepted");
        if (turn2Accepted.kind !== "accepted") {
          return;
        }
        const turn2Id = turn2Accepted.turn.turnId;

        storage.appendTranscriptEntry({
          sessionId,
          turnId: turn2Id,
          source: "harness",
          harness: "codex",
          kind: "thought",
          role: "final",
          completeness: "missing_gap",
          summary: "Thought omitted with completeness=missing_gap",
        });

        const turn2 = storage.getTurn(turn2Id);
        assert.equal(turn2?.hasTranscriptGap, true);
        assert.equal(
          storage.getSessionStatus(sessionId)?.transcriptGapsCount,
          2,
        );
        assert.equal(storage.getStorageAndOutboxStats().transcriptGapsCount, 2);
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("tracks managed worktrees, shared users, monotonic keepWorktree, released_at leases, and unreclaimed archive queries", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-managed-wt-storage-"));
    try {
      const repoDir = path.join(dir, "repo");
      const wtDir = path.join(dir, "worktrees", "repo-1234", "ses_creator");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(wtDir, { recursive: true });

      const storage = new StarStorage({
        stateDir: dir,
        dbPath: path.join(dir, "star.sqlite"),
        nodeId: "node-wt-storage",
      });
      try {
        const created = storage.acceptCreate({
          sessionId: "ses_creator",
          requestHash: "req-wt-creator",
          requestedTarget: { harness: "mcode", model: "acme/m" },
          effortSelection: "harness_default",
          workspace: {
            mode: "worktree",
            requestedCwd: repoDir,
            effectiveCwd: wtDir,
            repoRoot: repoDir,
            repoRelativeCwd: "",
            worktreePath: wtDir,
            baseCommit: "abc1234",
            keepWorktree: false,
            worktreeRetained: true,
          },
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.test",
        });
        assert.equal(created.kind, "accepted");
        if (created.kind !== "accepted") {
          return;
        }
        assert.equal(created.session.workspace.creatorSessionId, "ses_creator");
        assert.deepStrictEqual(created.session.workspace.activeUserSessionIds, [
          "ses_creator",
        ]);

        const wtInitial = storage.getManagedWorktreeByPath(wtDir);
        assert.ok(wtInitial !== undefined);
        assert.equal(wtInitial.creatorSessionId, "ses_creator");
        assert.equal(wtInitial.state, "active");
        assert.equal(wtInitial.keepWorktree, false);
        assert.equal(wtInitial.archiveMode, "hub");
        assert.equal(wtInitial.archiveHubUrl, "https://hub.example.test");
        assert.deepStrictEqual(
          storage.listWorktreeUsers(wtInitial.worktreeId).map((u) => ({
            sessionId: u.sessionId,
            role: u.role,
            released: u.releasedAt !== undefined,
          })),
          [{ sessionId: "ses_creator", role: "creator", released: false }],
        );

        const shared = storage.acceptCreate({
          sessionId: "ses_reviewer",
          requestHash: "req-wt-shared",
          requestedTarget: { harness: "mcode", model: "acme/m" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: wtDir,
            effectiveCwd: wtDir,
            repoRoot: repoDir,
            baseCommit: "abc1234",
            keepWorktree: false,
            worktreeRetained: false,
          },
          inheritedWorktreePath: wtDir,
          archiveMode: "local_only",
        });
        assert.equal(shared.kind, "accepted");
        if (shared.kind !== "accepted") {
          return;
        }
        assert.equal(shared.session.workspace.creatorSessionId, "ses_creator");
        assert.deepStrictEqual(shared.session.workspace.activeUserSessionIds, [
          "ses_creator",
          "ses_reviewer",
        ]);

        const external = storage.acceptCreate({
          sessionId: "ses_external",
          requestHash: "req-wt-ext",
          requestedTarget: { harness: "mcode", model: "acme/m" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: repoDir,
            effectiveCwd: repoDir,
            repoRoot: repoDir,
            baseCommit: "abc1234",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "local_only",
        });
        assert.equal(external.kind, "accepted");
        if (external.kind !== "accepted") {
          return;
        }
        assert.equal(external.session.workspace.creatorSessionId, undefined);
        assert.equal(
          external.session.workspace.activeUserSessionIds,
          undefined,
        );

        // Close creator while reviewer stays active -> creator lease released, state retained as shared_in_use.
        const closeCreator = storage.finalizeCloseSession({
          sessionId: "ses_creator",
          lifecycle: "closed",
          keepWorktree: false,
          worktreeRetained: true,
          retentionReason: "shared_in_use",
          retentionDetail: "still in use by ses_reviewer",
        });
        assert.equal(closeCreator.kind, "closed");
        if (closeCreator.kind !== "closed") {
          return;
        }
        assert.deepStrictEqual(
          closeCreator.session.workspace.activeUserSessionIds,
          ["ses_reviewer"],
        );
        const wtAfterCreator =
          storage.getManagedWorktreeByCreator("ses_creator");
        assert.equal(wtAfterCreator?.state, "retained");
        assert.equal(wtAfterCreator?.retentionReason, "shared_in_use");
        assert.deepStrictEqual(
          storage.listActiveWorktreeUserSessionIds(wtInitial.worktreeId),
          ["ses_reviewer"],
        );

        // Shared reviewer closing with keepWorktree=true monotonically sets keep_worktree=1 on managed_worktrees.
        const closeReviewer = storage.finalizeCloseSession({
          sessionId: "ses_reviewer",
          lifecycle: "closed",
          keepWorktree: true,
          worktreeRetained: false,
        });
        assert.equal(closeReviewer.kind, "closed");
        assert.equal(
          storage.getManagedWorktreeByCreator("ses_creator")?.keepWorktree,
          true,
        );
        assert.equal(
          storage.getSession("ses_creator")?.workspace.keepWorktree,
          true,
        );
        assert.deepStrictEqual(
          storage.listActiveWorktreeUserSessionIds(wtInitial.worktreeId),
          [],
        );

        // Hub-switch query returns unreclaimed hub-archived worktree, excluding local-only and reclaimed ones.
        const localWtDir = path.join(dir, "worktrees", "repo-1234", "ses_loc");
        mkdirSync(localWtDir, { recursive: true });
        storage.acceptCreate({
          sessionId: "ses_loc",
          requestHash: "req-wt-loc",
          requestedTarget: { harness: "mcode", model: "acme/m" },
          effortSelection: "harness_default",
          workspace: {
            mode: "worktree",
            requestedCwd: repoDir,
            effectiveCwd: localWtDir,
            repoRoot: repoDir,
            repoRelativeCwd: "",
            worktreePath: localWtDir,
            baseCommit: "abc1234",
            keepWorktree: false,
            worktreeRetained: true,
          },
          archiveMode: "local_only",
        });
        assert.deepStrictEqual(
          storage
            .listUnreclaimedManagedWorktrees({
              archiveMode: "hub",
              archiveHubUrl: "https://hub.example.test",
            })
            .map((w) => w.creatorSessionId),
          ["ses_creator"],
        );

        // Reclaiming transitions state to 'reclaimed', preserves evidence, and clears it from unreclaimed queries.
        const reclamation = {
          reclaimedAt: "2026-12-20T01:00:00.000Z",
          commitHash: "def5678",
          preservedGitRef: "refs/star/sessions/ses_creator",
        };
        storage.updateSessionWorkspace("ses_creator", {
          worktreeRetained: false,
          reclamation,
        });
        const reclaimedWt = storage.getManagedWorktreeByCreator("ses_creator");
        assert.equal(reclaimedWt?.state, "reclaimed");
        assert.deepStrictEqual(reclaimedWt?.reclamation, reclamation);
        assert.equal(reclaimedWt?.retentionReason, undefined);
        assert.deepStrictEqual(
          storage.listUnreclaimedManagedWorktrees({
            archiveMode: "hub",
            archiveHubUrl: "https://hub.example.test",
          }),
          [],
        );

        // Reclaimed worktree rejects late keepWorktree flip and rejects new inherit attachment.
        storage.finalizeCloseSession({
          sessionId: "ses_creator",
          lifecycle: "closed",
          keepWorktree: false,
          worktreeRetained: false,
        });
        assert.deepStrictEqual(
          storage.getManagedWorktreeByCreator("ses_creator")?.reclamation,
          reclamation,
        );
        assert.throws(
          () =>
            storage.acceptCreate({
              sessionId: "ses_late_inherit",
              requestHash: "req-wt-late",
              requestedTarget: { harness: "mcode", model: "acme/m" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: wtDir,
                effectiveCwd: wtDir,
                repoRoot: repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              inheritedWorktreePath: wtDir,
              archiveMode: "local_only",
            }),
          /reclaimed/iu,
        );
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
