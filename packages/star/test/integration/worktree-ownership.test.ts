import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "@boringparts/star";
import { z } from "zod";

import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { sanitizeIsolatedBaseEnv } from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseJsonData<T>(stdout: string): { readonly data: T } {
  return JSON.parse(stdout) as { readonly data: T };
}

function parseJsonFailure<T>(stderr: string): {
  readonly ok: false;
  readonly kind: string;
  readonly data: T;
} {
  return JSON.parse(stderr) as {
    readonly ok: false;
    readonly kind: string;
    readonly data: T;
  };
}

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

async function waitForFile(filePath: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(
    existsSync(filePath),
    true,
    `Timed out waiting for gate file ${filePath}`,
  );
}

void describe("Worktree ownership, shared inherit protection, and live Git evidence", () => {
  void it(
    "enforces node exclusivity on worktreesDir across distinct stateDirs and symlink aliases without deleting another node's clean worktrees",
    { timeout: 60_000 },
    async (t) => {
      const sharedRoot = mkdtempSync(path.join(tmpdir(), "star-shared-wt-"));
      try {
        const sharedWorktreesDir = path.join(sharedRoot, "real-worktrees");
        const aliasWorktreesDir = path.join(sharedRoot, "alias-worktrees");
        mkdirSync(sharedWorktreesDir, { recursive: true });
        symlinkSync(sharedWorktreesDir, aliasWorktreesDir);

        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              STAR_WORKTREES_DIR: sharedWorktreesDir,
              STAR_NODE_NAME: "node-alpha",
            },
          },
          async (ctxA) => {
            const createA = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
              ],
              cwd: ctxA.repoDir,
              env: ctxA.env,
            });
            assert.equal(createA.exitCode, 0, createA.stderr);
            const sesA = parseJsonData<{
              readonly sessionId: string;
              readonly workspace: { readonly worktreePath: string };
            }>(createA.stdout).data;
            const wtPathA = sesA.workspace.worktreePath;
            assert.equal(existsSync(wtPathA), true);

            // Second independent node sharing the same worktreesDir (directly and via symlink alias) must be rejected.
            for (const candidateWtDir of [
              sharedWorktreesDir,
              aliasWorktreesDir,
            ]) {
              await withIsolatedTestEnv(
                t,
                {
                  extraEnv: {
                    STAR_WORKTREES_DIR: candidateWtDir,
                    STAR_NODE_NAME: "node-beta",
                  },
                },
                async (ctxB) => {
                  const createB = await runSourceCliCommand({
                    args: [
                      "create",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "worktree",
                    ],
                    cwd: ctxB.repoDir,
                    env: ctxB.env,
                  });
                  assert.equal(createB.exitCode, 1);
                  const errCreate = parseJsonFailure<{
                    readonly code: string;
                    readonly message: string;
                  }>(createB.stderr).data;
                  assert.equal(
                    errCreate.code,
                    "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
                  );

                  const invokeB = await runSourceCliCommand({
                    args: [
                      "invoke",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "worktree",
                      "-p",
                      "should-reject",
                    ],
                    cwd: ctxB.repoDir,
                    env: ctxB.env,
                  });
                  assert.equal(invokeB.exitCode, 1);
                  const errInvoke = parseJsonFailure<{
                    readonly code: string;
                  }>(invokeB.stderr).data;
                  assert.equal(
                    errInvoke.code,
                    "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
                  );

                  const gcB = await runSourceCliCommand({
                    args: ["gc", "--idle-ms", "0"],
                    cwd: ctxB.repoDir,
                    env: ctxB.env,
                  });
                  assert.equal(gcB.exitCode, 1);
                  const errGc = parseJsonFailure<{
                    readonly code: string;
                  }>(gcB.stderr).data;
                  assert.equal(errGc.code, "WORKTREES_DIR_OWNED_BY_OTHER_NODE");

                  // Node A's clean worktree must remain untouched!
                  assert.equal(existsSync(wtPathA), true);
                  assert.equal(
                    git(wtPathA, "rev-parse", "--is-inside-work-tree"),
                    "true",
                  );
                },
              );
            }

            // Node A accessed via symlink aliases of both stateDir and worktreesDir is recognized as the SAME owner!
            await ctxA.stopDaemonGracefully();
            const aliasStateDirA = path.join(sharedRoot, "alias-state-a");
            symlinkSync(ctxA.stateDir, aliasStateDirA);
            const aliasEnvA = {
              ...ctxA.env,
              STAR_STATE_DIR: aliasStateDirA,
              STAR_WORKTREES_DIR: aliasWorktreesDir,
            };
            const createA2 = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
              ],
              cwd: ctxA.repoDir,
              env: aliasEnvA,
            });
            assert.equal(createA2.exitCode, 0, createA2.stderr);
            const sesA2 = parseJsonData<{
              readonly sessionId: string;
            }>(createA2.stdout).data;

            const closeA = await runSourceCliCommand({
              args: ["close", sesA.sessionId],
              cwd: ctxA.repoDir,
              env: aliasEnvA,
            });
            assert.equal(closeA.exitCode, 0, closeA.stderr);
            const closeA2 = await runSourceCliCommand({
              args: ["close", sesA2.sessionId],
              cwd: ctxA.repoDir,
              env: aliasEnvA,
            });
            assert.equal(closeA2.exitCode, 0, closeA2.stderr);
            const ownerFile = path.join(
              sharedWorktreesDir,
              ".star-worktree-owner.json",
            );
            assert.equal(existsSync(ownerFile), true);
            const ownerJson = z
              .object({ nodeId: z.string() })
              .parse(JSON.parse(readFileSync(ownerFile, "utf8")));
            assert.equal(ownerJson.nodeId, "node-alpha");

            // Stop daemon started via aliasEnvA before test cleanup.
            const diagRes = await runSourceCliCommand({
              args: ["doctor", "--no-refresh"],
              cwd: ctxA.repoDir,
              env: aliasEnvA,
            });
            if (diagRes.exitCode === 0) {
              const pid = parseJsonData<{
                readonly diagnostics: { readonly pid: number };
              }>(diagRes.stdout).data.diagnostics.pid;
              try {
                process.kill(pid, "SIGTERM");
              } catch {
                // Already exited.
              }
              await new Promise((r) => setTimeout(r, 200));
            }
          },
        );
      } finally {
        rmSync(sharedRoot, { recursive: true, force: true });
      }
    },
  );

  void it(
    "never falls back to stale clean snapshots when live Git status fails across close, kill, and gc, returning retention reason and path while keeping files readable",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const failStatusMarker = path.join(ctx.rootDir, "fail-git-status");
        const gitWrapperPath = path.join(ctx.binDir, "git");
        writeFileSync(
          gitWrapperPath,
          `#!/usr/bin/env bash
set -euo pipefail
if [[ -f ${JSON.stringify(failStatusMarker)} ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "status" ]]; then
      echo "simulated git status failure" >&2
      exit 128
    fi
  done
fi
exec ${JSON.stringify(realGit)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );

        // 1. Clean initial snapshot -> add unignored file -> fail git status -> normal close MUST retain and report reason + path.
        const c1 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(c1.exitCode, 0, c1.stderr);
        const s1 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: {
            readonly worktreePath: string;
            readonly baseCommit?: string;
          };
        }>(c1.stdout).data;
        const wt1 = s1.workspace.worktreePath;
        assert.ok(s1.workspace.baseCommit !== undefined);
        assert.equal("dirty" in s1.workspace, false);
        assert.equal("headCommit" in s1.workspace, false);

        const precious1 = path.join(wt1, "precious-unignored.txt");
        writeFileSync(precious1, "must-survive-status-failure\n", "utf8");

        // Second session for `kill` (`close --force`) test when git status fails.
        const c2 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(c2.exitCode, 0, c2.stderr);
        const s2 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(c2.stdout).data;
        const wt2 = s2.workspace.worktreePath;
        const precious2 = path.join(wt2, "precious-kill.txt");
        writeFileSync(precious2, "must-survive-kill\n", "utf8");

        writeFileSync(failStatusMarker, "1\n", "utf8");

        const close1Json = await runSourceCliCommand({
          args: ["close", s1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(close1Json.exitCode, 0, close1Json.stderr);
        const close1Data = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(close1Json.stdout).data;
        assert.equal(close1Data.worktreeRetained, true);
        assert.equal(close1Data.worktreePath, wt1);
        assert.equal(
          close1Data.worktreeRetainedReason,
          "git_inspection_failed",
        );
        assert.ok(
          close1Data.worktreeRetainedDetail !== undefined &&
            close1Data.worktreeRetainedDetail.includes(wt1) &&
            close1Data.worktreeRetainedDetail.includes("git -C"),
        );
        assert.equal(
          readFileSync(precious1, "utf8"),
          "must-survive-status-failure\n",
        );

        // Text mode also surfaces retention reason, path, and manual verification guidance.
        const close1Text = await runSourceCliCommand({
          args: ["close", s1.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(close1Text.exitCode, 0, close1Text.stderr);
        assert.equal(close1Text.stdout.includes(wt1), true);
        assert.equal(close1Text.stdout.includes("git_inspection_failed"), true);
        assert.equal(close1Text.stdout.includes("git -C"), true);

        // Forced close (`close --force` and `kill`) also retains when live Git inspection fails.
        const kill2 = await runSourceCliCommand({
          args: ["close", s2.sessionId, "--force"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(kill2.exitCode, 0, kill2.stderr);
        const kill2Data = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
        }>(kill2.stdout).data;
        assert.equal(kill2Data.worktreeRetained, true);
        assert.equal(kill2Data.worktreePath, wt2);
        assert.equal(kill2Data.worktreeRetainedReason, "git_inspection_failed");
        assert.equal(readFileSync(precious2, "utf8"), "must-survive-kill\n");

        // `gc` also retains both and reports reason + location!
        const gcFail = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcFail.exitCode, 0, gcFail.stderr);
        const gcFailData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly retainedWorktreePaths: readonly string[];
          readonly retainedWorktrees?: readonly {
            readonly path: string;
            readonly reason: string;
            readonly detail: string;
          }[];
        }>(gcFail.stdout).data;
        assert.equal(gcFailData.removedWorktreePaths.includes(wt1), false);
        assert.equal(gcFailData.removedWorktreePaths.includes(wt2), false);
        assert.equal(gcFailData.retainedWorktreePaths.includes(wt1), true);
        assert.equal(gcFailData.retainedWorktreePaths.includes(wt2), true);
        const entry1 = gcFailData.retainedWorktrees?.find(
          (e) => e.path === wt1,
        );
        assert.equal(entry1?.reason, "git_inspection_failed");
        assert.ok(entry1?.detail.includes(wt1));
        assert.ok(entry1?.detail.includes("git -C"));
        assert.equal(
          readFileSync(precious1, "utf8"),
          "must-survive-status-failure\n",
        );

        // Remove git status blocker -> `gc` still retains both because unignored files are now visible!
        rmSync(failStatusMarker, { force: true });
        const gcDirty = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcDirty.exitCode, 0, gcDirty.stderr);
        const gcDirtyData = parseJsonData<{
          readonly retainedWorktreePaths: readonly string[];
          readonly retainedWorktrees?: readonly {
            readonly path: string;
            readonly reason: string;
          }[];
        }>(gcDirty.stdout).data;
        assert.equal(gcDirtyData.retainedWorktreePaths.includes(wt1), true);
        assert.equal(
          gcDirtyData.retainedWorktrees?.find((e) => e.path === wt1)?.reason,
          "dirty_workspace",
        );

        // Clean up files and remove via gc cleanly.
        rmSync(precious1, { force: true });
        rmSync(precious2, { force: true });
        const gcClean = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcClean.exitCode, 0, gcClean.stderr);
        const gcCleanData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
        }>(gcClean.stdout).data;
        assert.equal(gcCleanData.removedWorktreePaths.includes(wt1), true);
        assert.equal(gcCleanData.removedWorktreePaths.includes(wt2), true);
      });
    },
  );

  void it(
    "protects ref preservation failures, respects keep-worktree across gc, removes ignored-only trees, and retains unverified trees on creation failure cleanup",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        // 1. Unbranched commit + update-ref failure -> retain whole worktree with reason & path; after unblocking -> gc preserves ref & removes tree.
        const cCommit = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cCommit.exitCode, 0, cCommit.stderr);
        const sCommit = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cCommit.stdout).data;
        const wtCommit = sCommit.workspace.worktreePath;
        writeFileSync(
          path.join(wtCommit, "artifact.txt"),
          "unbranched-commit-content\n",
          "utf8",
        );
        git(wtCommit, "add", "artifact.txt");
        git(wtCommit, "commit", "-q", "-m", "worktree commit");

        const refStarDir = path.join(ctx.repoDir, ".git", "refs", "star");
        mkdirSync(refStarDir, { recursive: true });
        const sessionsBlocker = path.join(refStarDir, "sessions");
        writeFileSync(sessionsBlocker, "block-ref\n", "utf8");
        chmodSync(sessionsBlocker, 0o444);

        const closeRefFail = await runSourceCliCommand({
          args: ["close", sCommit.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeRefFail.exitCode, 0, closeRefFail.stderr);
        const closeRefFailData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
          readonly preservedGitRef?: string;
          readonly reclamation?: unknown;
        }>(closeRefFail.stdout).data;
        assert.equal(closeRefFailData.worktreeRetained, true);
        assert.equal(closeRefFailData.worktreePath, wtCommit);
        assert.equal(
          closeRefFailData.worktreeRetainedReason,
          "ref_preservation_failed",
        );
        assert.ok(
          closeRefFailData.worktreeRetainedDetail?.includes(wtCommit) &&
            closeRefFailData.worktreeRetainedDetail?.includes("git -C"),
        );
        assert.equal(closeRefFailData.preservedGitRef, undefined);
        assert.equal(closeRefFailData.reclamation, undefined);
        assert.equal(
          readFileSync(path.join(wtCommit, "artifact.txt"), "utf8"),
          "unbranched-commit-content\n",
        );

        // Unblock ref creation -> gc creates refs/star/sessions/<id> and removes clean worktree!
        chmodSync(sessionsBlocker, 0o644);
        rmSync(sessionsBlocker, { force: true });
        const gcPreserved = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcPreserved.exitCode, 0, gcPreserved.stderr);
        const gcPreservedData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly preservedGitRefs: readonly string[];
          readonly reclaimedWorktrees: readonly {
            readonly sessionId: string;
            readonly worktreePath: string;
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          }[];
        }>(gcPreserved.stdout).data;
        assert.equal(
          gcPreservedData.removedWorktreePaths.includes(wtCommit),
          true,
        );
        const expectedRef = `refs/star/sessions/${sCommit.sessionId}`;
        assert.equal(
          gcPreservedData.preservedGitRefs.includes(expectedRef),
          true,
        );
        const gcReclaimedEntry = gcPreservedData.reclaimedWorktrees.find(
          (entry) => entry.sessionId === sCommit.sessionId,
        );
        assert.equal(gcReclaimedEntry?.worktreePath, wtCommit);
        assert.equal(gcReclaimedEntry?.preservedGitRef, expectedRef);
        assert.ok(
          gcReclaimedEntry !== undefined &&
            gcReclaimedEntry.commitHash.length >= 7 &&
            Date.parse(gcReclaimedEntry.reclaimedAt) > 0,
        );
        assert.equal(
          git(ctx.repoDir, "show", `${expectedRef}:artifact.txt`),
          "unbranched-commit-content",
        );

        // 2. Ignored-only worktree is removed unless --keep-worktree is passed, and --keep-worktree persists across gc.
        writeFileSync(path.join(ctx.repoDir, ".gitignore"), "*.ign\n", "utf8");
        git(ctx.repoDir, "add", ".gitignore");
        git(ctx.repoDir, "commit", "-q", "-m", "add ignore");

        const cIgnoredRemove = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cIgnoredRemove.exitCode, 0);
        const sIgnRemove = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cIgnoredRemove.stdout).data;
        writeFileSync(
          path.join(sIgnRemove.workspace.worktreePath, "temp.ign"),
          "ignored\n",
          "utf8",
        );
        const closeIgnRemove = await runSourceCliCommand({
          args: ["close", sIgnRemove.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeIgnRemove.exitCode, 0);
        assert.equal(
          parseJsonData<{ readonly worktreeRetained: boolean }>(
            closeIgnRemove.stdout,
          ).data.worktreeRetained,
          false,
        );
        assert.equal(existsSync(sIgnRemove.workspace.worktreePath), false);

        const cKeep = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cKeep.exitCode, 0);
        const sKeep = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cKeep.stdout).data;
        writeFileSync(
          path.join(sKeep.workspace.worktreePath, "temp.ign"),
          "kept-by-flag\n",
          "utf8",
        );
        const closeKeep = await runSourceCliCommand({
          args: ["close", sKeep.sessionId, "--keep-worktree"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeKeep.exitCode, 0);
        const closeKeepData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreeRetainedReason?: string;
        }>(closeKeep.stdout).data;
        assert.equal(closeKeepData.worktreeRetained, true);
        assert.equal(closeKeepData.worktreeRetainedReason, "explicit_keep");

        const gcRespectKeep = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcRespectKeep.exitCode, 0);
        const gcRespectKeepData = parseJsonData<{
          readonly retainedWorktreePaths: readonly string[];
          readonly retainedWorktrees?: readonly {
            readonly path: string;
            readonly reason: string;
          }[];
        }>(gcRespectKeep.stdout).data;
        assert.equal(
          gcRespectKeepData.retainedWorktreePaths.includes(
            sKeep.workspace.worktreePath,
          ),
          true,
        );
        assert.equal(
          gcRespectKeepData.retainedWorktrees?.find(
            (e) => e.path === sKeep.workspace.worktreePath,
          )?.reason,
          "explicit_keep",
        );

        // 3. Creation failure cleanup uses live Git evidence:
        //    (a) Via real CLI/daemon: untracked subdirectory absent from baseCommit triggers prepareWorkspace rollback,
        //        and when git status fails during rollback, the temporary worktree is retained with reason + path.
        const untrackedSub = path.join(ctx.repoDir, "untracked-only-dir");
        mkdirSync(untrackedSub, { recursive: true });
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const rollbackStatusFailMarker = path.join(
          ctx.rootDir,
          "fail-rollback-status",
        );
        const rollbackWrapper = path.join(ctx.binDir, "git");
        writeFileSync(
          rollbackWrapper,
          `#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "worktree" && "\${2:-}" == "add" ]]; then
  ${JSON.stringify(realGit)} "$@"
  touch ${JSON.stringify(rollbackStatusFailMarker)}
  exit 0
fi
if [[ -f ${JSON.stringify(rollbackStatusFailMarker)} ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "status" ]]; then
      echo "simulated status failure during rollback" >&2
      exit 128
    fi
  done
fi
exec ${JSON.stringify(realGit)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );
        const failedSubCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: untrackedSub,
          env: ctx.env,
        });
        assert.equal(failedSubCreate.exitCode, 1);
        const subErr = parseJsonFailure<{
          readonly code: string;
          readonly message: string;
        }>(failedSubCreate.stderr).data;
        assert.equal(subErr.code, "INVALID_CWD");
        assert.equal(
          subErr.message.includes("live Git inspection failed"),
          true,
        );
        assert.equal(subErr.message.includes("worktrees"), true);
        rmSync(rollbackStatusFailMarker, { force: true });
        rmSync(rollbackWrapper, { force: true });
        // Clean up retained temporary worktree via gc now that git status succeeds again.
        const gcAfterRollback = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcAfterRollback.exitCode, 0);

        //    (b) Via Coordinator `acceptCreate` rollback (`insufficient_disk` after `prepareWorkspace` succeeds):
        const failRoot = mkdtempSync(path.join(tmpdir(), "star-failcreate-"));
        const originalPath = process.env.PATH;
        try {
          const failStateDir = path.join(failRoot, "state");
          const failWtDir = path.join(failRoot, "worktrees");
          const failBinDir = path.join(failRoot, "bin");
          const failCfgPath = path.join(failRoot, "fake.json");
          const failStatusMarker = path.join(failRoot, "fail-status");
          const statusCountFile = path.join(failRoot, "status-count");
          mkdirSync(failStateDir, { recursive: true });
          mkdirSync(failWtDir, { recursive: true });
          mkdirSync(failBinDir, { recursive: true });
          writeFileSync(statusCountFile, "0", "utf8");
          installFakeAcpBinaries({
            binDir: failBinDir,
            configPath: failCfgPath,
          });
          writeFileSync(
            failCfgPath,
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
          // `prepareWorkspace` no longer inspects `git status`; the very first `git status`
          // happens during rollback cleanup (`reclaimWorktreeIfSafe`) and should fail immediately.
          writeFileSync(
            path.join(failBinDir, "git"),
            `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  if [[ "$arg" == "status" ]]; then
    count="$(cat ${JSON.stringify(statusCountFile)})"
    next=$((count + 1))
    printf '%s' "$next" > ${JSON.stringify(statusCountFile)}
    if [[ "$next" -ge 1 ]]; then
      touch ${JSON.stringify(failStatusMarker)}
      echo "simulated status error during create rollback" >&2
      exit 128
    fi
  fi
done
exec ${JSON.stringify(realGit)} "$@"
`,
            { encoding: "utf8", mode: 0o755 },
          );

          let diskCheckCalls = 0;
          const storage = new StarStorage({
            dbPath: path.join(failStateDir, "star.sqlite"),
            stateDir: failStateDir,
            nodeId: "node-create-fail",
            minFreeDiskBytes: 1024,
            getAvailableDiskBytes: () => {
              diskCheckCalls += 1;
              return diskCheckCalls === 1 ? 10_000_000 : 0;
            },
          });
          const isolatedPath = `${failBinDir}:${path.dirname(realGit)}:${originalPath ?? ""}`;
          process.env.PATH = isolatedPath;
          const coord = new DaemonCoordinator({
            storage,
            daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
              HOME: failRoot,
              PATH: isolatedPath,
              STAR_STATE_DIR: failStateDir,
              STAR_WORKTREES_DIR: failWtDir,
              STAR_FAKE_ACP_CONFIG: failCfgPath,
            }),
            dbInitMs: 1,
          });
          try {
            const failedCreate = await coord.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "worktree",
              cwd: ctx.repoDir,
            });
            assert.equal(failedCreate.ok, false);
            if (!failedCreate.ok) {
              assert.equal(failedCreate.error.status, 507);
              assert.equal(
                failedCreate.error.body.message.includes(
                  "live Git inspection failed",
                ),
                true,
              );
              assert.equal(
                failedCreate.error.body.message.includes(failWtDir),
                true,
              );
            }

            // Also verify `invoke` rollback cleanup retains when live Git inspection fails.
            diskCheckCalls = 0;
            writeFileSync(statusCountFile, "0", "utf8");
            const failedInvoke = await coord.invoke({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "worktree",
              cwd: ctx.repoDir,
              prompt: "should-rollback-safely",
            });
            assert.equal(failedInvoke.ok, false);
            if (!failedInvoke.ok) {
              assert.equal(failedInvoke.error.status, 507);
              assert.equal(
                failedInvoke.error.body.message.includes(
                  "live Git inspection failed",
                ),
                true,
              );
              assert.equal(
                failedInvoke.error.body.message.includes(failWtDir),
                true,
              );
            }
          } finally {
            await coord.shutdown();
          }
        } finally {
          process.env.PATH = originalPath;
          rmSync(failRoot, { recursive: true, force: true });
        }

        // 4. Staged, tracked modified, and unignored untracked files all protect on close, while clean committed tree preserves Git ref directly on close.
        for (const variant of ["tracked", "staged", "unignored"] as const) {
          const cv = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(cv.exitCode, 0);
          const sv = parseJsonData<{
            readonly sessionId: string;
            readonly workspace: { readonly worktreePath: string };
          }>(cv.stdout).data;
          const wtV = sv.workspace.worktreePath;
          if (variant === "tracked") {
            writeFileSync(path.join(wtV, "README.md"), "tracked-mod\n", "utf8");
          } else if (variant === "staged") {
            writeFileSync(path.join(wtV, "staged-v.txt"), "staged\n", "utf8");
            git(wtV, "add", "staged-v.txt");
          } else {
            writeFileSync(path.join(wtV, "unignored-v.txt"), "new\n", "utf8");
          }
          const closeV = await runSourceCliCommand({
            args: ["close", sv.sessionId],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(closeV.exitCode, 0);
          const closeVData = parseJsonData<{
            readonly worktreeRetained: boolean;
            readonly worktreeRetainedReason?: string;
            readonly worktreePath?: string;
          }>(closeV.stdout).data;
          assert.equal(closeVData.worktreeRetained, true);
          assert.equal(closeVData.worktreeRetainedReason, "dirty_workspace");
          assert.equal(closeVData.worktreePath, wtV);
          assert.equal(existsSync(wtV), true);
        }

        const cCleanCommit = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cCleanCommit.exitCode, 0);
        const sCleanCommit = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cCleanCommit.stdout).data;
        writeFileSync(
          path.join(sCleanCommit.workspace.worktreePath, "direct-close.txt"),
          "direct-close-commit\n",
          "utf8",
        );
        git(sCleanCommit.workspace.worktreePath, "add", "direct-close.txt");
        git(
          sCleanCommit.workspace.worktreePath,
          "commit",
          "-q",
          "-m",
          "direct commit",
        );
        const closeCleanCommit = await runSourceCliCommand({
          args: ["close", sCleanCommit.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeCleanCommit.exitCode, 0);
        const closeCleanData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly preservedGitRef?: string;
        }>(closeCleanCommit.stdout).data;
        assert.equal(closeCleanData.worktreeRetained, false);
        assert.equal(
          closeCleanData.preservedGitRef,
          `refs/star/sessions/${sCleanCommit.sessionId}`,
        );
        assert.equal(
          git(
            ctx.repoDir,
            "show",
            `${closeCleanData.preservedGitRef}:direct-close.txt`,
          ),
          "direct-close-commit",
        );
      });
    },
  );

  void it(
    "protects derived worktrees shared via inherit across creator close, subdirectories, symlinks, daemon restarts, and gc until the last user closes",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const subDir = path.join(ctx.repoDir, "packages", "sub");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          path.join(subDir, "entry.ts"),
          "export const v = 1;\n",
          "utf8",
        );
        git(ctx.repoDir, "add", ".");
        git(ctx.repoDir, "commit", "-q", "-m", "add subDir");

        // 1. A creates derived worktree W; B1 (root), B2 (subdir), B3 (symlink) inherit W.
        const cA = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cA.exitCode, 0, cA.stderr);
        const sesA = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA.stdout).data;
        const wtA = sesA.workspace.worktreePath;
        const wtAlias = path.join(ctx.rootDir, "alias-wt-a");
        symlinkSync(wtA, wtAlias);

        const cB1 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA,
          env: ctx.env,
        });
        assert.equal(cB1.exitCode, 0, cB1.stderr);
        const sesB1 = parseJsonData<{ readonly sessionId: string }>(
          cB1.stdout,
        ).data;

        const cB2 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: path.join(wtA, "packages", "sub"),
          env: ctx.env,
        });
        assert.equal(cB2.exitCode, 0, cB2.stderr);
        const sesB2 = parseJsonData<{ readonly sessionId: string }>(
          cB2.stdout,
        ).data;

        const cB3 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtAlias,
          env: ctx.env,
        });
        assert.equal(cB3.exitCode, 0, cB3.stderr);
        const sesB3 = parseJsonData<{ readonly sessionId: string }>(
          cB3.stdout,
        ).data;

        // Close A -> worktree MUST remain on disk because B1/B2/B3 are using it!
        const closeA = await runSourceCliCommand({
          args: ["close", sesA.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeA.exitCode, 0, closeA.stderr);
        const closeAData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
        }>(closeA.stdout).data;
        assert.equal(closeAData.worktreeRetained, true);
        assert.equal(closeAData.worktreePath, wtA);
        assert.equal(closeAData.worktreeRetainedReason, "shared_in_use");
        assert.equal(existsSync(wtA), true);

        // B1, B2, and B3 can still work in W after A closed.
        for (const sid of [sesB1.sessionId, sesB2.sessionId, sesB3.sessionId]) {
          const sendB = await runSourceCliCommand({
            args: ["send", sid, "-p", "work-in-shared-wt"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(sendB.exitCode, 0, sendB.stderr);
        }

        // Restart daemon -> run `gc` -> W MUST STILL be retained while B1/B2/B3 are open!
        await ctx.stopDaemonGracefully();
        const gcAfterRestart = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcAfterRestart.exitCode, 0, gcAfterRestart.stderr);
        const gcRestartData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly retainedWorktreePaths: readonly string[];
          readonly retainedWorktrees?: readonly {
            readonly path: string;
            readonly reason: string;
          }[];
        }>(gcAfterRestart.stdout).data;
        assert.equal(gcRestartData.removedWorktreePaths.includes(wtA), false);
        assert.equal(gcRestartData.retainedWorktreePaths.includes(wtA), true);
        assert.equal(
          gcRestartData.retainedWorktrees?.find((e) => e.path === wtA)?.reason,
          "shared_in_use",
        );
        assert.equal(existsSync(wtA), true);

        // Close B1 and B2 -> W still retained because B3 is still open.
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesB1.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesB2.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(wtA), true);

        // B3 commits changes inside W, then closes as the LAST user -> W is reclaimed and commit preserved on A!
        writeFileSync(
          path.join(wtA, "b3-collab.txt"),
          "collab-commit\n",
          "utf8",
        );
        git(wtA, "add", "b3-collab.txt");
        git(wtA, "commit", "-q", "-m", "collaborator commit");

        const closeB3 = await runSourceCliCommand({
          args: ["close", sesB3.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeB3.exitCode, 0, closeB3.stderr);
        const closeB3Data = parseJsonData<{
          readonly worktreeRetained: boolean;
        }>(closeB3.stdout).data;
        assert.equal(closeB3Data.worktreeRetained, false);
        assert.equal(existsSync(wtA), false);

        const statusA = await runSourceCliCommand({
          args: ["status", sesA.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusA.exitCode, 0);
        const statusAData = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly worktreeRetained: boolean;
              readonly reclamation?: {
                readonly reclaimedAt: string;
                readonly commitHash: string;
                readonly preservedGitRef: string;
              };
            };
          };
        }>(statusA.stdout).data;
        assert.equal(statusAData.session.workspace.worktreeRetained, false);
        assert.equal(
          statusAData.session.workspace.reclamation?.preservedGitRef,
          `refs/star/sessions/${sesA.sessionId}`,
        );
        assert.equal(
          git(
            ctx.repoDir,
            "show",
            `${statusAData.session.workspace.reclamation.preservedGitRef}:b3-collab.txt`,
          ),
          "collab-commit",
        );

        // 2. Last user releases while W2 is dirty -> W2 stays retained until cleaned!
        const cA2 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const sesA2 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA2.stdout).data;
        const wtA2 = sesA2.workspace.worktreePath;
        const cB4 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA2,
          env: ctx.env,
        });
        const sesB4 = parseJsonData<{ readonly sessionId: string }>(
          cB4.stdout,
        ).data;
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesA2.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        const dirtyByB4 = path.join(wtA2, "b4-unsaved.txt");
        writeFileSync(dirtyByB4, "keep-dirty\n", "utf8");
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesB4.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(dirtyByB4), true);
        const gcDirtyShared = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(
          parseJsonData<{
            readonly retainedWorktreePaths: readonly string[];
          }>(gcDirtyShared.stdout).data.retainedWorktreePaths.includes(wtA2),
          true,
        );
        rmSync(dirtyByB4, { force: true });
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["gc", "--idle-ms", "0"],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(wtA2), false);

        // 3. Explicit --keep-worktree on owner A3 is preserved even after last inherit user B5 closes!
        const cA3 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const sesA3 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA3.stdout).data;
        const wtA3 = sesA3.workspace.worktreePath;
        const cB5 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA3,
          env: ctx.env,
        });
        const sesB5 = parseJsonData<{ readonly sessionId: string }>(
          cB5.stdout,
        ).data;
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesA3.sessionId, "--keep-worktree"],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesB5.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(wtA3), true);
        const gcKeepShared = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(
          parseJsonData<{
            readonly retainedWorktreePaths: readonly string[];
          }>(gcKeepShared.stdout).data.retainedWorktreePaths.includes(wtA3),
          true,
        );
        assert.equal(existsSync(wtA3), true);

        // 4. Ordinary external inherit directory is NEVER deleted by close, kill, or gc.
        const cExt = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const sesExt = parseJsonData<{ readonly sessionId: string }>(
          cExt.stdout,
        ).data;
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["kill", sesExt.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["gc", "--idle-ms", "0"],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(ctx.repoDir), true);
        assert.equal(existsSync(path.join(subDir, "entry.ts")), true);

        // 5. Orphan worktree inherited by an open session B_orphan is protected from gc orphan sweep until B_orphan closes!
        const orphanGroup = path.join(
          ctx.stateDir,
          "worktrees",
          "orphan-shared-group",
        );
        mkdirSync(orphanGroup, { recursive: true });
        const orphanSharedWt = path.join(orphanGroup, "ses_orphan_shared");
        git(
          ctx.repoDir,
          "worktree",
          "add",
          "--detach",
          "--quiet",
          orphanSharedWt,
          "HEAD",
        );
        const cBorrowOrphan = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: orphanSharedWt,
          env: ctx.env,
        });
        assert.equal(cBorrowOrphan.exitCode, 0, cBorrowOrphan.stderr);
        const borrowOrphanSid = parseJsonData<{ readonly sessionId: string }>(
          cBorrowOrphan.stdout,
        ).data.sessionId;
        const gcWhileOrphanBorrowed = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcWhileOrphanBorrowed.exitCode, 0);
        assert.equal(existsSync(orphanSharedWt), true);
        assert.equal(
          parseJsonData<{
            readonly removedWorktreePaths: readonly string[];
          }>(gcWhileOrphanBorrowed.stdout).data.removedWorktreePaths.includes(
            orphanSharedWt,
          ),
          false,
        );
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", borrowOrphanSid],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        const gcAfterOrphanReleased = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcAfterOrphanReleased.exitCode, 0);
        assert.equal(existsSync(orphanSharedWt), false);
      });
    },
  );

  void it(
    "serializes reclaim vs concurrent inherit creation under controllable interleavings so neither check-then-remove nor in-flight creation loses an active workspace",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();

        const gitGateEnable = path.join(ctx.rootDir, "git-gate-enable");
        const gitGateTarget = path.join(ctx.rootDir, "git-gate-target");
        const gitGateEntered = path.join(ctx.rootDir, "git-gate-entered");
        const gitGateRelease = path.join(ctx.rootDir, "git-gate-release");
        writeFileSync(
          path.join(ctx.binDir, "git"),
          `#!/usr/bin/env bash
set -euo pipefail
if [[ -f ${JSON.stringify(gitGateEnable)} && -f ${JSON.stringify(gitGateTarget)} ]]; then
  target="$(cat ${JSON.stringify(gitGateTarget)})"
  if [[ "$PWD" == "$target" ]]; then
    for arg in "$@"; do
      if [[ "$arg" == "status" ]]; then
        touch ${JSON.stringify(gitGateEntered)}
        deadline=$((SECONDS + 6))
        while [[ ! -f ${JSON.stringify(gitGateRelease)} && $SECONDS -lt $deadline ]]; do
          sleep 0.02
        done
        break
      fi
    done
  fi
fi
exec ${JSON.stringify(realGit)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );

        const mcodeRealPath = path.join(ctx.binDir, "mcode-real.mjs");
        renameSync(path.join(ctx.binDir, "mcode"), mcodeRealPath);
        const probeGateEnable = path.join(ctx.rootDir, "probe-gate-enable");
        const probeGateEntered = path.join(ctx.rootDir, "probe-gate-entered");
        const probeGateRelease = path.join(ctx.rootDir, "probe-gate-release");
        writeFileSync(
          path.join(ctx.binDir, "mcode"),
          `#!/usr/bin/env bash
set -euo pipefail
if [[ -f ${JSON.stringify(probeGateEnable)} ]]; then
  touch ${JSON.stringify(probeGateEntered)}
  deadline=$((SECONDS + 6))
  while [[ ! -f ${JSON.stringify(probeGateRelease)} && $SECONDS -lt $deadline ]]; do
    sleep 0.02
  done
fi
exec ${JSON.stringify(mcodeRealPath)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );

        // Interleaving A: `close A` passes occupancy check and pauses in `git status` -> concurrent `create B --workspace inherit` must NOT see W deleted mid-creation!
        const cA = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cA.exitCode, 0, cA.stderr);
        const sesA = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA.stdout).data;
        const wtA = sesA.workspace.worktreePath;

        writeFileSync(gitGateTarget, wtA, "utf8");
        writeFileSync(gitGateEnable, "1", "utf8");

        const closeAPromise = runSourceCliCommand({
          args: ["close", sesA.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        await waitForFile(gitGateEntered);

        const createBConcurrent = runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA,
          env: ctx.env,
        });
        await new Promise((r) => setTimeout(r, 150));
        writeFileSync(gitGateRelease, "go", "utf8");

        const [closeARes, createBRes] = await Promise.all([
          closeAPromise,
          createBConcurrent,
        ]);
        assert.equal(closeARes.exitCode, 0, closeARes.stderr);
        assert.equal(existsSync(wtA), false);
        assert.equal(createBRes.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(createBRes.stderr).data
            .code,
          "INVALID_CWD",
        );

        rmSync(gitGateEnable, { force: true });
        rmSync(gitGateEntered, { force: true });
        rmSync(gitGateRelease, { force: true });

        // Interleaving B: `create B --workspace inherit` pauses in target probe -> concurrent `close A2` and `gc` MUST retain W2!
        const cA2 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cA2.exitCode, 0, cA2.stderr);
        const sesA2 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA2.stdout).data;
        const wtA2 = sesA2.workspace.worktreePath;

        writeFileSync(probeGateEnable, "1", "utf8");

        const createB2Promise = runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA2,
          env: ctx.env,
        });
        await waitForFile(probeGateEntered);

        const closeA2DuringProbe = await runSourceCliCommand({
          args: ["close", sesA2.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeA2DuringProbe.exitCode, 0, closeA2DuringProbe.stderr);
        const closeA2Data = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreeRetainedReason?: string;
        }>(closeA2DuringProbe.stdout).data;
        assert.equal(closeA2Data.worktreeRetained, true);
        assert.equal(closeA2Data.worktreeRetainedReason, "shared_in_use");

        const gcDuringProbe = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcDuringProbe.exitCode, 0, gcDuringProbe.stderr);
        assert.equal(
          parseJsonData<{
            readonly retainedWorktreePaths: readonly string[];
          }>(gcDuringProbe.stdout).data.retainedWorktreePaths.includes(wtA2),
          true,
        );
        assert.equal(existsSync(wtA2), true);

        writeFileSync(probeGateRelease, "go", "utf8");
        const createB2Res = await createB2Promise;
        assert.equal(createB2Res.exitCode, 0, createB2Res.stderr);
        const sesB2Id = parseJsonData<{ readonly sessionId: string }>(
          createB2Res.stdout,
        ).data.sessionId;
        assert.equal(existsSync(wtA2), true);

        // B2 can execute a turn in wtA2; closing B2 reclaims wtA2 cleanly.
        const sendB2 = await runSourceCliCommand({
          args: ["send", sesB2Id, "-p", "interleave-ok"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendB2.exitCode, 0, sendB2.stderr);
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesB2Id],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        assert.equal(existsSync(wtA2), false);

        rmSync(probeGateEnable, { force: true });
        rmSync(probeGateEntered, { force: true });
        rmSync(probeGateRelease, { force: true });

        // Interleaving C: `gc` orphan sweep paused in `git status` on an orphan vs concurrent `create --workspace inherit` on that orphan!
        const orphanRaceGroup = path.join(
          ctx.stateDir,
          "worktrees",
          "orphan-race-group",
        );
        mkdirSync(orphanRaceGroup, { recursive: true });
        const orphanRaceWt = path.join(orphanRaceGroup, "ses_orphan_race");
        git(
          ctx.repoDir,
          "worktree",
          "add",
          "--detach",
          "--quiet",
          orphanRaceWt,
          "HEAD",
        );

        writeFileSync(gitGateTarget, orphanRaceWt, "utf8");
        writeFileSync(gitGateEnable, "1", "utf8");

        const gcOrphanPromise = runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        await waitForFile(gitGateEntered);

        const createOnOrphanConcurrent = runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "race-orphan",
          ],
          cwd: orphanRaceWt,
          env: ctx.env,
        });
        await new Promise((r) => setTimeout(r, 150));
        writeFileSync(gitGateRelease, "go", "utf8");

        const [gcOrphanRes, invokeOrphanRes] = await Promise.all([
          gcOrphanPromise,
          createOnOrphanConcurrent,
        ]);
        assert.equal(gcOrphanRes.exitCode, 0, gcOrphanRes.stderr);
        assert.equal(existsSync(orphanRaceWt), false);
        assert.equal(invokeOrphanRes.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(invokeOrphanRes.stderr)
            .data.code,
          "INVALID_CWD",
        );

        rmSync(gitGateEnable, { force: true });
        rmSync(gitGateEntered, { force: true });
        rmSync(gitGateRelease, { force: true });

        // 6. Inherit user with an `unknown` turn after daemon crash protects closed creator's worktree across `gc`.
        const borrowerStarted = path.join(ctx.rootDir, "borrower-started");
        ctx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "hang-for-unknown",
              turnStartedFile: borrowerStarted,
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        const cOwnerUnk = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cOwnerUnk.exitCode, 0, cOwnerUnk.stderr);
        const sOwnerUnk = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cOwnerUnk.stdout).data;
        const wtOwnerUnk = sOwnerUnk.workspace.worktreePath;

        const invBorrowerUnk = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "hang-for-unknown",
            "--detach",
          ],
          cwd: wtOwnerUnk,
          env: ctx.env,
        });
        assert.equal(invBorrowerUnk.exitCode, 0, invBorrowerUnk.stderr);
        const bUnk = parseJsonData<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invBorrowerUnk.stdout).data;

        // The worker has a recorded PID by the time it receives the prompt.
        await waitForFile(borrowerStarted);
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sOwnerUnk.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        await ctx.killDaemonForcefully();

        const gcWithUnknownBorrower = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcWithUnknownBorrower.exitCode, 0);
        assert.equal(
          parseJsonData<{
            readonly retainedWorktreePaths: readonly string[];
          }>(gcWithUnknownBorrower.stdout).data.retainedWorktreePaths.includes(
            wtOwnerUnk,
          ),
          true,
        );
        assert.equal(existsSync(wtOwnerUnk), true);

        // Force-stop B via `kill` -> terminates surviving worker group, closes B, and reclaims clean wtOwnerUnk!
        const killBUnk = await runSourceCliCommand({
          args: ["kill", bUnk.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(killBUnk.exitCode, 0, killBUnk.stderr);
        assert.equal(existsSync(wtOwnerUnk), false);
      });
    },
  );

  void it(
    "propagates deferred preservedGitRef and retention metadata into CloseReceipt when closing inherit users of a derived worktree",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        // 1. Counterexample 1A: A creates W with unmerged commit C1; B1 & B2 inherit W.
        //    Closing A retains W (shared_in_use). Closing B1 reflects shared_in_use.
        //    Closing last user B2 preserves refs/star/sessions/<A> and returns it on B2's CloseReceipt (JSON + text),
        //    while B2.session.workspace keeps its own `inherit` fields.
        const cA = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cA.exitCode, 0, cA.stderr);
        const sesA = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cA.stdout).data;
        const wtA = sesA.workspace.worktreePath;

        writeFileSync(path.join(wtA, "commit-c1.txt"), "c1-payload\n", "utf8");
        git(wtA, "add", "commit-c1.txt");
        git(wtA, "commit", "-q", "-m", "unmerged commit c1");

        const cB1 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA,
          env: ctx.env,
        });
        assert.equal(cB1.exitCode, 0, cB1.stderr);
        const sesB1 = parseJsonData<{ readonly sessionId: string }>(
          cB1.stdout,
        ).data;

        // Closing B0 while owner A is still open reflects active_session without changing B0.session.workspace.
        const cB0 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA,
          env: ctx.env,
        });
        assert.equal(cB0.exitCode, 0, cB0.stderr);
        const sesB0 = parseJsonData<{ readonly sessionId: string }>(
          cB0.stdout,
        ).data;
        const closeB0WhileAOpen = await runSourceCliCommand({
          args: ["close", sesB0.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeB0WhileAOpen.exitCode, 0, closeB0WhileAOpen.stderr);
        const closeB0Data = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
              readonly worktreePath?: string;
            };
          };
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeB0WhileAOpen.stdout).data;
        assert.equal(closeB0Data.session.workspace.mode, "inherit");
        assert.equal(closeB0Data.session.workspace.worktreeRetained, false);
        assert.equal(closeB0Data.session.workspace.worktreePath, undefined);
        assert.equal(closeB0Data.worktreeRetained, true);
        assert.equal(closeB0Data.worktreePath, wtA);
        assert.equal(closeB0Data.worktreeRetainedReason, "active_session");
        assert.ok(closeB0Data.worktreeRetainedDetail?.includes(wtA));

        const cB2 = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: wtA,
          env: ctx.env,
        });
        assert.equal(cB2.exitCode, 0, cB2.stderr);
        const sesB2 = parseJsonData<{ readonly sessionId: string }>(
          cB2.stdout,
        ).data;

        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesA.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );

        const closeB1 = await runSourceCliCommand({
          args: ["close", sesB1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeB1.exitCode, 0, closeB1.stderr);
        const closeB1Data = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
            };
          };
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeB1.stdout).data;
        assert.equal(closeB1Data.session.workspace.mode, "inherit");
        assert.equal(closeB1Data.session.workspace.worktreeRetained, false);
        assert.equal(closeB1Data.worktreeRetained, true);
        assert.equal(closeB1Data.worktreePath, wtA);
        assert.equal(closeB1Data.worktreeRetainedReason, "shared_in_use");
        assert.ok(
          closeB1Data.worktreeRetainedDetail?.includes(sesB2.sessionId),
        );

        const closeB2Json = await runSourceCliCommand({
          args: ["close", sesB2.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeB2Json.exitCode, 0, closeB2Json.stderr);
        const closeB2Data = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
              readonly worktreePath?: string;
              readonly reclamation?: {
                readonly reclaimedAt: string;
                readonly commitHash: string;
                readonly preservedGitRef: string;
              };
            };
          };
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly preservedGitRef?: string;
          readonly reclamation?: {
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          };
        }>(closeB2Json.stdout).data;
        const expectedRefA = `refs/star/sessions/${sesA.sessionId}`;
        assert.equal(closeB2Data.session.workspace.mode, "inherit");
        assert.equal(closeB2Data.session.workspace.worktreeRetained, false);
        assert.equal(closeB2Data.session.workspace.worktreePath, undefined);
        assert.equal(closeB2Data.session.workspace.reclamation, undefined);
        assert.equal(closeB2Data.worktreeRetained, false);
        assert.equal(closeB2Data.worktreePath, undefined);
        assert.equal(closeB2Data.worktreeRetainedReason, undefined);
        assert.equal(closeB2Data.preservedGitRef, expectedRefA);
        assert.equal(closeB2Data.reclamation?.preservedGitRef, expectedRefA);
        assert.equal(existsSync(wtA), false);
        assert.equal(
          git(ctx.repoDir, "show", `${expectedRefA}:commit-c1.txt`),
          "c1-payload",
        );

        // Idempotent repeat close in text mode also surfaces historical reclamation evidence.
        const closeB2Text = await runSourceCliCommand({
          args: ["close", sesB2.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeB2Text.exitCode, 0, closeB2Text.stderr);
        assert.equal(closeB2Text.stdout.includes("ReclamationHistory"), true);
        assert.equal(
          closeB2Text.stdout.includes(`preservedGitRef=${expectedRefA}`),
          true,
        );

        // 1A-kill: `kill <B>` as last user with active hanging turn also returns preservedGitRef.
        ctx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "hang-for-kill-receipt",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
            },
          ],
        });
        const cAKill = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cAKill.exitCode, 0, cAKill.stderr);
        const sesAKill = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cAKill.stdout).data;
        const wtAKill = sesAKill.workspace.worktreePath;
        writeFileSync(
          path.join(wtAKill, "kill-c1.txt"),
          "kill-c1-payload\n",
          "utf8",
        );
        git(wtAKill, "add", "kill-c1.txt");
        git(wtAKill, "commit", "-q", "-m", "commit before kill");

        const invBKill = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "hang-for-kill-receipt",
            "--detach",
          ],
          cwd: wtAKill,
          env: ctx.env,
        });
        assert.equal(invBKill.exitCode, 0, invBKill.stderr);
        const sesBKill = parseJsonData<{ readonly sessionId: string }>(
          invBKill.stdout,
        ).data;
        await new Promise((r) => setTimeout(r, 150));

        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", sesAKill.sessionId],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        const killB = await runSourceCliCommand({
          args: ["kill", sesBKill.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(killB.exitCode, 0, killB.stderr);
        const killBData = parseJsonData<{
          readonly session: {
            readonly lifecycle: string;
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
            };
          };
          readonly worktreeRetained: boolean;
          readonly preservedGitRef?: string;
        }>(killB.stdout).data;
        const expectedKillRef = `refs/star/sessions/${sesAKill.sessionId}`;
        assert.equal(killBData.session.lifecycle, "aborted");
        assert.equal(killBData.session.workspace.mode, "inherit");
        assert.equal(killBData.session.workspace.worktreeRetained, false);
        assert.equal(killBData.worktreeRetained, false);
        assert.equal(killBData.preservedGitRef, expectedKillRef);
        assert.equal(existsSync(wtAKill), false);

        // 2. Counterexample 1B: dirty file, git status failure, update-ref failure, and --keep-worktree
        //    all return truthful worktreeRetained + worktreePath + worktreeRetainedReason + worktreeRetainedDetail on close <B>.
        const createSharedPair = async () => {
          const ca = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(ca.exitCode, 0, ca.stderr);
          const owner = parseJsonData<{
            readonly sessionId: string;
            readonly workspace: { readonly worktreePath: string };
          }>(ca.stdout).data;
          const cb = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
            ],
            cwd: owner.workspace.worktreePath,
            env: ctx.env,
          });
          assert.equal(cb.exitCode, 0, cb.stderr);
          const borrower = parseJsonData<{ readonly sessionId: string }>(
            cb.stdout,
          ).data;
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["close", owner.sessionId],
                cwd: ctx.repoDir,
                env: ctx.env,
              })
            ).exitCode,
            0,
          );
          return {
            ownerId: owner.sessionId,
            borrowerId: borrower.sessionId,
            wtPath: owner.workspace.worktreePath,
          };
        };

        // 2a. Unignored file -> dirty_workspace
        const pairDirty = await createSharedPair();
        writeFileSync(
          path.join(pairDirty.wtPath, "new-unignored.txt"),
          "keep-dirty\n",
          "utf8",
        );
        const closeDirty = await runSourceCliCommand({
          args: ["close", pairDirty.borrowerId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeDirty.exitCode, 0, closeDirty.stderr);
        const closeDirtyData = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
              readonly worktreePath?: string;
            };
          };
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeDirty.stdout).data;
        assert.equal(closeDirtyData.session.workspace.mode, "inherit");
        assert.equal(closeDirtyData.session.workspace.worktreeRetained, false);
        assert.equal(closeDirtyData.session.workspace.worktreePath, undefined);
        assert.equal(closeDirtyData.worktreeRetained, true);
        assert.equal(closeDirtyData.worktreePath, pairDirty.wtPath);
        assert.equal(closeDirtyData.worktreeRetainedReason, "dirty_workspace");
        assert.ok(
          closeDirtyData.worktreeRetainedDetail?.includes(pairDirty.wtPath),
        );
        assert.equal(existsSync(pairDirty.wtPath), true);

        const closeDirtyText = await runSourceCliCommand({
          args: ["close", pairDirty.borrowerId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeDirtyText.exitCode, 0, closeDirtyText.stderr);
        assert.equal(
          closeDirtyText.stdout.includes(`WorktreePath: ${pairDirty.wtPath}`),
          true,
        );
        assert.equal(
          closeDirtyText.stdout.includes(
            "WorktreeRetainedReason: dirty_workspace",
          ),
          true,
        );

        // 2b. Explicit --keep-worktree on borrower (and also inherited from owner --keep-worktree)
        const pairKeep = await createSharedPair();
        const closeKeep = await runSourceCliCommand({
          args: ["close", pairKeep.borrowerId, "--keep-worktree"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeKeep.exitCode, 0, closeKeep.stderr);
        const closeKeepData = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly mode: string;
              readonly worktreeRetained: boolean;
            };
          };
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeKeep.stdout).data;
        assert.equal(closeKeepData.session.workspace.mode, "inherit");
        assert.equal(closeKeepData.session.workspace.worktreeRetained, false);
        assert.equal(closeKeepData.worktreeRetained, true);
        assert.equal(closeKeepData.worktreePath, pairKeep.wtPath);
        assert.equal(closeKeepData.worktreeRetainedReason, "explicit_keep");
        assert.ok(
          closeKeepData.worktreeRetainedDetail?.includes(pairKeep.wtPath),
        );
        assert.equal(existsSync(pairKeep.wtPath), true);

        // Owner closed with --keep-worktree -> borrower closing without --keep-worktree also reports explicit_keep!
        const cOwnerKeep = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cOwnerKeep.exitCode, 0);
        const ownerKeep = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cOwnerKeep.stdout).data;
        const cBorrowerAfterKeep = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: ownerKeep.workspace.worktreePath,
          env: ctx.env,
        });
        assert.equal(cBorrowerAfterKeep.exitCode, 0);
        const borrowerAfterKeep = parseJsonData<{ readonly sessionId: string }>(
          cBorrowerAfterKeep.stdout,
        ).data;
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["close", ownerKeep.sessionId, "--keep-worktree"],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );
        const closeBorrowerAfterKeep = await runSourceCliCommand({
          args: ["close", borrowerAfterKeep.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeBorrowerAfterKeep.exitCode, 0);
        const closeBorrowerAfterKeepData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeBorrowerAfterKeep.stdout).data;
        assert.equal(closeBorrowerAfterKeepData.worktreeRetained, true);
        assert.equal(
          closeBorrowerAfterKeepData.worktreePath,
          ownerKeep.workspace.worktreePath,
        );
        assert.equal(
          closeBorrowerAfterKeepData.worktreeRetainedReason,
          "explicit_keep",
        );
        assert.ok(
          closeBorrowerAfterKeepData.worktreeRetainedDetail?.includes(
            ownerKeep.workspace.worktreePath,
          ),
        );

        // 2c. update-ref failure -> ref_preservation_failed
        const pairRefFail = await createSharedPair();
        writeFileSync(
          path.join(pairRefFail.wtPath, "unbranched.txt"),
          "needs-ref\n",
          "utf8",
        );
        git(pairRefFail.wtPath, "add", "unbranched.txt");
        git(pairRefFail.wtPath, "commit", "-q", "-m", "needs ref");

        const refBlockerDir = path.join(
          ctx.repoDir,
          ".git",
          "refs",
          "star",
          "sessions",
          pairRefFail.ownerId,
        );
        mkdirSync(refBlockerDir, { recursive: true });
        writeFileSync(
          path.join(refBlockerDir, "blocker"),
          "block-ref\n",
          "utf8",
        );
        try {
          const closeRefFail = await runSourceCliCommand({
            args: ["close", pairRefFail.borrowerId],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(closeRefFail.exitCode, 0, closeRefFail.stderr);
          const closeRefFailData = parseJsonData<{
            readonly worktreeRetained: boolean;
            readonly worktreePath?: string;
            readonly worktreeRetainedReason?: string;
            readonly worktreeRetainedDetail?: string;
            readonly preservedGitRef?: string;
          }>(closeRefFail.stdout).data;
          assert.equal(closeRefFailData.worktreeRetained, true);
          assert.equal(closeRefFailData.worktreePath, pairRefFail.wtPath);
          assert.equal(
            closeRefFailData.worktreeRetainedReason,
            "ref_preservation_failed",
          );
          assert.ok(
            closeRefFailData.worktreeRetainedDetail?.includes(
              pairRefFail.wtPath,
            ),
          );
          assert.equal(closeRefFailData.preservedGitRef, undefined);
          assert.equal(existsSync(pairRefFail.wtPath), true);
        } finally {
          rmSync(refBlockerDir, { recursive: true, force: true });
        }

        // 2d. git status failure -> git_inspection_failed
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const failStatusMarker = path.join(ctx.rootDir, "fail-shared-status");
        const gitWrapperPath = path.join(ctx.binDir, "git");
        writeFileSync(
          gitWrapperPath,
          `#!/usr/bin/env bash
set -euo pipefail
if [[ -f ${JSON.stringify(failStatusMarker)} ]]; then
  for arg in "$@"; do
    if [[ "$arg" == "status" ]]; then
      echo "simulated shared git status failure" >&2
      exit 128
    fi
  done
fi
exec ${JSON.stringify(realGit)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );
        const pairStatusFail = await createSharedPair();
        writeFileSync(failStatusMarker, "1\n", "utf8");
        const closeStatusFail = await runSourceCliCommand({
          args: ["close", pairStatusFail.borrowerId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeStatusFail.exitCode, 0, closeStatusFail.stderr);
        const closeStatusFailData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
        }>(closeStatusFail.stdout).data;
        assert.equal(closeStatusFailData.worktreeRetained, true);
        assert.equal(closeStatusFailData.worktreePath, pairStatusFail.wtPath);
        assert.equal(
          closeStatusFailData.worktreeRetainedReason,
          "git_inspection_failed",
        );
        assert.ok(
          closeStatusFailData.worktreeRetainedDetail?.includes(
            pairStatusFail.wtPath,
          ),
        );
        assert.equal(existsSync(pairStatusFail.wtPath), true);
        rmSync(failStatusMarker, { force: true });
        rmSync(gitWrapperPath, { force: true });

        // Clean up retained worktrees via gc after unblocking git status.
        rmSync(path.join(pairDirty.wtPath, "new-unignored.txt"), {
          force: true,
        });
        assert.equal(
          (
            await runSourceCliCommand({
              args: ["gc", "--idle-ms", "0"],
              cwd: ctx.repoDir,
              env: ctx.env,
            })
          ).exitCode,
          0,
        );

        // 3. Ordinary external inherit directory still returns worktreeRetained: false (even with --keep-worktree).
        const cExt = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cExt.exitCode, 0);
        const sesExt = parseJsonData<{ readonly sessionId: string }>(
          cExt.stdout,
        ).data;
        const closeExt = await runSourceCliCommand({
          args: ["close", sesExt.sessionId, "--keep-worktree"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeExt.exitCode, 0, closeExt.stderr);
        const closeExtData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly worktreePath?: string;
          readonly worktreeRetainedReason?: string;
          readonly worktreeRetainedDetail?: string;
          readonly preservedGitRef?: string;
        }>(closeExt.stdout).data;
        assert.equal(closeExtData.worktreeRetained, false);
        assert.equal(closeExtData.worktreePath, undefined);
        assert.equal(closeExtData.worktreeRetainedReason, undefined);
        assert.equal(closeExtData.worktreeRetainedDetail, undefined);
        assert.equal(closeExtData.preservedGitRef, undefined);
      });
    },
  );

  void it(
    "resolves dangling symlink STAR_WORKTREES_DIR on create and gc, merges distinct aliases to the same uncreated target, and rejects symlink loops or uncreatable paths with HTTP 409 / exit code 1",
    { timeout: 60_000 },
    async (t) => {
      const root = mkdtempSync(path.join(tmpdir(), "star-wt-alias-"));
      try {
        // 1. Dangling symlink on `star gc` creates the target directory instead of crashing with exit code 70.
        const gcTarget = path.join(root, "gc-target-wt");
        const gcAlias = path.join(root, "gc-alias-wt");
        symlinkSync(gcTarget, gcAlias);

        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              STAR_WORKTREES_DIR: gcAlias,
              STAR_NODE_NAME: "node-gc-alias",
            },
          },
          async (ctx) => {
            const gcRes = await runSourceCliCommand({
              args: ["gc", "--idle-ms", "0"],
              cwd: ctx.repoDir,
              env: ctx.env,
            });
            assert.equal(gcRes.exitCode, 0, gcRes.stderr);
            assert.equal(existsSync(gcTarget), true);
            assert.equal(
              existsSync(path.join(gcTarget, ".star-worktree-owner.json")),
              true,
            );
          },
        );

        // 2. Two symlinks pointing to the same uncreated target: Node A succeeds via alias1, Node B is rejected with 409 / exit code 1 via alias2.
        const sharedUncreated = path.join(root, "shared-uncreated-wt");
        const aliasOne = path.join(root, "alias-one");
        const aliasTwo = path.join(root, "alias-two");
        symlinkSync(sharedUncreated, aliasOne);
        symlinkSync(sharedUncreated, aliasTwo);

        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              STAR_WORKTREES_DIR: aliasOne,
              STAR_NODE_NAME: "node-alias-a",
            },
          },
          async (ctxA) => {
            const createA = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
              ],
              cwd: ctxA.repoDir,
              env: ctxA.env,
            });
            assert.equal(createA.exitCode, 0, createA.stderr);
            assert.equal(existsSync(sharedUncreated), true);
            const sesA = parseJsonData<{
              readonly sessionId: string;
              readonly workspace: { readonly worktreePath: string };
            }>(createA.stdout).data;
            assert.equal(existsSync(sesA.workspace.worktreePath), true);

            await withIsolatedTestEnv(
              t,
              {
                extraEnv: {
                  STAR_WORKTREES_DIR: aliasTwo,
                  STAR_NODE_NAME: "node-alias-b",
                },
              },
              async (ctxB) => {
                const createB = await runSourceCliCommand({
                  args: [
                    "create",
                    "--harness",
                    "mcode",
                    "--model",
                    "acme/shared-model",
                    "--workspace",
                    "worktree",
                  ],
                  cwd: ctxB.repoDir,
                  env: ctxB.env,
                });
                assert.equal(createB.exitCode, 1);
                assert.equal(
                  parseJsonFailure<{ readonly code: string }>(createB.stderr)
                    .data.code,
                  "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
                );

                const gcB = await runSourceCliCommand({
                  args: ["gc", "--idle-ms", "0"],
                  cwd: ctxB.repoDir,
                  env: ctxB.env,
                });
                assert.equal(gcB.exitCode, 1);
                assert.equal(
                  parseJsonFailure<{ readonly code: string }>(gcB.stderr).data
                    .code,
                  "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
                );
              },
            );

            assert.equal(
              (
                await runSourceCliCommand({
                  args: ["close", sesA.sessionId],
                  cwd: ctxA.repoDir,
                  env: ctxA.env,
                })
              ).exitCode,
              0,
            );
          },
        );

        // 3. Symlink loop and uncreatable path return HTTP 409 / CLI exit code 1 (never HTTP 500 / exit code 70).
        const loopA = path.join(root, "loop-a");
        const loopB = path.join(root, "loop-b");
        symlinkSync(loopB, loopA);
        symlinkSync(loopA, loopB);

        const blockingFile = path.join(root, "blocking-file");
        writeFileSync(blockingFile, "not-a-dir\n", "utf8");
        const uncreatablePath = path.join(blockingFile, "wt");

        for (const invalidWtDir of [loopA, uncreatablePath]) {
          await withIsolatedTestEnv(
            t,
            {
              extraEnv: {
                STAR_WORKTREES_DIR: invalidWtDir,
                STAR_NODE_NAME: "node-invalid-wt",
              },
            },
            async (ctxBad) => {
              const createBad = await runSourceCliCommand({
                args: [
                  "create",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "worktree",
                ],
                cwd: ctxBad.repoDir,
                env: ctxBad.env,
              });
              assert.equal(createBad.exitCode, 1, createBad.stderr);
              assert.equal(
                parseJsonFailure<{ readonly code: string }>(createBad.stderr)
                  .data.code,
                "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
              );

              const gcBad = await runSourceCliCommand({
                args: ["gc", "--idle-ms", "0"],
                cwd: ctxBad.repoDir,
                env: ctxBad.env,
              });
              assert.equal(gcBad.exitCode, 1, gcBad.stderr);
              assert.equal(
                parseJsonFailure<{ readonly code: string }>(gcBad.stderr).data
                  .code,
                "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
              );

              const client = await ctxBad.getDaemonClient();
              const httpCreate = await client.v1.sessions.$post({
                json: {
                  harness: "mcode",
                  model: "acme/shared-model",
                  workspace: "worktree",
                  cwd: ctxBad.repoDir,
                },
              });
              assert.equal(httpCreate.status, 409);

              const httpGc = await client.v1.gc.$post({ json: {} });
              assert.equal(httpGc.status, 409);
            },
          );
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  void it(
    "exposes creatorSessionId and activeUserSessionIds via CLI and SDK, skips Git while shared, rejects inherit on reclaimed worktrees, enforces monotonic keepWorktree, preserves dirty worktrees on kill, and keeps repeat close/gc idempotent",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const subDir = path.join(ctx.repoDir, "packages", "review");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          path.join(subDir, "mod.ts"),
          "export const v = 1;\n",
          "utf8",
        );
        git(ctx.repoDir, "add", ".");
        git(ctx.repoDir, "commit", "-q", "-m", "add review subdir");

        const sdk = createStarClient({
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // 1. Create A (worktree), B (inherit subdir of A), and C (ordinary external inherit).
        const createdA = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "worktree",
          cwd: ctx.repoDir,
        });
        const sesA = createdA.session;
        const wtA = sesA.workspace.worktreePath!;
        assert.equal(sesA.workspace.creatorSessionId, sesA.sessionId);
        assert.deepStrictEqual(sesA.workspace.activeUserSessionIds, [
          sesA.sessionId,
        ]);

        const createdB = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: path.join(wtA, "packages", "review"),
        });
        const sesB = createdB.session;
        assert.equal(sesB.workspace.creatorSessionId, sesA.sessionId);
        assert.deepStrictEqual(sesB.workspace.activeUserSessionIds, [
          sesA.sessionId,
          sesB.sessionId,
        ]);

        const createdC = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
        });
        assert.equal(createdC.session.workspace.creatorSessionId, undefined);
        assert.equal(
          createdC.session.workspace.activeUserSessionIds,
          undefined,
        );

        // Text mode exposes CreatorSession and ActiveUsers only for managed worktrees.
        const statusAText = await runSourceCliCommand({
          args: ["status", sesA.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusAText.exitCode, 0, statusAText.stderr);
        assert.ok(
          statusAText.stdout.includes(`CreatorSession: ${sesA.sessionId}`),
        );
        assert.ok(
          statusAText.stdout.includes(
            `ActiveUsers: ${sesA.sessionId},${sesB.sessionId}`,
          ),
        );

        const statusCText = await runSourceCliCommand({
          args: ["status", createdC.session.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusCText.exitCode, 0, statusCText.stderr);
        assert.equal(statusCText.stdout.includes("CreatorSession:"), false);
        assert.equal(statusCText.stdout.includes("ActiveUsers:"), false);

        // 2. Wrap git to verify closing creator A while reviewer B is active triggers ZERO git commands.
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const gitLogPath = path.join(ctx.rootDir, "git-close-a.log");
        const gitWrapperPath = path.join(ctx.binDir, "git");
        writeFileSync(
          gitWrapperPath,
          `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> ${JSON.stringify(gitLogPath)}
exec ${JSON.stringify(realGit)} "$@"
`,
          { encoding: "utf8", mode: 0o755 },
        );

        // Restart daemon so its PATH includes the git call-logging wrapper.
        await ctx.stopDaemonGracefully();
        const closeA = await sdk.closeSession({ sessionId: sesA.sessionId });
        assert.equal(closeA.worktreeRetained, true);
        assert.equal(closeA.worktreeRetainedReason, "shared_in_use");
        assert.deepStrictEqual(closeA.session.workspace.activeUserSessionIds, [
          sesB.sessionId,
        ]);
        assert.equal(existsSync(wtA), true);
        assert.equal(
          existsSync(gitLogPath),
          false,
          `Expected zero git invocations while closing creator of active shared worktree, got: ${existsSync(gitLogPath) ? readFileSync(gitLogPath, "utf8") : ""}`,
        );
        rmSync(gitWrapperPath, { force: true });

        // Reviewer B remains usable after creator A closed.
        const statusB = await sdk.getSessionStatus({
          sessionId: sesB.sessionId,
        });
        assert.equal(
          statusB.session.workspace.creatorSessionId,
          sesA.sessionId,
        );
        assert.deepStrictEqual(statusB.session.workspace.activeUserSessionIds, [
          sesB.sessionId,
        ]);
        const sentB = await sdk.sendTurn({
          sessionId: sesB.sessionId,
          prompt: "review-after-creator-closed",
        });
        assert.equal(sentB.turn.status, "running");
        const waitedB = await sdk.waitForTurns({
          ids: [sentB.turn.turnId],
          mode: "all",
        });
        assert.equal(waitedB.satisfied, true);

        // 3. B commits unextracted commit C1, then closes -> reclaimed with persistent ref.
        writeFileSync(
          path.join(wtA, "review-result.txt"),
          "approved-commit\n",
          "utf8",
        );
        git(wtA, "add", "review-result.txt");
        git(wtA, "commit", "-q", "-m", "review commit");
        const commitHash = git(wtA, "rev-parse", "HEAD");
        const expectedRef = `refs/star/sessions/${sesA.sessionId}`;

        const closeB = await sdk.closeSession({ sessionId: sesB.sessionId });
        assert.equal(closeB.worktreeRetained, false);
        assert.equal(closeB.preservedGitRef, expectedRef);
        assert.ok(closeB.reclamation !== undefined);
        assert.equal(closeB.reclamation.commitHash, commitHash);
        assert.equal(closeB.reclamation.preservedGitRef, expectedRef);
        assert.equal(existsSync(wtA), false);
        assert.equal(
          git(ctx.repoDir, "show", `${expectedRef}:review-result.txt`),
          "approved-commit",
        );

        const statusAJson = await runSourceCliCommand({
          args: ["status", sesA.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusAJson.exitCode, 0, statusAJson.stderr);
        const statusAData = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly creatorSessionId?: string;
              readonly activeUserSessionIds?: readonly string[];
              readonly reclamation?: {
                readonly reclaimedAt: string;
                readonly commitHash: string;
                readonly preservedGitRef: string;
              };
            };
          };
        }>(statusAJson.stdout).data.session.workspace;
        assert.equal(statusAData.creatorSessionId, sesA.sessionId);
        assert.deepStrictEqual(statusAData.activeUserSessionIds, []);
        assert.deepStrictEqual(statusAData.reclamation, closeB.reclamation);

        // Repeat close on both A and B plus gc are idempotent and preserve exact evidence.
        const repeatCloseA = await sdk.closeSession({
          sessionId: sesA.sessionId,
        });
        assert.deepStrictEqual(repeatCloseA.reclamation, closeB.reclamation);
        const repeatCloseB = await sdk.closeSession({
          sessionId: sesB.sessionId,
        });
        assert.deepStrictEqual(repeatCloseB.reclamation, closeB.reclamation);
        const repeatGc = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(repeatGc.exitCode, 0, repeatGc.stderr);
        const repeatGcData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly reclaimedWorktrees: readonly unknown[];
        }>(repeatGc.stdout).data;
        assert.equal(repeatGcData.removedWorktreePaths.length, 0);
        assert.equal(repeatGcData.reclaimedWorktrees.length, 0);
        assert.equal(
          git(ctx.repoDir, "show", `${expectedRef}:review-result.txt`),
          "approved-commit",
        );

        // 4. Inherit pointing to reclaimed managed worktree is rejected both when absent and when recreated as a stale dir.
        await assert.rejects(
          () =>
            sdk.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: wtA,
            }),
          (err) =>
            isStarClientError(err) &&
            err.code === "INVALID_CWD" &&
            /reclaimed/iu.test(err.message),
        );

        mkdirSync(wtA, { recursive: true });
        try {
          await assert.rejects(
            () =>
              sdk.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: wtA,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "WORKTREE_RECLAIMED",
          );
          const afterRejected = await sdk.getSessionStatus({
            sessionId: sesA.sessionId,
          });
          assert.deepStrictEqual(
            afterRejected.session.workspace.activeUserSessionIds,
            [],
          );
        } finally {
          rmSync(wtA, { recursive: true, force: true });
        }

        // 5. Monotonic keepWorktree from shared user B1 survives B2 closing without keepWorktree.
        const keepOwner = (
          await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: ctx.repoDir,
          })
        ).session;
        const keepWt = keepOwner.workspace.worktreePath!;
        const keepB1 = (
          await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: keepWt,
          })
        ).session;
        const keepB2 = (
          await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: keepWt,
          })
        ).session;
        const closeKeepOwner = await sdk.closeSession({
          sessionId: keepOwner.sessionId,
        });
        assert.equal(closeKeepOwner.worktreeRetainedReason, "shared_in_use");
        const closeKeepB1 = await sdk.closeSession({
          sessionId: keepB1.sessionId,
          keepWorktree: true,
        });
        assert.equal(closeKeepB1.worktreeRetained, true);
        assert.equal(closeKeepB1.worktreeRetainedReason, "shared_in_use");
        assert.match(
          closeKeepB1.worktreeRetainedDetail ?? "",
          /explicit_keep/u,
        );
        const closeKeepB2 = await sdk.closeSession({
          sessionId: keepB2.sessionId,
        });
        assert.equal(closeKeepB2.worktreeRetained, true);
        assert.equal(closeKeepB2.worktreeRetainedReason, "explicit_keep");
        assert.equal(existsSync(keepWt), true);
        assert.equal(
          (await sdk.getSessionStatus({ sessionId: keepOwner.sessionId }))
            .session.workspace.keepWorktree,
          true,
        );

        // 6. kill (`close --force`) with hanging turn preserves dirty tracked + unignored files AND unextracted commit once cleaned.
        ctx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "hang-kill-dirty",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
            },
          ],
        });
        const killInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "worktree",
          cwd: ctx.repoDir,
          prompt: "hang-kill-dirty",
        });
        const killWt = killInv.session.workspace.worktreePath!;
        await new Promise((r) => setTimeout(r, 150));

        writeFileSync(
          path.join(killWt, "committed.txt"),
          "safe-commit\n",
          "utf8",
        );
        git(killWt, "add", "committed.txt");
        git(killWt, "commit", "-q", "-m", "commit before kill");
        const killCommit = git(killWt, "rev-parse", "HEAD");
        writeFileSync(
          path.join(killWt, "README.md"),
          "dirty-tracked\n",
          "utf8",
        );
        writeFileSync(path.join(killWt, "unignored.txt"), "keep-me\n", "utf8");

        const killed = await sdk.closeSession({
          sessionId: killInv.session.sessionId,
          force: true,
        });
        assert.equal(killed.session.lifecycle, "aborted");
        assert.equal(killed.worktreeRetained, true);
        assert.equal(killed.worktreeRetainedReason, "dirty_workspace");
        assert.deepStrictEqual(
          killed.session.workspace.activeUserSessionIds,
          [],
        );
        assert.equal(
          readFileSync(path.join(killWt, "README.md"), "utf8"),
          "dirty-tracked\n",
        );
        assert.equal(
          readFileSync(path.join(killWt, "unignored.txt"), "utf8"),
          "keep-me\n",
        );

        git(killWt, "checkout", "--", "README.md");
        rmSync(path.join(killWt, "unignored.txt"), { force: true });
        const gcAfterClean = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcAfterClean.exitCode, 0, gcAfterClean.stderr);
        const gcData = parseJsonData<{
          readonly reclaimedWorktrees: readonly {
            readonly sessionId: string;
            readonly worktreePath: string;
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          }[];
        }>(gcAfterClean.stdout).data;
        const reclaimedEntry = gcData.reclaimedWorktrees.find(
          (e) => e.sessionId === killInv.session.sessionId,
        );
        assert.ok(reclaimedEntry !== undefined);
        assert.equal(reclaimedEntry.worktreePath, killWt);
        assert.equal(reclaimedEntry.commitHash, killCommit);
        assert.equal(
          reclaimedEntry.preservedGitRef,
          `refs/star/sessions/${killInv.session.sessionId}`,
        );
        assert.equal(existsSync(killWt), false);
        assert.equal(
          git(
            ctx.repoDir,
            "show",
            `${reclaimedEntry.preservedGitRef}:committed.txt`,
          ),
          "safe-commit",
        );

        await sdk.closeSession({ sessionId: createdC.session.sessionId });
      });
    },
  );

  void it(
    "keeps worktree retention at shared_in_use when child closes first with keepWorktree while owner is open, then transitions to explicit_keep and unblocks Hub switch",
    { timeout: 60_000 },
    async (t) => {
      const ingestToken = "tok_ingest_child_first_keep";
      const readToken = "tok_read_child_first_keep";
      const startHub = async (dbPath: string) => {
        const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
        const server: ChildProcess = spawn(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", entry],
          {
            env: {
              ...process.env,
              PORT: "0",
              HOST: "127.0.0.1",
              STAR_HUB_DB_PATH: dbPath,
              STAR_HUB_INGEST_TOKEN: ingestToken,
              STAR_HUB_READ_TOKEN: readToken,
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stderrBuf = "";
        server.stderr?.setEncoding("utf8");
        server.stderr?.on("data", (chunk: string) => {
          stderrBuf += chunk;
        });
        const stop = async () => {
          if (server.exitCode !== null || server.signalCode !== null) {
            return;
          }
          const closed = new Promise<void>((resolve) => {
            server.once("close", () => resolve());
          });
          server.kill("SIGTERM");
          await closed;
        };
        const baseUrl = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error(`Hub startup timeout. stderr=${stderrBuf}`));
          }, 15_000);
          if (server.stdout === null) {
            clearTimeout(timer);
            reject(new Error("Missing stdout on Hub child process"));
            return;
          }
          const rl = createInterface({ input: server.stdout });
          rl.on("line", (line) => {
            const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(
              line,
            );
            if (match?.[1] !== undefined) {
              clearTimeout(timer);
              rl.close();
              resolve(match[1]);
            }
          });
          server.once("exit", (code, signal) => {
            clearTimeout(timer);
            rl.close();
            reject(
              new Error(
                `Hub exited early code=${String(code)} signal=${String(signal)} stderr=${stderrBuf}`,
              ),
            );
          });
        });
        return { baseUrl, stop };
      };

      const hubRoot = mkdtempSync(path.join(tmpdir(), "star-child-keep-hubs-"));
      const hubA = await startHub(path.join(hubRoot, "hub-a.sqlite"));
      const hubB = await startHub(path.join(hubRoot, "hub-b.sqlite"));
      t.after(async () => {
        await hubA.stop();
        await hubB.stop();
        rmSync(hubRoot, { recursive: true, force: true });
      });

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_NODE_NAME: "node-child-first-keep",
            STAR_HUB_SYNC_INTERVAL_MS: "40",
            STAR_HUB_RETRY_BASE_MS: "40",
            STAR_HUB_RETRY_MAX_MS: "80",
          },
        },
        async (ctx) => {
          const sdk = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
          try {
            await sdk.configureNode({
              hubUrl: hubA.baseUrl,
              ingestToken,
            });
            const owner = (
              await sdk.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "worktree",
                cwd: ctx.repoDir,
              })
            ).session;
            const wtPath = owner.workspace.worktreePath!;
            const child = (
              await sdk.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: wtPath,
              })
            ).session;

            // Close child FIRST with keepWorktree: true while owner is still open.
            const childClose = await sdk.closeSession({
              sessionId: child.sessionId,
              keepWorktree: true,
            });
            assert.equal(childClose.worktreeRetained, true);
            assert.equal(childClose.worktreeRetainedReason, "shared_in_use");
            assert.match(
              childClose.worktreeRetainedDetail ?? "",
              /explicit_keep/u,
            );

            const ownerStatus = await sdk.getSessionStatus({
              sessionId: owner.sessionId,
            });
            assert.equal(ownerStatus.session.workspace.keepWorktree, true);
            assert.equal(
              ownerStatus.session.workspace.worktreeRetainedReason,
              "shared_in_use",
            );
            assert.match(
              ownerStatus.session.workspace.worktreeRetainedDetail ?? "",
              /explicit_keep/u,
            );

            // Closing owner transitions to terminal explicit_keep and allows switching to Hub B.
            const ownerClose = await sdk.closeSession({
              sessionId: owner.sessionId,
            });
            assert.equal(ownerClose.worktreeRetained, true);
            assert.equal(ownerClose.worktreeRetainedReason, "explicit_keep");
            assert.equal(existsSync(wtPath), true);

            const syncDeadline = Date.now() + 10_000;
            while (Date.now() < syncDeadline) {
              const st = await sdk.getSessionStatus({
                sessionId: owner.sessionId,
              });
              if (
                st.archiveSync?.state === "confirmed" &&
                st.archiveSync.pendingCount === 0
              ) {
                break;
              }
              await new Promise((r) => setTimeout(r, 50));
            }

            await sdk.configureNode({
              hubUrl: hubB.baseUrl,
              ingestToken,
            });
          } finally {
            await sdk.stopDaemon();
          }
        },
      );
    },
  );
});
