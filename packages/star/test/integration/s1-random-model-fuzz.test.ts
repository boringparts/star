import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

import { deriveAgentSessionSummary } from "@star/protocol";

import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { fakeHarnessBinPath } from "../support/test-harness.ts";

function hashSeed(seed: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function createRng(seed: string): () => number {
  let state = hashSeed(seed) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, encoding: "utf8" }).trim();
}

type RefSessionModel = {
  readonly sessionId: string;
  readonly workspaceMode: "worktree" | "inherit";
  readonly worktreePath?: string;
  readonly baseCommit?: string;
  lifecycle: "open" | "closed" | "aborted";
  turnCount: number;
  recoverable: boolean;
  keepWorktree: boolean;
  hasProtectedDirty: boolean;
  hasCommittedBeyondBase: boolean;
  worktreeRetained: boolean;
  preservedGitRef?: string;
};

type TraceEntry = {
  readonly wave: number;
  readonly action: string;
  readonly detail: Record<string, unknown>;
};

void describe("S1 seeded concurrent reference-model differential fuzzing", () => {
  void it("preserves session lifecycle, concurrency, idempotency, cold-resume, and worktree invariants under randomized out-of-order execution", async (t) => {
    const seed = process.env.STAR_TEST_SEED ?? "star-s1-seed-20261213";
    const rng = createRng(seed);
    const trace: TraceEntry[] = [];
    const pickInt = (maxExclusive: number) => Math.floor(rng() * maxExclusive);
    const pickOne = <T>(items: readonly T[]): T =>
      items[pickInt(items.length)]!;

    const rootDir = mkdtempSync(path.join(tmpdir(), "star-s1-fuzz-"));
    const repoDir = path.join(rootDir, "repo");
    const stateDir = path.join(rootDir, "state");
    const worktreesDir = path.join(rootDir, "worktrees");
    const cfgPath = path.join(rootDir, "fake.json");
    const sessionsFile = path.join(rootDir, "fake-sessions.json");
    const dbPath = path.join(stateDir, "star.sqlite");

    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(worktreesDir, { recursive: true });
    git(repoDir, "init", "-q");
    git(repoDir, "config", "user.email", "fuzz@star.local");
    git(repoDir, "config", "user.name", "Fuzz Test");
    writeFileSync(path.join(repoDir, ".gitignore"), "*.ignored\n", "utf8");
    writeFileSync(path.join(repoDir, "README.md"), "# fuzz repo\n", "utf8");
    git(repoDir, "add", ".");
    git(repoDir, "commit", "-q", "-m", "init");

    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          harnessVersion: "fake-1.0.0",
          authenticated: true,
          sessionsFile,
          emitHistoryReplayOnResume: true,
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
            {
              matchPromptIncludes: "slow",
              delayMs: 90,
              appendHistoryToResult: true,
              resultText: "fuzz-slow-done",
            },
            {
              matchPromptIncludes: "unrec-fail",
              failTurn: {
                code: "harness_error",
                message: "Fuzz fatal Turn 1 failure",
                nativeContextRecoverable: false,
              },
            },
            {
              matchPromptIncludes: "hang",
              hangUntilInterrupt: true,
            },
            {
              appendHistoryToResult: true,
              resultText: "fuzz-ok",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const makeCoordinator = () => {
      const storage = new StarStorage({
        dbPath,
        stateDir,
        nodeId: "node-fuzz",
      });
      storage.reconcileInflightTurnsOnStartup();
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
      return { storage, coordinator };
    };

    let { coordinator } = makeCoordinator();
    const modelMap = new Map<string, RefSessionModel>();
    const createReqCache = new Map<
      string,
      { readonly sessionId: string; readonly hashKey: string }
    >();
    const sendReqCache = new Map<
      string,
      {
        readonly sessionId: string;
        readonly turnId: string;
        readonly prompt: string;
      }
    >();

    const verifyAllInvariants = (wave: number) => {
      for (const [sid, ref] of modelMap) {
        const detail = coordinator.getSessionDetail(sid);
        assert.ok(
          detail !== undefined,
          `Session ${sid} missing at wave ${wave}`,
        );
        const { session, turns } = detail;

        // 1. Summary status matches canonical formula.
        assert.equal(
          session.summaryStatus,
          deriveAgentSessionSummary(
            session.lifecycle,
            detail.latestTurn?.status,
          ),
        );

        // 2. Monotonic closed/aborted lifecycle.
        if (ref.lifecycle !== "open") {
          assert.equal(session.lifecycle, ref.lifecycle);
        }

        // 3. Single active turn mutex per session.
        const activeCount = turns.filter(
          (turn) =>
            turn.status === "running" ||
            turn.status === "stopping" ||
            turn.status === "unknown",
        ).length;
        assert.ok(
          activeCount <= 1,
          `Session ${sid} exceeded active turn mutex: activeCount=${String(activeCount)}`,
        );

        // 4. Worktree existence matches tracked worktreeRetained & repo preservation rules.
        if (
          ref.workspaceMode === "worktree" &&
          ref.worktreePath !== undefined
        ) {
          assert.equal(
            existsSync(ref.worktreePath),
            session.workspace.worktreeRetained,
          );
          if (
            session.lifecycle === "open" ||
            ref.keepWorktree ||
            ref.hasProtectedDirty
          ) {
            assert.equal(
              session.workspace.worktreeRetained,
              true,
              `Worktree ${ref.worktreePath} must stay retained while open/keep/dirty`,
            );
          }
          if (
            !session.workspace.worktreeRetained &&
            ref.hasCommittedBeyondBase
          ) {
            assert.ok(session.workspace.preservedGitRef !== undefined);
            const shown = git(
              repoDir,
              "rev-parse",
              session.workspace.preservedGitRef,
            );
            assert.ok(shown.length >= 7);
          }
        }
        assert.equal(
          existsSync(repoDir),
          true,
          "Main repo directory must never be removed",
        );
      }
    };

    let reqSeq = 0;
    const nextReqId = (prefix: string) => {
      reqSeq += 1;
      return `${prefix}-${seed}-${String(reqSeq)}`;
    };

    try {
      const totalWaves = 24;
      for (let wave = 1; wave <= totalWaves; wave += 1) {
        const opCount = 2 + pickInt(3);
        const waveTasks: Promise<void>[] = [];

        for (let i = 0; i < opCount; i += 1) {
          const allSids = [...modelMap.keys()];
          const roll = rng();

          if (allSids.length < 3 || roll < 0.18) {
            // Create new session (possibly replaying/conflicting idempotency requestId)
            waveTasks.push(
              (async () => {
                const useReplay = createReqCache.size > 0 && rng() < 0.25;
                const mode =
                  rng() < 0.7 ? ("worktree" as const) : ("inherit" as const);
                let reqId = nextReqId("cr");
                let reqMode = mode;
                if (useReplay) {
                  const cached = pickOne([...createReqCache.entries()]);
                  reqId = cached[0];
                  reqMode =
                    cached[1].hashKey === "worktree" ? "worktree" : "inherit";
                }
                trace.push({
                  wave,
                  action: "create",
                  detail: { reqId, mode: reqMode },
                });
                const res = await coordinator.createSession({
                  harness: "fake",
                  model: "acme/shared-model",
                  workspace: reqMode,
                  cwd: repoDir,
                  requestId: reqId,
                });
                if (useReplay) {
                  const cached = createReqCache.get(reqId)!;
                  assert.equal(res.ok, true);
                  if (res.ok) {
                    assert.equal(res.body.session.sessionId, cached.sessionId);
                    assert.equal(res.body.idempotentReplay, true);
                  }
                } else if (res.ok) {
                  const ses = res.body.session;
                  createReqCache.set(reqId, {
                    sessionId: ses.sessionId,
                    hashKey: reqMode,
                  });
                  modelMap.set(ses.sessionId, {
                    sessionId: ses.sessionId,
                    workspaceMode: reqMode,
                    ...(ses.workspace.worktreePath !== undefined
                      ? { worktreePath: ses.workspace.worktreePath }
                      : {}),
                    ...(ses.workspace.baseCommit !== undefined
                      ? { baseCommit: ses.workspace.baseCommit }
                      : {}),
                    lifecycle: "open",
                    turnCount: 0,
                    recoverable: false,
                    keepWorktree: false,
                    hasProtectedDirty: false,
                    hasCommittedBeyondBase: false,
                    worktreeRetained: reqMode === "worktree",
                  });
                }
              })(),
            );
          } else if (roll < 0.62) {
            // Concurrent send (valid prompt, unrecoverable Turn-1 fail prompt, replay, or conflict)
            const sid = pickOne(allSids);
            const ref = modelMap.get(sid)!;
            waveTasks.push(
              (async () => {
                const promptChoices =
                  ref.turnCount === 0 && rng() < 0.15
                    ? ["unrec-fail"]
                    : ["fuzz-slow", "fuzz-fast", "hang-prompt"];
                const prompt = pickOne(promptChoices);
                const reqId = nextReqId("sd");
                trace.push({
                  wave,
                  action: "send",
                  detail: { sid, prompt, reqId },
                });
                const res = await coordinator.sendTurn(sid, {
                  prompt,
                  requestId: reqId,
                });
                if (res.ok) {
                  sendReqCache.set(reqId, {
                    sessionId: sid,
                    turnId: res.body.turn.turnId,
                    prompt,
                  });
                  if (!res.body.idempotentReplay) {
                    ref.turnCount += 1;
                    ref.recoverable = prompt !== "unrec-fail";
                  }
                  // Verify same-requestId replay returns exact same turnId, mismatch returns 409.
                  if (rng() < 0.5) {
                    const replay = await coordinator.sendTurn(sid, {
                      prompt,
                      requestId: reqId,
                    });
                    assert.equal(replay.ok, true);
                    if (replay.ok) {
                      assert.equal(
                        replay.body.turn.turnId,
                        res.body.turn.turnId,
                      );
                      assert.equal(replay.body.idempotentReplay, true);
                    }
                    const conflict = await coordinator.sendTurn(sid, {
                      prompt: `${prompt}-mutated`,
                      requestId: reqId,
                    });
                    assert.equal(conflict.ok, false);
                    if (!conflict.ok) {
                      assert.equal(conflict.error.status, 409);
                    }
                  }
                } else {
                  assert.ok(
                    res.error.status === 409 || res.error.status === 422,
                    `Unexpected send error status ${String(res.error.status)}`,
                  );
                }
              })(),
            );
          } else if (roll < 0.78) {
            // Interrupt or Wait
            const sid = pickOne(allSids);
            waveTasks.push(
              (async () => {
                if (rng() < 0.5) {
                  trace.push({ wave, action: "interrupt", detail: { sid } });
                  const res = await coordinator.interruptByTarget(sid);
                  if (!res.ok) {
                    assert.equal(res.error.status, 409);
                  }
                } else {
                  trace.push({ wave, action: "wait", detail: { sid } });
                  await coordinator.waitForTurns({
                    targets: [sid],
                    mode: "all",
                    timeoutMs: 250,
                  });
                }
              })(),
            );
          } else if (roll < 0.9) {
            // Worktree git state mutation on open retained worktree
            const wtRefs = [...modelMap.values()].filter(
              (r) =>
                r.lifecycle === "open" &&
                r.workspaceMode === "worktree" &&
                r.worktreePath !== undefined &&
                existsSync(r.worktreePath),
            );
            if (wtRefs.length > 0) {
              const ref = pickOne(wtRefs);
              const wtPath = ref.worktreePath!;
              const subAction = pickInt(3);
              trace.push({
                wave,
                action: "git_mutate",
                detail: { sid: ref.sessionId, subAction },
              });
              if (subAction === 0) {
                writeFileSync(
                  path.join(wtPath, `dirty-${String(wave)}.txt`),
                  "dirty\n",
                  "utf8",
                );
                ref.hasProtectedDirty = true;
              } else if (subAction === 1) {
                writeFileSync(
                  path.join(wtPath, `temp-${String(wave)}.ignored`),
                  "ignored\n",
                  "utf8",
                );
              } else if (subAction === 2 && ref.hasProtectedDirty) {
                git(wtPath, "add", ".");
                git(
                  wtPath,
                  "commit",
                  "-q",
                  "-m",
                  `fuzz-commit-w${String(wave)}`,
                );
                ref.hasProtectedDirty = false;
                ref.hasCommittedBeyondBase = true;
              }
            }
          } else {
            // Close / Kill / GC
            const sid = pickOne(allSids);
            const ref = modelMap.get(sid)!;
            const force = rng() < 0.45;
            const keepWorktree = rng() < 0.3;
            waveTasks.push(
              (async () => {
                trace.push({
                  wave,
                  action: force ? "kill" : "close",
                  detail: { sid, force, keepWorktree },
                });
                const activeBefore =
                  coordinator.getSessionDetail(sid)?.latestTurn?.status;
                const closed = await coordinator.closeSession(sid, {
                  force,
                  keepWorktree,
                });
                if (closed.ok) {
                  const prevLifecycle = ref.lifecycle;
                  ref.lifecycle = closed.body.session.lifecycle as
                    | "closed"
                    | "aborted";
                  assert.ok(
                    ref.lifecycle === "closed" || ref.lifecycle === "aborted",
                  );
                  if (prevLifecycle === "open" && !force) {
                    assert.notEqual(activeBefore, "running");
                  }
                  if (keepWorktree) {
                    ref.keepWorktree = true;
                  }
                  ref.worktreeRetained = closed.body.worktreeRetained;
                } else {
                  assert.equal(closed.error.status, 409);
                }
              })(),
            );
          }
        }

        await Promise.all(waveTasks);
        verifyAllInvariants(wave);

        // Periodically run GC (`idleWorkerMaxAgeMs: 0`) to force cold `session/resume` on subsequent sends!
        if (wave % 6 === 0) {
          trace.push({ wave, action: "gc", detail: { idleWorkerMaxAgeMs: 0 } });
          await coordinator.runGc({ idleWorkerMaxAgeMs: 0 });
          verifyAllInvariants(wave);
        }

        // Mid-run daemon restart simulation (`wave === 12`) to test cold storage reopen + reconcile + cold resume.
        if (wave === 12) {
          trace.push({ wave, action: "daemon_restart", detail: {} });
          await coordinator.shutdown();
          ({ coordinator } = makeCoordinator());
          for (const [sid, ref] of modelMap) {
            const detail = coordinator.getSessionDetail(sid);
            if (detail?.session.lifecycle !== undefined) {
              ref.lifecycle = detail.session.lifecycle;
            }
          }
          verifyAllInvariants(wave);
        }
      }

      // Final settle + force-close everything + GC cleanup check.
      for (const sid of modelMap.keys()) {
        const res = await coordinator.closeSession(sid, { force: true });
        assert.equal(res.ok, true);
      }
      await coordinator.runGc({ idleWorkerMaxAgeMs: 0 });
      verifyAllInvariants(999);
    } catch (error) {
      t.diagnostic(
        `S1 fuzz failure with STAR_TEST_SEED=${seed}\nTrace:\n${JSON.stringify(trace, null, 2)}`,
      );
      throw error;
    } finally {
      await coordinator.shutdown();
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
