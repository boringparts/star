import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { fakeHarnessBinPath } from "../support/test-harness.ts";

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "unit@star.local"], {
    cwd: dir,
  });
  execFileSync("git", ["config", "user.name", "Unit Test"], { cwd: dir });
  writeFileSync(path.join(dir, ".gitignore"), "*.ignored\n", "utf8");
  writeFileSync(path.join(dir, "README.md"), "# repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

void describe("Session lifecycle storage and coordinator state machine", () => {
  void it("supports create -> send idempotency, unrecoverable turn-1 failure rejection, and lost recoverability rules", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-sm-storage-"));
    try {
      const dbPath = path.join(dir, "star.sqlite");
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-sm",
        minFreeDiskBytes: 0,
      });

      const created = storage.acceptCreate({
        sessionId: storage.allocateSessionId(),
        requestId: "req-create-1",
        requestHash: "create-hash-1",
        requestedTarget: { harness: "fake", model: "acme/m1" },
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
      assert.equal(created.kind, "accepted");
      if (created.kind !== "accepted") return;
      assert.equal(created.session.summaryStatus, "created");
      assert.equal(created.session.turnCount, 0);
      assert.equal(created.session.nativeContextRecoverable, false);

      // Replay create with same requestId & hash
      const createReplay = storage.acceptCreate({
        sessionId: storage.allocateSessionId(),
        requestId: "req-create-1",
        requestHash: "create-hash-1",
        requestedTarget: { harness: "fake", model: "acme/m1" },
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
      assert.equal(createReplay.kind, "replay");
      if (createReplay.kind === "replay") {
        assert.equal(createReplay.session.sessionId, created.session.sessionId);
      }

      // Cross-operation idempotency conflict (send reusing create's requestId)
      const crossOpConflict = storage.acceptSend({
        sessionId: created.session.sessionId,
        requestId: "req-create-1",
        requestHash: "send-hash-1",
        prompt: "first prompt",
      });
      assert.equal(crossOpConflict.kind, "conflict");

      // First send succeeds
      const send1 = storage.acceptSend({
        sessionId: created.session.sessionId,
        requestId: "req-send-1",
        requestHash: "send-hash-1",
        prompt: "first prompt",
      });
      assert.equal(send1.kind, "accepted");
      if (send1.kind !== "accepted") return;
      assert.equal(send1.turn.turnSeq, 1);
      assert.equal(send1.session.summaryStatus, "running");

      // Concurrent second send while turn 1 is running rejects with active_turn
      const concurrentSend = storage.acceptSend({
        sessionId: created.session.sessionId,
        requestId: "req-send-2",
        requestHash: "send-hash-2",
        prompt: "second prompt",
      });
      assert.equal(concurrentSend.kind, "active_turn");

      // Record missing_gap on turn 1, then complete turn 1 -> must NOT turn into `lost` on restart!
      storage.appendTranscriptEntry({
        sessionId: created.session.sessionId,
        turnId: send1.turn.turnId,
        source: "harness",
        harness: "fake",
        kind: "gap",
        role: "gap",
        completeness: "missing_gap",
        summary: "Partial stream gap",
      });
      storage.settleTurn({
        turnId: send1.turn.turnId,
        status: "completed",
        observedTarget: {
          harnessVersion: "fake-1.0.0",
          nativeSessionId: "native_ses_1",
        },
        resultText: "Turn 1 done",
        nativeContextRecoverable: true,
      });

      const afterTurn1 = storage.getSessionDetail(created.session.sessionId);
      assert.equal(afterTurn1?.session.summaryStatus, "idle");
      assert.equal(afterTurn1?.latestTurn?.status, "completed");
      assert.equal(afterTurn1?.latestTurn?.hasTranscriptGap, true);
      assert.equal(afterTurn1?.session.nativeContextRecoverable, true);

      // Start turn 2, attach exited worker PID -> restart reconciles turn 2 to `lost` while preserving nativeContextRecoverable=true!
      const send2 = storage.acceptSend({
        sessionId: created.session.sessionId,
        requestHash: "send-hash-t2",
        prompt: "turn 2",
      });
      assert.equal(send2.kind, "accepted");
      if (send2.kind !== "accepted") return;
      const deadProc = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      assert.ok(deadProc.pid !== undefined && deadProc.pid > 0);
      storage.attachTurnWorkerProcess(
        send2.turn.turnId,
        deadProc.pid,
        deadProc.pid,
      );

      // Also create a separate session whose Turn 1 fails with nativeContextRecoverable=false -> refuses subsequent send
      const failedSes = storage.acceptCreate({
        sessionId: storage.allocateSessionId(),
        requestHash: "create-fail-ses",
        requestedTarget: { harness: "fake", model: "acme/m1" },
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
      assert.equal(failedSes.kind, "accepted");
      if (failedSes.kind !== "accepted") return;
      const failSend1 = storage.acceptSend({
        sessionId: failedSes.session.sessionId,
        requestHash: "send-fail-t1",
        prompt: "fail turn 1",
      });
      assert.equal(failSend1.kind, "accepted");
      if (failSend1.kind !== "accepted") return;
      storage.settleTurn({
        turnId: failSend1.turn.turnId,
        status: "failed",
        error: { code: "auth_failed", message: "401" },
        nativeContextRecoverable: false,
      });
      const sendAfterFail = storage.acceptSend({
        sessionId: failedSes.session.sessionId,
        requestHash: "send-fail-t2",
        prompt: "retry after unrecoverable failure",
      });
      assert.equal(sendAfterFail.kind, "context_unrecoverable");

      storage.close();

      // Reopen storage and reconcile:
      // - Turn 1 (completed with missing_gap) stays `completed`!
      // - Turn 2 (exited worker, after completed Turn 1) reconciles to `lost` and retains nativeContextRecoverable=true!
      const reopened = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-sm",
        minFreeDiskBytes: 0,
      });
      const reconciled = reopened.reconcileInflightTurnsOnStartup();
      assert.equal(reconciled.length, 1);
      assert.equal(reconciled[0]?.turnId, send2.turn.turnId);
      assert.equal(reconciled[0]?.status, "lost");

      const detailAfterReopen = reopened.getSessionDetail(
        created.session.sessionId,
      );
      assert.equal(detailAfterReopen?.turns[0]?.status, "completed");
      assert.equal(detailAfterReopen?.turns[0]?.hasTranscriptGap, true);
      assert.equal(detailAfterReopen?.session.summaryStatus, "lost");
      assert.equal(detailAfterReopen?.session.nativeContextRecoverable, true);

      // Can send turn 3 on `lost` session because prior context is recoverable!
      const send3 = reopened.acceptSend({
        sessionId: created.session.sessionId,
        requestHash: "send-hash-t3",
        prompt: "turn 3 after lost",
      });
      assert.equal(send3.kind, "accepted");

      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("respects maxIdleMs in StdioWorkerPool.evictIdleWorkers and coordinator create/send/close-force/gc invariants", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-sm-coord-"));
    try {
      const repoDir = path.join(rootDir, "repo");
      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const cfgPath = path.join(rootDir, "fake.json");
      initGitRepo(repoDir);
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });

      const writeFakeCfg = (cfg: unknown) => {
        writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
      };
      writeFakeCfg({
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["low", "high"],
            defaultEffort: "low",
            enabled: true,
          },
          {
            model: "globex/shared-model",
            provider: "globex",
            supportedEfforts: ["low"],
            defaultEffort: "low",
            enabled: true,
          },
        ],
        turns: [
          { matchPrompt: "ok", resultText: "done" },
          {
            matchPrompt: "ignore-int",
            hangUntilInterrupt: true,
            ignoreInterrupt: true,
            keepAliveOnStdinEof: true,
          },
        ],
      });

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-coord",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: {
          ...process.env,
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
          STAR_TEST_FAKE_HARNESS: fakeHarnessBinPath,
          STAR_TEST_FAKE_HARNESS_CONFIG: cfgPath,
        },
        dbInitMs: 1,
      });

      try {
        // 1. Create worktree session with acme/shared-model effort=high
        const c1 = await coordinator.createSession({
          harness: "fake",
          model: "acme/shared-model",
          effort: "high",
          workspace: "worktree",
          cwd: repoDir,
        });
        assert.equal(c1.ok, true);
        if (!c1.ok) return;
        const ses1 = c1.body.session;
        assert.equal(ses1.summaryStatus, "created");
        assert.ok(ses1.workspace.worktreePath !== undefined);
        assert.equal(existsSync(ses1.workspace.worktreePath), true);

        // Catalog changes: acme/shared-model disappears, only globex/shared-model remains -> first send MUST reject (422) and keep `created` + worktree!
        writeFakeCfg({
          harnessVersion: "fake-1.0.0",
          authenticated: true,
          models: [
            {
              model: "globex/shared-model",
              provider: "globex",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
        });
        const sendMissingModel = await coordinator.sendTurn(ses1.sessionId, {
          prompt: "ok",
          requestId: "req-retryable-after-recovery",
        });
        assert.equal(sendMissingModel.ok, false);
        if (!sendMissingModel.ok) {
          assert.equal(sendMissingModel.error.status, 422);
        }
        const detailAfterReject = coordinator.getSessionDetail(ses1.sessionId);
        assert.equal(detailAfterReject?.session.summaryStatus, "created");
        assert.equal(detailAfterReject?.session.turnCount, 0);
        assert.equal(existsSync(ses1.workspace.worktreePath), true);

        // Catalog recovers with acme/shared-model -> SAME requestId succeeds!
        writeFakeCfg({
          harnessVersion: "fake-1.0.0",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            { matchPrompt: "ok", resultText: "done" },
            {
              matchPrompt: "ignore-int",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });
        const sendRecovered = await coordinator.sendTurn(ses1.sessionId, {
          prompt: "ok",
          requestId: "req-retryable-after-recovery",
        });
        assert.equal(sendRecovered.ok, true);
        if (!sendRecovered.ok) return;
        const w1 = await coordinator.waitForTurns({
          targets: [sendRecovered.body.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(w1.ok, true);
        if (!w1.ok) return;
        assert.equal(w1.body.turns[0]?.status, "completed");

        // Running `close --force` on already-idle session keeps state machine semantics -> `closed` (NOT `aborted`), preserves turn 1 `completed`!
        const forceCloseIdle = await coordinator.closeSession(ses1.sessionId, {
          force: true,
        });
        assert.equal(forceCloseIdle.ok, true);
        if (!forceCloseIdle.ok) return;
        assert.equal(forceCloseIdle.body.session.lifecycle, "closed");
        assert.equal(forceCloseIdle.body.session.summaryStatus, "closed");
        assert.equal(forceCloseIdle.body.worktreeRetained, false);
        const closedDetail = coordinator.getSessionDetail(ses1.sessionId);
        assert.equal(closedDetail?.latestTurn?.status, "completed");

        // 2. Active turn that ignores interrupt -> close --force escalates to kill process group -> marks `aborted` and cleans worktree
        const invHang = await coordinator.invoke({
          harness: "fake",
          model: "acme/shared-model",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "ignore-int",
        });
        assert.equal(invHang.ok, true);
        if (!invHang.ok) return;
        await new Promise((r) => setTimeout(r, 150));

        const forceKillActive = await coordinator.closeSession(
          invHang.body.session.sessionId,
          { force: true },
        );
        assert.equal(forceKillActive.ok, true);
        if (!forceKillActive.ok) return;
        assert.equal(forceKillActive.body.session.lifecycle, "aborted");
        assert.equal(forceKillActive.body.worktreeRetained, false);

        // 3. `unknown` turn with no worker PID cannot be confirmed stopped -> close --force MUST refuse (409) and keep worktree!
        const unknownCreated = await coordinator.createSession({
          harness: "fake",
          model: "acme/shared-model",
          workspace: "worktree",
          cwd: repoDir,
        });
        assert.equal(unknownCreated.ok, true);
        if (!unknownCreated.ok) return;
        const unknownSid = unknownCreated.body.session.sessionId;
        const unknownWt = unknownCreated.body.session.workspace.worktreePath!;

        // Simulate unattached unknown turn directly via storage reopen scenario
        const unknownSend = storage.acceptSend({
          sessionId: unknownSid,
          requestHash: "unk-hash",
          prompt: "never-started",
        });
        assert.equal(unknownSend.kind, "accepted");
        storage.reconcileInflightTurnsOnStartup();

        const forceCloseUnknown = await coordinator.closeSession(unknownSid, {
          force: true,
        });
        assert.equal(forceCloseUnknown.ok, false);
        if (!forceCloseUnknown.ok) {
          assert.equal(forceCloseUnknown.error.status, 409);
        }
        const stillUnknown = coordinator.getSessionDetail(unknownSid);
        assert.equal(stillUnknown?.session.lifecycle, "open");
        assert.equal(stillUnknown?.session.summaryStatus, "unknown");
        assert.equal(existsSync(unknownWt), true);

        // gc must NOT delete open/unknown worktrees
        const gcRes = await coordinator.runGc({ idleWorkerMaxAgeMs: 0 });
        assert.equal(existsSync(unknownWt), true);
        assert.equal(gcRes.removedWorktreePaths.includes(unknownWt), false);
      } finally {
        await coordinator.shutdown();
      }

      // Pool eviction unit check with idle time
      const pool = new StdioWorkerPool();
      try {
        const { JsonRpcStdioClient } =
          await import("../../src/adapters/jsonrpc-stdio.ts");
        const client = new JsonRpcStdioClient({
          command: process.execPath,
          args: ["-e", "setInterval(() => {}, 10000)"],
          cwd: rootDir,
          env: { PATH: process.env.PATH ?? "" },
        });
        const acq = await pool.acquireWorker({
          harness: "fake",
          sessionId: "ses_pool_ttl",
          turnId: "trn_pool_ttl",
          spawnWorker: async () => ({ client }),
        });
        pool.finishTurn(acq.worker, "trn_pool_ttl");
        // High maxIdleMs should not evict immediately
        const notExpired = await pool.evictIdleWorkers({
          maxIdleMs: 60_000,
        });
        assert.equal(notExpired.evictedCount, 0);
        await new Promise((r) => setTimeout(r, 30));
        const expired = await pool.evictIdleWorkers({ maxIdleMs: 10 });
        assert.equal(expired.evictedCount, 1);
      } finally {
        await pool.shutdownAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
