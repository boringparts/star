import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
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
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";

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
        requestedTarget: { harness: "mcode", model: "acme/m1" },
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
        requestedTarget: { harness: "mcode", model: "acme/m1" },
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
        harness: "mcode",
        kind: "gap",
        role: "gap",
        completeness: "missing_gap",
        summary: "Partial stream gap",
      });
      storage.settleTurn({
        turnId: send1.turn.turnId,
        status: "completed",
        observedTarget: {
          harnessVersion: "0.8.8",
          nativeSessionId: "native_ses_1",
        },
        resultText: "Turn 1 done",
        nativeContextRecoverable: true,
      });

      const afterTurn1 = storage.getSessionStatus(created.session.sessionId);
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
        requestedTarget: { harness: "mcode", model: "acme/m1" },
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

      const statusAfterReopen = reopened.getSessionStatus(
        created.session.sessionId,
      );
      const turnsAfterReopen = reopened.listTurnsPage({
        sessionId: created.session.sessionId,
      });
      assert.equal(turnsAfterReopen.ok, true);
      if (!turnsAfterReopen.ok) return;
      assert.equal(turnsAfterReopen.items[0]?.status, "completed");
      assert.equal(turnsAfterReopen.items[0]?.hasTranscriptGap, true);
      assert.equal(statusAfterReopen?.session.summaryStatus, "lost");
      assert.equal(statusAfterReopen?.session.nativeContextRecoverable, true);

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

  void it("retains the worktree if a native continuation starts during forced close", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "star-sm-handoff-"));
    const repo = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    const worktreesDir = path.join(root, "worktrees");
    const storage = new StarStorage({
      dbPath: path.join(stateDir, "star.sqlite"),
      stateDir,
      nodeId: "node-handoff",
    });
    const coordinator = new DaemonCoordinator({
      storage,
      daemonEnv: {
        HOME: root,
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
      },
      dbInitMs: 1,
    });
    try {
      initGitRepo(repo);
      const sessionId = storage.allocateSessionId();
      const prepared = await prepareWorkspace({
        mode: "worktree",
        requestedCwd: repo,
        sessionId,
        worktreesDir,
        ownership: { stateDir, nodeId: storage.nodeId },
      });
      assert.ok(prepared.ok);
      const accepted = storage.acceptInvoke({
        sessionId,
        requestHash: "handoff",
        requestedTarget: { harness: "opencode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: prepared.workspace,
        prompt: "start a command",
        archiveMode: "local_only",
      });
      assert.equal(accepted.kind, "accepted");
      const { turnId } = accepted.turn;
      storage.markTurnDispatchConfirmed(turnId);
      const unsubscribe = coordinator.subscribeMilestoneWakeup(
        sessionId,
        () => {
          unsubscribe();
          assert.equal(storage.getTurn(turnId)?.status, "stopping");
          storage.settleTurn(
            { turnId, status: "completed", resultText: "waiting" },
            { startBackgroundTurn: true },
          );
        },
      );

      const close = await coordinator.closeSession(sessionId, { force: true });
      assert.equal(close.ok, false);
      assert.equal(close.error.body.code, "ACTIVE_TURN_RUNNING");
      const active = storage.getActiveTurnForSession(sessionId);
      assert.ok(active);
      assert.equal(active.backgroundOfTurnId, turnId);
      assert.equal(close.error.body.existingTurnId, active.turnId);
      assert.equal(storage.getSession(sessionId)?.lifecycle, "open");
      assert.ok(existsSync(prepared.workspace.effectiveCwd));

      storage.settleTurn({ turnId: active.turnId, status: "completed" });
      const retry = await coordinator.closeSession(sessionId, { force: true });
      assert.ok(retry.ok);
      assert.equal(existsSync(prepared.workspace.effectiveCwd), false);
    } finally {
      await coordinator.shutdown();
      rmSync(root, { recursive: true, force: true });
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
        const binDir = path.join(rootDir, "bin");
        const worktreesDir = path.join(rootDir, "worktrees");
        const cfgPath = path.join(rootDir, "fake.json");
        initGitRepo(repoDir);
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        installFakeAcpBinaries({ binDir, configPath: cfgPath });
        const sanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
        );
        const isolatedPath = [
          binDir,
          ...(sanitizedPath ? [sanitizedPath] : []),
        ].join(path.delimiter);

        const writeFakeCfg = (cfg: unknown) => {
          writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), "utf8");
        };
        writeFakeCfg({
          harnessVersion: "0.8.8",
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
            PATH: isolatedPath,
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_FAKE_ACP_CONFIG: cfgPath,
          }),
          dbInitMs: 1,
        });

        try {
          // 1. Create worktree session with acme/shared-model effort=high
          const c1 = await coordinator.createSession({
            harness: "mcode",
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
            harnessVersion: "0.8.8",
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
          const detailAfterReject = await coordinator.getSessionStatusLive(
            ses1.sessionId,
          );
          assert.equal(detailAfterReject?.session.summaryStatus, "created");
          assert.equal(detailAfterReject?.session.turnCount, 0);
          assert.equal(existsSync(ses1.workspace.worktreePath), true);

          // Catalog recovers with acme/shared-model -> SAME requestId succeeds!
          writeFakeCfg({
            harnessVersion: "0.8.8",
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
          const closedDetail = await coordinator.getSessionStatusLive(
            ses1.sessionId,
          );
          assert.equal(closedDetail?.latestTurn?.status, "completed");

          // 2. Active turn that ignores interrupt -> close --force escalates to kill process group -> marks `aborted` and cleans worktree
          const invHang = await coordinator.invoke({
            harness: "mcode",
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
            harness: "mcode",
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
          const stillUnknown =
            await coordinator.getSessionStatusLive(unknownSid);
          assert.equal(stillUnknown?.session.lifecycle, "open");
          assert.equal(stillUnknown?.session.summaryStatus, "unknown");
          assert.equal(existsSync(unknownWt), true);

          // gc must NOT delete open/unknown worktrees
          const gcOutcome = await coordinator.runGcOutcome({
            idleWorkerMaxAgeMs: 0,
          });
          assert.equal(gcOutcome.ok, true);
          if (!gcOutcome.ok) return;
          assert.equal(existsSync(unknownWt), true);
          assert.equal(
            gcOutcome.body.removedWorktreePaths.includes(unknownWt),
            false,
          );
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
            harness: "mcode",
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
          harness: "mcode",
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
              harness: "mcode",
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

        // 2. Full DaemonCoordinator race: shutdown() triggered while ACP spawnWorker initialize is pending.
        const repoDir = path.join(rootDir, "repo");
        const stateDir = path.join(rootDir, "state");
        const binDir = path.join(rootDir, "bin-slow-init");
        const worktreesDir = path.join(rootDir, "worktrees");
        initGitRepo(repoDir);
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(binDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });

        const counterFile = path.join(rootDir, "init-count.txt");
        const spawnedPidFile = path.join(rootDir, "spawned-pid.txt");
        const initGateFile = path.join(rootDir, "init-gate.txt");
        const slowInitBin = path.join(binDir, "mcode");

        writeFileSync(
          slowInitBin,
          `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
const modelCfg = [
  {
    id: "model",
    category: "model",
    name: "Model",
    type: "select",
    currentValue: "acme/m1",
    options: [
      {
        value: "acme/m1",
        name: "acme/m1",
        _meta: { "minimax-code/model": { providerId: "acme", modelId: "acme/m1", thinking: { effortOptions: ["low"], defaultEffort: "low" } } },
      },
    ],
  },
];
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const req = JSON.parse(t);
  const sendInit = () => {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      },
    }) + "\\n");
  };
  if (req.method === "initialize") {
    const prev = existsSync(${JSON.stringify(counterFile)})
      ? Number(readFileSync(${JSON.stringify(counterFile)}, "utf8"))
      : 0;
    const next = prev + 1;
    writeFileSync(${JSON.stringify(counterFile)}, String(next), "utf8");
    // init #1 validates target on createSession (caching catalog); sendTurn hits cache,
    // so init #2 is the spawnWorker initialize blocked on initGateFile.
    if (next >= 2) {
      writeFileSync(${JSON.stringify(spawnedPidFile)}, String(process.pid), "utf8");
      const timer = setInterval(() => {
        if (existsSync(${JSON.stringify(initGateFile)})) {
          clearInterval(timer);
          sendInit();
        }
      }, 15);
      return;
    }
    sendInit();
    return;
  }
  if (req.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { sessionId: "nat_slow_1", configOptions: modelCfg },
    }) + "\\n");
    return;
  }
  if (req.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: req.id,
      result: { configOptions: modelCfg },
    }) + "\\n");
    return;
  }
  if (req.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: {} }) + "\\n");
  }
});
`,
          "utf8",
        );
        chmodSync(slowInitBin, 0o755);

        const slowSanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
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
            PATH: [
              binDir,
              ...(slowSanitizedPath ? [slowSanitizedPath] : []),
            ].join(path.delimiter),
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
          }),
          dbInitMs: 1,
        });

        const created = await coordinator.createSession({
          harness: "mcode",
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
            harnessVersion: "0.8.8",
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

        // Create multiple untracked orphan worktrees owned by this node so runGc takes real async git time.
        const orphanPaths: string[] = [];
        for (let i = 0; i < 4; i += 1) {
          const orphanId = `ses_gc_orphan_${String(i)}`;
          const prep = await prepareWorkspace({
            mode: "worktree",
            requestedCwd: repoDir,
            sessionId: orphanId,
            worktreesDir,
            ownership: { stateDir, nodeId: "node-gc-race" },
          });
          assert.equal(prep.ok, true);
          if (prep.ok) {
            orphanPaths.push(prep.workspace.worktreePath!);
          }
        }

        const gcSanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
        );
        const gcBinDir = path.join(rootDir, "bin-gc");
        installFakeAcpBinaries({ binDir: gcBinDir, configPath: cfgPath });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-gc-race",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            PATH: [
              gcBinDir,
              ...(gcSanitizedPath ? [gcSanitizedPath] : []),
            ].join(path.delimiter),
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_FAKE_ACP_CONFIG: cfgPath,
          }),
          dbInitMs: 1,
        });

        try {
          // Prepare a closed session whose retained worktree races with concurrent close(..., { keepWorktree: true }) and runGc.
          const keepTarget = await coordinator.createSession({
            harness: "mcode",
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
          const gcPromise = coordinator.runGcOutcome({ idleWorkerMaxAgeMs: 0 });
          const keepClosePromise = coordinator.closeSession(
            keepTarget.body.session.sessionId,
            { keepWorktree: true },
          );
          const createPromises = [0, 10, 25, 45].map(async (delayMs) => {
            await new Promise((r) => setTimeout(r, delayMs));
            const res = await coordinator.createSession({
              harness: "mcode",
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

          const [gcOutcome, keepRes] = await Promise.all([
            gcPromise,
            keepClosePromise,
            ...createPromises,
          ]);
          assert.equal(gcOutcome.ok, true);
          if (!gcOutcome.ok) return;
          const gcRes = gcOutcome.body;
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
          const keepDetail = await coordinator.getSessionStatusLive(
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
    "keeps repeated close --keep-worktree on terminal unretained sessions idempotent without flipping keepWorktree, clearing reclamation evidence, or re-emitting milestones",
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
            harnessVersion: "0.8.8",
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

        const closeIdemSanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
        );
        const closeBinDir = path.join(rootDir, "bin-close");
        installFakeAcpBinaries({ binDir: closeBinDir, configPath: cfgPath });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-close-idem",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            PATH: [
              closeBinDir,
              ...(closeIdemSanitizedPath ? [closeIdemSanitizedPath] : []),
            ].join(path.delimiter),
            MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
            STAR_FAKE_ACP_CONFIG: cfgPath,
          }),
          dbInitMs: 1,
        });

        try {
          const created = await coordinator.createSession({
            harness: "mcode",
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
          let lastSeenSeq =
            coordinator.getMilestones(sid, {})?.at(-1)?.sequence ?? 0;
          const unsubscribe = coordinator.subscribeMilestoneWakeup(sid, () => {
            for (const event of coordinator.getMilestones(sid, {
              afterSeq: lastSeenSeq,
            }) ?? []) {
              liveEvents.push({ sequence: event.sequence, kind: event.kind });
              lastSeenSeq = event.sequence;
            }
          });

          const firstClose = await coordinator.closeSession(sid, {
            keepWorktree: false,
          });
          assert.equal(firstClose.ok, true);
          if (!firstClose.ok) return;
          assert.equal(firstClose.body.session.lifecycle, "closed");
          assert.equal(firstClose.body.worktreeRetained, false);
          assert.equal(firstClose.body.session.workspace.keepWorktree, false);
          assert.equal("dirty" in firstClose.body.session.workspace, false);
          assert.equal(
            "headCommit" in firstClose.body.session.workspace,
            false,
          );
          assert.ok(
            firstClose.body.session.workspace.reclamation !== undefined,
          );
          assert.equal(
            firstClose.body.session.workspace.reclamation.commitHash,
            created.body.session.workspace.baseCommit,
          );
          assert.equal(
            firstClose.body.reclamation?.commitHash,
            firstClose.body.session.workspace.reclamation.commitHash,
          );
          assert.equal(
            firstClose.body.preservedGitRef,
            firstClose.body.session.workspace.reclamation.preservedGitRef,
          );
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
          assert.deepStrictEqual(
            repeatKeep.body.session.workspace.reclamation,
            firstClose.body.session.workspace.reclamation,
          );
          assert.deepStrictEqual(
            repeatKeep.body.reclamation,
            firstClose.body.reclamation,
          );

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
            repeatForceKeep.body.session.workspace.reclamation,
            firstClose.body.session.workspace.reclamation,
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
              directFinalize.session.workspace.reclamation,
              firstClose.body.session.workspace.reclamation,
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

  void it(
    "prevents evictIdleWorkers from killing a second idle worker that is reused while an earlier worker terminates",
    { timeout: 30_000 },
    async () => {
      const pool = new StdioWorkerPool();
      const makeSlowExitScript = (delayOnEndMs: number) =>
        `process.stdin.resume(); process.stdin.on("end", () => setTimeout(() => process.exit(0), ${String(delayOnEndMs)}));`;

      let w1:
        | Awaited<ReturnType<StdioWorkerPool["acquireWorker"]>>["worker"]
        | undefined;
      let w2:
        | Awaited<ReturnType<StdioWorkerPool["acquireWorker"]>>["worker"]
        | undefined;
      try {
        // Spawn two separate idle workers for the same non-multiplexed harness (`codex`).
        const a1 = await pool.acquireWorker({
          harness: "codex",
          sessionId: "ses_gc_race_1",
          turnId: "trn_gc_race_1",
          spawnWorker: async () => ({
            client: new JsonRpcStdioClient({
              command: process.execPath,
              args: ["-e", makeSlowExitScript(320)],
              cwd: process.cwd(),
              env: {},
            }),
          }),
        });
        const a2 = await pool.acquireWorker({
          harness: "codex",
          sessionId: "ses_gc_race_2",
          turnId: "trn_gc_race_2",
          spawnWorker: async () => ({
            client: new JsonRpcStdioClient({
              command: process.execPath,
              args: ["-e", makeSlowExitScript(20)],
              cwd: process.cwd(),
              env: {},
            }),
          }),
        });
        w1 = a1.worker;
        w2 = a2.worker;
        assert.notEqual(w1.workerId, w2.workerId);
        const w1Pid = w1.client.pid!;
        const w2Pid = w2.client.pid!;

        // Both workers now have activeTurnIds.size === 0 and an expired idleSince for maxIdleMs: 0.
        pool.finishTurn(w1, "trn_gc_race_1");
        pool.finishTurn(w2, "trn_gc_race_2");
        assert.equal(w1.client.isAlive, true);
        assert.equal(w2.client.isAlive, true);

        // Start GC eviction with maxIdleMs: 0; w1 takes ~320ms to terminate.
        const gcPromise = pool.evictIdleWorkers({
          harness: "codex",
          maxIdleMs: 0,
        });

        // While gc is awaiting w1 termination (~40ms in), reuse w2 for its owning session.
        await new Promise((r) => setTimeout(r, 40));
        const reused = await pool.acquireWorker({
          harness: "codex",
          sessionId: "ses_gc_race_2",
          turnId: "trn_gc_race_reuse",
          spawnWorker: async () => ({
            client: new JsonRpcStdioClient({
              command: process.execPath,
              args: ["-e", makeSlowExitScript(20)],
              cwd: process.cwd(),
              env: {},
            }),
          }),
        });
        assert.equal(reused.worker.workerId, w2.workerId);
        assert.equal(reused.cacheHit, true);

        const gcRes = await gcPromise;
        // w1 must be evicted, while reused w2 MUST NOT be terminated out from under trn_gc_race_reuse!
        assert.equal(gcRes.evictedCount, 1);
        assert.deepStrictEqual(gcRes.evictedPids, [w1Pid]);
        assert.equal(w1.client.isAlive, false);
        assert.equal(w2.client.isAlive, true);
        assert.notEqual(
          pool.findWorkerForActiveTurn("trn_gc_race_reuse"),
          undefined,
        );
        assert.equal(w2.client.pid, w2Pid);

        pool.finishTurn(reused.worker, "trn_gc_race_reuse");
      } finally {
        await pool.shutdownAll();
      }
    },
  );

  void it(
    "returns immediately from waitForTurns on pre-aborted signals and drains active waiters cleanly on beginControlledShutdown and shutdown without post-close SQLite errors",
    { timeout: 15_000 },
    async () => {
      const makeCoord = (suffix: string) => {
        const rootDir = mkdtempSync(
          path.join(tmpdir(), `star-sm-wait-${suffix}-`),
        );
        const stateDir = path.join(rootDir, "state");
        const worktreesDir = path.join(rootDir, "worktrees");
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: `node-wait-${suffix}`,
          minFreeDiskBytes: 0,
        });
        const accepted = storage.acceptInvoke({
          requestId: `req-wait-${suffix}`,
          requestHash: `hash-wait-${suffix}`,
          requestedTarget: { harness: "mcode", model: "acme/m1" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: rootDir,
            effectiveCwd: rootDir,
            keepWorktree: false,
            worktreeRetained: false,
          },
          prompt: "long running turn",
          archiveMode: "local_only",
        });
        assert.equal(accepted.kind, "accepted");
        if (accepted.kind !== "accepted") {
          throw new Error("Expected accepted invoke");
        }
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: stateDir,
            STAR_STATE_DIR: stateDir,
            STAR_WORKTREES_DIR: worktreesDir,
          }),
          dbInitMs: 1,
        });
        return {
          rootDir,
          coordinator,
          turnId: accepted.turn.turnId,
        };
      };

      const unhandledRejections: unknown[] = [];
      const onUnhandled = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      process.on("unhandledRejection", onUnhandled);

      const case1 = makeCoord("preabort");
      const case2 = makeCoord("shutdown");
      try {
        // 1. Pre-aborted signal returns snapshot immediately with zero lingering waiters.
        const preAborted = new AbortController();
        preAborted.abort("already-aborted");
        const preStart = Date.now();
        const preRes = await case1.coordinator.waitForTurns(
          { targets: [case1.turnId], mode: "all", timeoutMs: 10_000 },
          preAborted.signal,
        );
        assert.ok(
          Date.now() - preStart < 1000,
          "Pre-aborted waitForTurns must return immediately instead of waiting for timeoutMs",
        );
        assert.equal(preRes.ok, true);
        if (preRes.ok) {
          assert.equal(preRes.body.satisfied, false);
          assert.equal(preRes.body.timedOut, false);
          assert.deepStrictEqual(preRes.body.pendingTurnIds, [case1.turnId]);
        }
        assert.deepStrictEqual(case1.coordinator.getActiveWaiterTurnIds(), []);

        // 2. Active waiter drains immediately when beginControlledShutdown() starts, and subsequent waitForTurns while shutting down returns immediately.
        const waitDrainPromise = case1.coordinator.waitForTurns({
          targets: [case1.turnId],
          mode: "all",
          timeoutMs: 10_000,
        });
        const drainDeadline = Date.now() + 2000;
        while (
          !case1.coordinator.getActiveWaiterTurnIds().includes(case1.turnId) &&
          Date.now() < drainDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.deepStrictEqual(case1.coordinator.getActiveWaiterTurnIds(), [
          case1.turnId,
        ]);

        const drainStart = Date.now();
        await case1.coordinator.beginControlledShutdown();
        const drainRes = await waitDrainPromise;
        assert.ok(
          Date.now() - drainStart < 1000,
          "beginControlledShutdown must immediately wake active turn waiters",
        );
        assert.equal(drainRes.ok, true);
        if (drainRes.ok) {
          assert.equal(drainRes.body.satisfied, false);
          assert.equal(drainRes.body.timedOut, false);
          assert.deepStrictEqual(drainRes.body.pendingTurnIds, [case1.turnId]);
        }
        assert.deepStrictEqual(case1.coordinator.getActiveWaiterTurnIds(), []);

        const postBeginStart = Date.now();
        const postBeginRes = await case1.coordinator.waitForTurns({
          targets: [case1.turnId],
          mode: "all",
          timeoutMs: 10_000,
        });
        assert.ok(Date.now() - postBeginStart < 1000);
        assert.equal(postBeginRes.ok, true);
        if (postBeginRes.ok) {
          assert.equal(postBeginRes.body.satisfied, false);
          assert.equal(postBeginRes.body.timedOut, false);
        }
        assert.deepStrictEqual(case1.coordinator.getActiveWaiterTurnIds(), []);
        await case1.coordinator.shutdown();

        // 3. Active waiter drains before storage closes in shutdown() with zero post-close SQLite errors.
        const waitShutdownPromise = case2.coordinator.waitForTurns({
          targets: [case2.turnId],
          mode: "all",
          timeoutMs: 10_000,
        });
        const sdDeadline = Date.now() + 2000;
        while (
          !case2.coordinator.getActiveWaiterTurnIds().includes(case2.turnId) &&
          Date.now() < sdDeadline
        ) {
          await new Promise((r) => setTimeout(r, 10));
        }
        assert.deepStrictEqual(case2.coordinator.getActiveWaiterTurnIds(), [
          case2.turnId,
        ]);

        const sdStart = Date.now();
        await case2.coordinator.shutdown();
        const sdRes = await waitShutdownPromise;
        assert.ok(
          Date.now() - sdStart < 1000,
          "shutdown() must drain active turn waiters promptly before closing storage",
        );
        assert.equal(sdRes.ok, true);
        if (sdRes.ok) {
          assert.equal(sdRes.body.satisfied, false);
          assert.equal(sdRes.body.timedOut, false);
          assert.deepStrictEqual(sdRes.body.pendingTurnIds, [case2.turnId]);
        }
        assert.deepStrictEqual(case2.coordinator.getActiveWaiterTurnIds(), []);
        await new Promise((r) => setTimeout(r, 50));
        assert.deepStrictEqual(unhandledRejections, []);
      } finally {
        process.off("unhandledRejection", onUnhandled);
        await case1.coordinator.shutdown().catch(() => {});
        await case2.coordinator.shutdown().catch(() => {});
        rmSync(case1.rootDir, { recursive: true, force: true });
        rmSync(case2.rootDir, { recursive: true, force: true });
      }
    },
  );
});
