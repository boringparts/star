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

import {
  deriveAgentSessionSummary,
  isTerminalTurnStatus,
} from "@star/protocol";

import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";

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

type RefTurnKind = "none" | "hang" | "timed";

type RefSessionModel = {
  readonly sessionId: string;
  readonly workspaceMode: "worktree" | "inherit";
  readonly worktreePath?: string;
  readonly baseCommit?: string;
  lifecycle: "open" | "closed" | "aborted";
  turnCount: number;
  definitelyUnrecoverable: boolean;
  definitelyRecoverable: boolean;
  activeTurnKind: RefTurnKind;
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

const configuredSeed = process.env.STAR_TEST_SEED;
const seedsToRun =
  configuredSeed !== undefined && configuredSeed.length > 0
    ? [configuredSeed]
    : ["star-s1-seed-20261213", "seed-3"];

void describe("Seeded concurrent reference-model differential fuzzing", () => {
  for (const seed of seedsToRun) {
    void it(
      `preserves session lifecycle, concurrency, idempotency, cold-resume, and worktree invariants under randomized out-of-order execution (seed=${seed})`,
      { timeout: 60_000 },
      async (t) => {
        const rng = createRng(seed);
        const trace: TraceEntry[] = [];
        const pickInt = (maxExclusive: number) =>
          Math.floor(rng() * maxExclusive);
        const pickOne = <T>(items: readonly T[]): T =>
          items[pickInt(items.length)]!;

        const rootDir = mkdtempSync(path.join(tmpdir(), "star-fuzz-"));
        const repoDir = path.join(rootDir, "repo");
        const stateDir = path.join(rootDir, "state");
        const binDir = path.join(rootDir, "bin");
        const worktreesDir = path.join(rootDir, "worktrees");
        const cfgPath = path.join(rootDir, "fake.json");
        const sessionsFile = path.join(rootDir, "fake-sessions.json");
        const dbPath = path.join(stateDir, "star.sqlite");

        mkdirSync(repoDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        installFakeAcpBinaries({ binDir, configPath: cfgPath });
        const fuzzSanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
        );
        const fuzzIsolatedPath = [
          binDir,
          ...(fuzzSanitizedPath ? [fuzzSanitizedPath] : []),
        ].join(path.delimiter);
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
              harnessVersion: "0.8.8",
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
                    rpcCode: -32002,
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
            daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
              HOME: stateDir,
              PATH: fuzzIsolatedPath,
              MINIMAX_DATA_DIR: path.join(stateDir, "minimax-data"),
              STAR_STATE_DIR: stateDir,
              STAR_WORKTREES_DIR: worktreesDir,
              STAR_FAKE_ACP_CONFIG: cfgPath,
            }),
            dbInitMs: 1,
          });
          return { storage, coordinator };
        };

        let { storage, coordinator } = makeCoordinator();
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
            const status = storage.getSessionStatus(sid);
            const turnsRes = storage.listTurnsPage({
              sessionId: sid,
              limit: 1000,
            });
            assert.ok(
              status !== undefined && turnsRes.ok,
              `Session ${sid} missing at wave ${wave}`,
            );
            const { session } = status;
            const turns = turnsRes.items;

            // 1. Lifecycle, turnCount, and recoverability match reference model independently.
            assert.equal(
              session.lifecycle,
              ref.lifecycle,
              `Session ${sid} lifecycle mismatch at wave ${wave}`,
            );
            assert.equal(
              session.turnCount,
              ref.turnCount,
              `Session ${sid} turnCount mismatch at wave ${wave}`,
            );
            assert.equal(turns.length, ref.turnCount);
            if (ref.turnCount > 0 && ref.definitelyUnrecoverable) {
              assert.equal(
                session.nativeContextRecoverable,
                false,
                `Session ${sid} must remain unrecoverable at wave ${wave}`,
              );
            }
            if (
              ref.turnCount > 0 &&
              ref.definitelyRecoverable &&
              ref.lifecycle === "open"
            ) {
              assert.equal(
                session.nativeContextRecoverable,
                true,
                `Session ${sid} must remain recoverable while open at wave ${wave}`,
              );
            }

            // 2. Summary status matches canonical formula using reference lifecycle.
            assert.equal(
              session.summaryStatus,
              deriveAgentSessionSummary(
                ref.lifecycle,
                status.latestTurn?.status,
              ),
            );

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

            // 4. Worktree existence matches tracked worktreeRetained, keepWorktree, and preservation rules.
            assert.equal(
              session.workspace.keepWorktree,
              ref.keepWorktree,
              `Session ${sid} keepWorktree mismatch at wave ${wave}`,
            );
            assert.equal(
              session.workspace.worktreeRetained,
              ref.worktreeRetained,
              `Session ${sid} worktreeRetained mismatch at wave ${wave}`,
            );
            if (
              ref.workspaceMode === "worktree" &&
              ref.worktreePath !== undefined
            ) {
              assert.equal(existsSync(ref.worktreePath), ref.worktreeRetained);
              if (
                ref.lifecycle === "open" ||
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
                assert.ok(session.workspace.reclamation !== undefined);
                const shown = git(
                  repoDir,
                  "rev-parse",
                  session.workspace.reclamation.preservedGitRef,
                );
                assert.equal(shown, session.workspace.reclamation.commitHash);
                assert.ok(shown.length >= 7);
              }
            }
            assert.equal(
              existsSync(repoDir),
              true,
              "Main repo directory must never be removed",
            );

            // An uninterrupted `hang-prompt` on an open session must remain `running`.
            if (ref.lifecycle === "open" && ref.activeTurnKind === "hang") {
              assert.equal(
                status.latestTurn?.status,
                "running",
                `Session ${sid} hang turn unexpectedly settled at wave ${wave}`,
              );
            }

            // Once a `timed` turn reaches terminal status, record idle state for strict follow-up checks.
            if (
              ref.lifecycle === "open" &&
              ref.activeTurnKind === "timed" &&
              status.latestTurn !== undefined &&
              isTerminalTurnStatus(status.latestTurn.status)
            ) {
              ref.activeTurnKind = "none";
              if (
                status.latestTurn.turnSeq === 1 &&
                !ref.definitelyUnrecoverable
              ) {
                if (
                  status.latestTurn.status === "completed" ||
                  (status.latestTurn.status === "interrupted" &&
                    status.session.nativeContextRecoverable &&
                    status.session.observedTarget?.nativeSessionId !==
                      undefined)
                ) {
                  ref.definitelyRecoverable = true;
                } else {
                  ref.definitelyUnrecoverable = true;
                }
              }
            }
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

            type PlannedOp =
              | { readonly kind: "create" }
              | { readonly kind: "send"; readonly sid: string }
              | { readonly kind: "interrupt"; readonly sid: string }
              | { readonly kind: "wait"; readonly sid: string }
              | { readonly kind: "git_mutate" }
              | {
                  readonly kind: "close";
                  readonly sid: string;
                  readonly force: boolean;
                  readonly keepWorktree: boolean;
                };

            const plannedOps: PlannedOp[] = [];
            const mutatingCounts = new Map<string, number>();
            const sendCounts = new Map<string, number>();
            const incMutating = (sid: string) => {
              mutatingCounts.set(sid, (mutatingCounts.get(sid) ?? 0) + 1);
            };
            const incSend = (sid: string) => {
              sendCounts.set(sid, (sendCounts.get(sid) ?? 0) + 1);
            };

            // Keep RNG consumption order identical while planning wave ops so concurrent counts are known up front.
            for (let i = 0; i < opCount; i += 1) {
              const allSids = [...modelMap.keys()];
              const roll = rng();
              if (allSids.length < 3 || roll < 0.18) {
                plannedOps.push({ kind: "create" });
              } else if (roll < 0.62) {
                const sid = pickOne(allSids);
                incMutating(sid);
                incSend(sid);
                plannedOps.push({ kind: "send", sid });
              } else if (roll < 0.78) {
                const sid = pickOne(allSids);
                if (rng() < 0.5) {
                  incMutating(sid);
                  plannedOps.push({ kind: "interrupt", sid });
                } else {
                  plannedOps.push({ kind: "wait", sid });
                }
              } else if (roll < 0.9) {
                plannedOps.push({ kind: "git_mutate" });
              } else {
                const sid = pickOne(allSids);
                const force = rng() < 0.45;
                const keepWorktree = rng() < 0.3;
                incMutating(sid);
                plannedOps.push({ kind: "close", sid, force, keepWorktree });
              }
            }

            // Snapshot wave-start state per session so independent assertions do not rely on coordinator replies.
            const waveStartSnap = new Map<
              string,
              {
                readonly lifecycle: "open" | "closed" | "aborted";
                readonly turnCount: number;
                readonly definitelyUnrecoverable: boolean;
                readonly definitelyRecoverable: boolean;
                readonly activeTurnKind: RefTurnKind;
                readonly keepWorktree: boolean;
                readonly worktreeRetained: boolean;
              }
            >();
            for (const [sid, ref] of modelMap) {
              waveStartSnap.set(sid, {
                lifecycle: ref.lifecycle,
                turnCount: ref.turnCount,
                definitelyUnrecoverable: ref.definitelyUnrecoverable,
                definitelyRecoverable: ref.definitelyRecoverable,
                activeTurnKind: ref.activeTurnKind,
                keepWorktree: ref.keepWorktree,
                worktreeRetained: ref.worktreeRetained,
              });
            }

            const waveTasks: Promise<void>[] = [];

            for (const op of plannedOps) {
              if (op.kind === "create") {
                waveTasks.push(
                  (async () => {
                    const useReplay = createReqCache.size > 0 && rng() < 0.25;
                    const mode =
                      rng() < 0.7
                        ? ("worktree" as const)
                        : ("inherit" as const);
                    let reqId = nextReqId("cr");
                    let reqMode = mode;
                    if (useReplay) {
                      const cached = pickOne([...createReqCache.entries()]);
                      reqId = cached[0];
                      reqMode =
                        cached[1].hashKey === "worktree"
                          ? "worktree"
                          : "inherit";
                    }
                    trace.push({
                      wave,
                      action: "create",
                      detail: { reqId, mode: reqMode },
                    });
                    const res = await coordinator.createSession({
                      harness: "mcode",
                      model: "acme/shared-model",
                      workspace: reqMode,
                      cwd: repoDir,
                      requestId: reqId,
                    });
                    if (useReplay) {
                      const cached = createReqCache.get(reqId)!;
                      assert.equal(res.ok, true);
                      if (res.ok) {
                        assert.equal(
                          res.body.session.sessionId,
                          cached.sessionId,
                        );
                        assert.equal(res.body.idempotentReplay, true);
                      }
                    } else if (res.ok) {
                      const ses = res.body.session;
                      assert.equal(ses.lifecycle, "open");
                      assert.equal(ses.turnCount, 0);
                      assert.equal(ses.nativeContextRecoverable, false);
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
                        definitelyUnrecoverable: false,
                        definitelyRecoverable: false,
                        activeTurnKind: "none",
                        keepWorktree: false,
                        hasProtectedDirty: false,
                        hasCommittedBeyondBase: false,
                        worktreeRetained: reqMode === "worktree",
                      });
                    }
                  })(),
                );
              } else if (op.kind === "send") {
                const sid = op.sid;
                const ref = modelMap.get(sid)!;
                const snap = waveStartSnap.get(sid)!;
                const mutCount = mutatingCounts.get(sid) ?? 1;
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

                    // Strictly require 409 rejection when closed/aborted or unrecoverable.
                    if (
                      snap.lifecycle !== "open" ||
                      (snap.turnCount > 0 && snap.definitelyUnrecoverable)
                    ) {
                      assert.equal(
                        res.ok,
                        false,
                        `Expected 409 rejection for send on ${sid} (lifecycle=${snap.lifecycle}, turnCount=${String(snap.turnCount)}, unrec=${String(snap.definitelyUnrecoverable)})`,
                      );
                      if (!res.ok) {
                        assert.equal(res.error.status, 409);
                      }
                      return;
                    }

                    // Guaranteed acceptance when session is open, idle, and recoverable (or first turn) without same-wave contention.
                    if (
                      mutCount === 1 &&
                      snap.activeTurnKind === "none" &&
                      (snap.turnCount === 0 || snap.definitelyRecoverable)
                    ) {
                      assert.equal(
                        res.ok,
                        true,
                        `Expected send acceptance on idle open session ${sid}`,
                      );
                    }

                    if (res.ok) {
                      sendReqCache.set(reqId, {
                        sessionId: sid,
                        turnId: res.body.turn.turnId,
                        prompt,
                      });
                      if (!res.body.idempotentReplay) {
                        ref.turnCount += 1;
                        if (prompt === "unrec-fail") {
                          ref.definitelyUnrecoverable = true;
                          ref.definitelyRecoverable = false;
                          ref.activeTurnKind = "timed";
                        } else if (prompt === "hang-prompt") {
                          ref.activeTurnKind = "hang";
                        } else {
                          ref.activeTurnKind = "timed";
                        }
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
              } else if (op.kind === "interrupt") {
                const sid = op.sid;
                const ref = modelMap.get(sid)!;
                waveTasks.push(
                  (async () => {
                    trace.push({ wave, action: "interrupt", detail: { sid } });
                    const res = await coordinator.interruptByTarget(sid);
                    if (!res.ok) {
                      assert.equal(res.error.status, 409);
                    } else if (ref.activeTurnKind === "hang") {
                      ref.activeTurnKind = "timed";
                    }
                  })(),
                );
              } else if (op.kind === "wait") {
                const sid = op.sid;
                const ref = modelMap.get(sid)!;
                const mutCount = mutatingCounts.get(sid) ?? 1;
                waveTasks.push(
                  (async () => {
                    trace.push({ wave, action: "wait", detail: { sid } });
                    const waited = await coordinator.waitForTurns({
                      targets: [sid],
                      mode: "all",
                      timeoutMs: 250,
                    });
                    if (
                      mutCount === 1 &&
                      waited.ok &&
                      waited.body.satisfied &&
                      waited.body.pendingTurnIds.length === 0
                    ) {
                      ref.activeTurnKind = "none";
                      const waitedTurn = waited.body.turns[0];
                      if (
                        waitedTurn !== undefined &&
                        waitedTurn.turnSeq === 1 &&
                        !ref.definitelyUnrecoverable
                      ) {
                        const waitedDetail = storage.getSessionStatus(sid);
                        if (
                          waitedTurn.status === "completed" ||
                          (waitedTurn.status === "interrupted" &&
                            waitedDetail?.session.nativeContextRecoverable ===
                              true &&
                            waitedDetail.session.observedTarget
                              ?.nativeSessionId !== undefined)
                        ) {
                          ref.definitelyRecoverable = true;
                        } else if (
                          waitedTurn.status === "interrupted" ||
                          waitedTurn.status === "failed" ||
                          waitedTurn.status === "lost"
                        ) {
                          ref.definitelyUnrecoverable = true;
                        }
                      }
                    }
                  })(),
                );
              } else if (op.kind === "git_mutate") {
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
                const { sid, force, keepWorktree } = op;
                const ref = modelMap.get(sid)!;
                const snap = waveStartSnap.get(sid)!;
                const mutCount = mutatingCounts.get(sid) ?? 1;
                const sendCount = sendCounts.get(sid) ?? 0;
                waveTasks.push(
                  (async () => {
                    trace.push({
                      wave,
                      action: force ? "kill" : "close",
                      detail: { sid, force, keepWorktree },
                    });
                    const beforeCloseStatus =
                      sendCount === 0
                        ? storage.getSessionStatus(sid)?.latestTurn?.status
                        : undefined;
                    const closed = await coordinator.closeSession(sid, {
                      force,
                      keepWorktree,
                    });

                    // 1. Terminal sessions never change lifecycle, and unretained worktrees never flip keepWorktree=true.
                    if (snap.lifecycle !== "open") {
                      assert.equal(closed.ok, true);
                      if (closed.ok) {
                        assert.equal(
                          closed.body.session.lifecycle,
                          snap.lifecycle,
                        );
                        if (!snap.worktreeRetained) {
                          assert.equal(closed.body.worktreeRetained, false);
                          assert.equal(
                            closed.body.session.workspace.keepWorktree,
                            snap.keepWorktree,
                          );
                        } else {
                          if (keepWorktree) {
                            ref.keepWorktree = true;
                          }
                          ref.worktreeRetained =
                            ref.keepWorktree || ref.hasProtectedDirty;
                          assert.equal(
                            closed.body.worktreeRetained,
                            ref.worktreeRetained,
                          );
                        }
                      }
                      return;
                    }

                    const applyOpenCloseUpdate = (
                      nextLifecycle: "closed" | "aborted",
                      actualRetained: boolean,
                    ) => {
                      assert.equal(
                        closed.ok && closed.body.session.lifecycle,
                        nextLifecycle,
                      );
                      ref.lifecycle = nextLifecycle;
                      ref.activeTurnKind = "none";
                      if (keepWorktree) {
                        ref.keepWorktree = true;
                      }
                      if (ref.workspaceMode === "worktree") {
                        ref.worktreeRetained =
                          ref.keepWorktree || ref.hasProtectedDirty;
                        assert.equal(actualRetained, ref.worktreeRetained);
                      }
                    };

                    // 2. Open session with guaranteed idle state (no prior active turn & no concurrent send) -> both close and close --force MUST yield "closed" (NOT "aborted")!
                    if (sendCount === 0 && snap.activeTurnKind === "none") {
                      assert.equal(closed.ok, true);
                      if (closed.ok) {
                        applyOpenCloseUpdate(
                          "closed",
                          closed.body.worktreeRetained,
                        );
                      }
                      return;
                    }

                    // 3. Open session with guaranteed hanging turn -> close rejects 409; kill MUST yield "aborted"!
                    if (mutCount === 1 && snap.activeTurnKind === "hang") {
                      if (!force) {
                        assert.equal(closed.ok, false);
                        if (!closed.ok) {
                          assert.equal(closed.error.status, 409);
                        }
                      } else {
                        assert.equal(closed.ok, true);
                        if (closed.ok) {
                          applyOpenCloseUpdate(
                            "aborted",
                            closed.body.worktreeRetained,
                          );
                        }
                      }
                      return;
                    }

                    // 4. Open session with timed turn or concurrent mutating ops in the same wave.
                    if (!force) {
                      if (closed.ok) {
                        applyOpenCloseUpdate(
                          "closed",
                          closed.body.worktreeRetained,
                        );
                      } else {
                        assert.equal(closed.error.status, 409);
                      }
                      return;
                    }

                    // Forced close with racing timed turn or concurrent send.
                    assert.equal(closed.ok, true);
                    if (closed.ok) {
                      const detail = storage.getSessionStatus(sid);
                      const latestStatus = detail?.latestTurn?.status;
                      const wasAlreadyIdle =
                        (sendCount === 0 &&
                          (beforeCloseStatus === undefined ||
                            isTerminalTurnStatus(beforeCloseStatus))) ||
                        (snap.activeTurnKind === "none" &&
                          detail !== undefined &&
                          detail.session.turnCount === snap.turnCount);
                      const expectedLifecycle: "closed" | "aborted" =
                        wasAlreadyIdle
                          ? "closed"
                          : latestStatus === undefined ||
                              latestStatus === "completed"
                            ? "closed"
                            : "aborted";
                      applyOpenCloseUpdate(
                        expectedLifecycle,
                        closed.body.worktreeRetained,
                      );
                    }
                  })(),
                );
              }
            }

            await Promise.all(waveTasks);
            verifyAllInvariants(wave);

            // Periodically run GC (`idleWorkerMaxAgeMs: 0`) to force cold `session/resume` on subsequent sends!
            if (wave % 6 === 0) {
              trace.push({
                wave,
                action: "gc",
                detail: { idleWorkerMaxAgeMs: 0 },
              });
              const gcOutcome = await coordinator.runGcOutcome({
                idleWorkerMaxAgeMs: 0,
              });
              assert.equal(gcOutcome.ok, true);
              verifyAllInvariants(wave);
            }

            // Mid-run daemon restart simulation (`wave === 12`) to test cold storage reopen + reconcile + cold resume.
            if (wave === 12) {
              trace.push({ wave, action: "daemon_restart", detail: {} });
              await coordinator.shutdown();
              ({ storage, coordinator } = makeCoordinator());
              for (const [, ref] of modelMap) {
                if (ref.lifecycle === "open" && ref.activeTurnKind !== "none") {
                  if (
                    ref.turnCount === 1 &&
                    !ref.definitelyRecoverable &&
                    ref.activeTurnKind === "hang"
                  ) {
                    ref.definitelyUnrecoverable = true;
                  }
                  ref.activeTurnKind = "none";
                }
              }
              verifyAllInvariants(wave);
            }
          }

          // Final settle + force-close everything + GC cleanup check.
          for (const [sid, ref] of modelMap) {
            const preStatus = storage.getSessionStatus(sid)?.latestTurn?.status;
            const res = await coordinator.closeSession(sid, { force: true });
            assert.equal(res.ok, true);
            if (res.ok) {
              if (ref.lifecycle === "open") {
                if (ref.activeTurnKind === "none") {
                  assert.equal(res.body.session.lifecycle, "closed");
                  ref.lifecycle = "closed";
                } else if (ref.activeTurnKind === "hang") {
                  assert.equal(res.body.session.lifecycle, "aborted");
                  ref.lifecycle = "aborted";
                } else if (
                  preStatus === undefined ||
                  isTerminalTurnStatus(preStatus)
                ) {
                  assert.equal(res.body.session.lifecycle, "closed");
                  ref.lifecycle = "closed";
                } else {
                  const latestStatus =
                    storage.getSessionStatus(sid)?.latestTurn?.status;
                  const expected: "closed" | "aborted" =
                    latestStatus === undefined || latestStatus === "completed"
                      ? "closed"
                      : "aborted";
                  assert.equal(res.body.session.lifecycle, expected);
                  ref.lifecycle = expected;
                }
                ref.activeTurnKind = "none";
                if (ref.workspaceMode === "worktree") {
                  ref.worktreeRetained =
                    ref.keepWorktree || ref.hasProtectedDirty;
                }
              } else {
                assert.equal(res.body.session.lifecycle, ref.lifecycle);
                assert.equal(res.body.worktreeRetained, ref.worktreeRetained);
              }
            }
          }
          const finalGcOutcome = await coordinator.runGcOutcome({
            idleWorkerMaxAgeMs: 0,
          });
          assert.equal(finalGcOutcome.ok, true);
          verifyAllInvariants(999);
        } catch (error) {
          t.diagnostic(
            `Seeded fuzz failure with STAR_TEST_SEED=${seed}\nTrace:\n${JSON.stringify(trace, null, 2)}`,
          );
          throw error;
        } finally {
          await coordinator.shutdown();
          rmSync(rootDir, { recursive: true, force: true });
        }
      },
    );
  }
});
