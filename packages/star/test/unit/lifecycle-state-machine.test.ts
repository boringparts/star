import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  JsonRpcStdioClient,
  StdioWorkerPool,
} from "../../src/adapters/jsonrpc-stdio.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { prepareWorkspace } from "../../src/worktree/manager.ts";
import { sanitizeIsolatedBaseEnv } from "../support/codex-test-env.ts";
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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

  void it(
    "respects maxIdleMs in StdioWorkerPool.evictIdleWorkers and coordinator create/send/close-force/gc invariants",
    { timeout: 30_000 },
    async () => {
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
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_TEST_FAKE_HARNESS: fakeHarnessBinPath,
            STAR_TEST_FAKE_HARNESS_CONFIG: cfgPath,
          }),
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
          const detailAfterReject = coordinator.getSessionDetail(
            ses1.sessionId,
          );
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
          const forceCloseIdle = await coordinator.closeSession(
            ses1.sessionId,
            {
              force: true,
            },
          );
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
    },
  );

  void it(
    "terminates in-flight spawnWorker children on pool.shutdownAll() and coordinator.shutdown() with zero process leaks",
    { timeout: 30_000 },
    async () => {
      const rootDir = mkdtempSync(
        path.join(tmpdir(), "star-sm-shutdown-race-"),
      );
      try {
        // 1. Direct StdioWorkerPool race: shutdownAll() triggered while spawnWorker is awaiting.
        const pool = new StdioWorkerPool();
        let releaseSpawn!: () => void;
        const spawnGate = new Promise<void>((resolve) => {
          releaseSpawn = resolve;
        });
        let notifySpawnEntered!: () => void;
        const spawnEntered = new Promise<void>((resolve) => {
          notifySpawnEntered = resolve;
        });
        let spawnedClient: JsonRpcStdioClient | undefined;

        const acquirePromise = pool.acquireWorker({
          harness: "fake",
          sessionId: "ses_race",
          turnId: "trn_race",
          spawnWorker: async () => {
            spawnedClient = new JsonRpcStdioClient({
              command: process.execPath,
              args: ["-e", "setInterval(() => {}, 10000)"],
              cwd: rootDir,
              env: { PATH: process.env.PATH ?? "" },
            });
            notifySpawnEntered();
            await spawnGate;
            return { client: spawnedClient };
          },
        });

        await spawnEntered;
        assert.ok(spawnedClient?.pid !== undefined && spawnedClient.pid > 0);
        const childPid = spawnedClient.pid;
        assert.equal(isPidAlive(childPid), true);

        const shutdownPromise = pool.shutdownAll();
        await assert.rejects(
          () =>
            pool.acquireWorker({
              harness: "fake",
              sessionId: "ses_race_2",
              turnId: "trn_race_2",
              spawnWorker: async () => {
                throw new Error("should not run after shutdown");
              },
            }),
          /shutting down/u,
        );

        releaseSpawn();
        await assert.rejects(() => acquirePromise, /shutting down/u);
        await shutdownPromise;

        assert.deepStrictEqual(pool.stats.managedProcesses, []);
        assert.equal(isPidAlive(childPid), false);

        // 2. Full DaemonCoordinator race: shutdown() triggered while fake harness spawnWorker initialize is pending.
        const repoDir = path.join(rootDir, "repo");
        const stateDir = path.join(rootDir, "state");
        const worktreesDir = path.join(rootDir, "worktrees");
        initGitRepo(repoDir);
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });

        const counterFile = path.join(rootDir, "init-count.txt");
        const spawnedPidFile = path.join(rootDir, "spawned-pid.txt");
        const initGateFile = path.join(rootDir, "init-gate.txt");
        const slowInitScript = path.join(rootDir, "slow-init-harness.ts");

        writeFileSync(
          slowInitScript,
          `
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const req = JSON.parse(t);
  if (req.method === "initialize") {
    const prev = existsSync(${JSON.stringify(counterFile)})
      ? Number(readFileSync(${JSON.stringify(counterFile)}, "utf8"))
      : 0;
    const next = prev + 1;
    writeFileSync(${JSON.stringify(counterFile)}, String(next), "utf8");
    if (next >= 3) {
      writeFileSync(${JSON.stringify(spawnedPidFile)}, String(process.pid), "utf8");
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(initGateFile)})) {
          clearInterval(timer);
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: req.id,
            result: {
              harnessVersion: "slow-init-1.0",
              authenticated: true,
              models: [{ model: "acme/m1", provider: "acme", supportedEfforts: ["low"], defaultEffort: "low", enabled: true }],
            },
          }) + "\\n");
        }
      }, 15);
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        harnessVersion: "slow-init-1.0",
        authenticated: true,
        models: [{ model: "acme/m1", provider: "acme", supportedEfforts: ["low"], defaultEffort: "low", enabled: true }],
      },
    }) + "\\n");
  }
});
`,
          "utf8",
        );

        const dbPath = path.join(stateDir, "star.sqlite");
        const storage = new StarStorage({
          dbPath,
          stateDir,
          nodeId: "node-race",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_TEST_FAKE_HARNESS: slowInitScript,
          }),
          dbInitMs: 1,
        });

        const created = await coordinator.createSession({
          harness: "fake",
          model: "acme/m1",
          workspace: "inherit",
          cwd: repoDir,
        });
        assert.equal(created.ok, true);
        if (!created.ok) return;

        const sent = await coordinator.sendTurn(
          created.body.session.sessionId,
          {
            prompt: "race-during-spawn",
          },
        );
        assert.equal(sent.ok, true);
        if (!sent.ok) return;

        const deadline = Date.now() + 5000;
        while (!existsSync(spawnedPidFile) && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(existsSync(spawnedPidFile), true);
        const coordinatorSpawnPid = Number(
          readFileSync(spawnedPidFile, "utf8").trim(),
        );
        assert.ok(coordinatorSpawnPid > 0);
        assert.equal(isPidAlive(coordinatorSpawnPid), true);

        const coordShutdown = coordinator.shutdown();
        await new Promise((r) => setTimeout(r, 30));
        writeFileSync(initGateFile, "go\n", "utf8");
        await coordShutdown;

        assert.equal(isPidAlive(coordinatorSpawnPid), false);

        // Verify turn was settled cleanly before storage closed (no lingering active row).
        const verifyStorage = new StarStorage({
          dbPath,
          stateDir,
          nodeId: "node-race",
        });
        const turnAfter = verifyStorage.getTurn(sent.body.turn.turnId);
        assert.equal(turnAfter?.status, "failed");
        verifyStorage.close();
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "does not delete concurrently created session worktrees during orphan GC and serializes retained worktree reclamation with closeSession",
    { timeout: 30_000 },
    async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sm-gc-race-"));
      try {
        const repoDir = path.join(rootDir, "repo");
        const stateDir = path.join(rootDir, "state");
        const worktreesDir = path.join(rootDir, "worktrees");
        const cfgPath = path.join(rootDir, "fake.json");
        initGitRepo(repoDir);
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        writeFileSync(
          cfgPath,
          JSON.stringify({
            harnessVersion: "fake-1.0.0",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
          }),
          "utf8",
        );

        // Create multiple untracked orphan worktrees so runGc takes real async git time.
        const orphanPaths: string[] = [];
        for (let i = 0; i < 4; i += 1) {
          const orphanId = `ses_gc_orphan_${String(i)}`;
          const prep = await prepareWorkspace({
            mode: "worktree",
            requestedCwd: repoDir,
            sessionId: orphanId,
            worktreesDir,
          });
          assert.equal(prep.ok, true);
          if (prep.ok) {
            orphanPaths.push(prep.workspace.worktreePath!);
          }
        }

        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-gc-race",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_TEST_FAKE_HARNESS: fakeHarnessBinPath,
            STAR_TEST_FAKE_HARNESS_CONFIG: cfgPath,
          }),
          dbInitMs: 1,
        });

        try {
          // Prepare a closed session whose retained worktree races with concurrent close(..., { keepWorktree: true }) and runGc.
          const keepTarget = await coordinator.createSession({
            harness: "fake",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: repoDir,
          });
          assert.equal(keepTarget.ok, true);
          if (!keepTarget.ok) return;
          const keepWt = keepTarget.body.session.workspace.worktreePath!;
          writeFileSync(path.join(keepWt, "note.txt"), "keep\n", "utf8");
          const firstClose = await coordinator.closeSession(
            keepTarget.body.session.sessionId,
            { keepWorktree: false },
          );
          assert.equal(firstClose.ok, true);
          // Remove dirty file so gc would reclaim unless keepWorktree=true wins under session lock.
          rmSync(path.join(keepWt, "note.txt"));

          const createdWorktreePaths: string[] = [];
          const gcPromise = coordinator.runGc({ idleWorkerMaxAgeMs: 0 });
          const keepClosePromise = coordinator.closeSession(
            keepTarget.body.session.sessionId,
            { keepWorktree: true },
          );
          const createPromises = [0, 10, 25, 45].map(async (delayMs) => {
            await new Promise((r) => setTimeout(r, delayMs));
            const res = await coordinator.createSession({
              harness: "fake",
              model: "acme/shared-model",
              workspace: "worktree",
              cwd: repoDir,
            });
            assert.equal(res.ok, true);
            if (res.ok) {
              createdWorktreePaths.push(
                res.body.session.workspace.worktreePath!,
              );
            }
          });

          const [gcRes, keepRes] = await Promise.all([
            gcPromise,
            keepClosePromise,
            ...createPromises,
          ]);
          assert.equal(keepRes.ok, true);
          for (const wt of createdWorktreePaths) {
            assert.equal(
              existsSync(wt),
              true,
              `Concurrent create worktree ${wt} must never be removed by gc`,
            );
            assert.equal(gcRes.removedWorktreePaths.includes(wt), false);
          }
          for (const op of orphanPaths) {
            assert.equal(existsSync(op), false);
            assert.equal(gcRes.removedWorktreePaths.includes(op), true);
          }
          // Re-running gc still respects keepWorktree=true if it landed first, or if gc ran first under session lock, close idempotently reflects reality without contradiction.
          const keepDetail = coordinator.getSessionDetail(
            keepTarget.body.session.sessionId,
          );
          assert.ok(keepDetail !== undefined);
          assert.equal(
            existsSync(keepWt),
            keepDetail.session.workspace.worktreeRetained,
          );
        } finally {
          await coordinator.shutdown();
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "keeps repeated close --keep-worktree on terminal unretained sessions idempotent without flipping keepWorktree, clearing dirty state, or re-emitting milestones",
    { timeout: 30_000 },
    async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sm-close-idem-"));
      try {
        const repoDir = path.join(rootDir, "repo");
        const stateDir = path.join(rootDir, "state");
        const worktreesDir = path.join(rootDir, "worktrees");
        const cfgPath = path.join(rootDir, "fake.json");
        initGitRepo(repoDir);
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        writeFileSync(
          cfgPath,
          JSON.stringify({
            harnessVersion: "fake-1.0.0",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
          }),
          "utf8",
        );

        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-close-idem",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_TEST_FAKE_HARNESS: fakeHarnessBinPath,
            STAR_TEST_FAKE_HARNESS_CONFIG: cfgPath,
          }),
          dbInitMs: 1,
        });

        try {
          const created = await coordinator.createSession({
            harness: "fake",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: repoDir,
          });
          assert.equal(created.ok, true);
          if (!created.ok) return;
          const sid = created.body.session.sessionId;
          const wtPath = created.body.session.workspace.worktreePath!;
          writeFileSync(
            path.join(wtPath, "ignored-only.ignored"),
            "temp\n",
            "utf8",
          );

          const liveEvents: {
            readonly sequence: number;
            readonly kind: string;
          }[] = [];
          const unsubscribe = coordinator.subscribeMilestones(sid, (event) => {
            liveEvents.push({ sequence: event.sequence, kind: event.kind });
          });

          const firstClose = await coordinator.closeSession(sid, {
            keepWorktree: false,
          });
          assert.equal(firstClose.ok, true);
          if (!firstClose.ok) return;
          assert.equal(firstClose.body.session.lifecycle, "closed");
          assert.equal(firstClose.body.worktreeRetained, false);
          assert.equal(firstClose.body.session.workspace.keepWorktree, false);
          assert.deepStrictEqual(firstClose.body.session.workspace.dirty, {
            staged: false,
            unstaged: false,
            untrackedProtected: false,
            ignoredOnly: true,
          });
          assert.equal(existsSync(wtPath), false);
          assert.equal(liveEvents.length, 1);
          assert.equal(liveEvents[0]?.kind, "session.closed");

          // Repeated close with --keep-worktree and --force must remain idempotent and emit zero duplicate milestones.
          const repeatKeep = await coordinator.closeSession(sid, {
            keepWorktree: true,
          });
          assert.equal(repeatKeep.ok, true);
          if (!repeatKeep.ok) return;
          assert.equal(repeatKeep.body.session.lifecycle, "closed");
          assert.equal(repeatKeep.body.worktreeRetained, false);
          assert.equal(repeatKeep.body.session.workspace.keepWorktree, false);
          assert.deepStrictEqual(repeatKeep.body.session.workspace.dirty, {
            staged: false,
            unstaged: false,
            untrackedProtected: false,
            ignoredOnly: true,
          });

          const repeatForceKeep = await coordinator.closeSession(sid, {
            force: true,
            keepWorktree: true,
          });
          assert.equal(repeatForceKeep.ok, true);
          if (!repeatForceKeep.ok) return;
          assert.equal(repeatForceKeep.body.session.lifecycle, "closed");
          assert.equal(repeatForceKeep.body.worktreeRetained, false);
          assert.equal(
            repeatForceKeep.body.session.workspace.keepWorktree,
            false,
          );
          assert.deepStrictEqual(
            repeatForceKeep.body.session.workspace.dirty,
            firstClose.body.session.workspace.dirty,
          );
          assert.equal(liveEvents.length, 1);
          unsubscribe();

          // Storage-level direct check as well.
          const directFinalize = storage.finalizeCloseSession({
            sessionId: sid,
            lifecycle: "aborted",
            keepWorktree: true,
            worktreeRetained: false,
          });
          assert.equal(directFinalize.kind, "closed");
          if (directFinalize.kind === "closed") {
            assert.equal(directFinalize.changed, false);
            assert.equal(directFinalize.milestone, undefined);
            assert.equal(directFinalize.session.lifecycle, "closed");
            assert.equal(directFinalize.session.workspace.keepWorktree, false);
            assert.deepStrictEqual(
              directFinalize.session.workspace.dirty,
              firstClose.body.session.workspace.dirty,
            );
          }
        } finally {
          await coordinator.shutdown();
        }
      } finally {
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );
});
