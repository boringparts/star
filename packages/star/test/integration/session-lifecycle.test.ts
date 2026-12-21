import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient } from "@boringparts/star/client";
import type { HubApi } from "@star/api/rpc";
import { portableExportRecordSchema } from "@star/protocol";
import { hc } from "hono/client";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  packageRoot,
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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

void describe("Full session lifecycle, worktree isolation, interrupt/wait, and GC", () => {
  void it(
    "covers create->prep->drift/recovery->send, monorepo worktrees, invoke equivalence, managed 403, and cold-resume replay filtering",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const sessionsFile = path.join(ctx.rootDir, "fake-sessions.json");
        const subDir = path.join(ctx.repoDir, "apps", "web");
        mkdirSync(subDir, { recursive: true });
        writeFileSync(
          path.join(ctx.repoDir, ".gitignore"),
          "*.ignored\n",
          "utf8",
        );
        writeFileSync(
          path.join(subDir, "app.ts"),
          "export const v = 1;\n",
          "utf8",
        );
        git(ctx.repoDir, "add", ".");
        git(ctx.repoDir, "commit", "-q", "-m", "add apps/web and gitignore");
        // Untracked ignored file in main repo must NEVER be copied into isolated worktree.
        writeFileSync(
          path.join(ctx.repoDir, "secret.ignored"),
          "DO_NOT_COPY\n",
          "utf8",
        );

        const baseModels = [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "high"],
            defaultEffort: "low",
            enabled: true,
          },
          {
            model: "globex/shared-model",
            provider: "globex",
            displayName: "shared-model",
            supportedEfforts: ["low"],
            defaultEffort: "low",
            enabled: true,
          },
        ];
        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
          emitHistoryReplayOnResume: true,
          models: baseModels,
          turns: [
            {
              matchPromptIncludes: "turn1-prep",
              appendHistoryToResult: true,
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "gap_t1",
                  _meta: {
                    transcriptGap: true,
                    gapSummary:
                      "Simulated harmless gap inside completed turn 1",
                  },
                  content: { type: "text", text: "" },
                },
              ],
              resultText: "TURN1_ASSISTANT_REPLY",
            },
            {
              matchPromptIncludes: "turn2-replay-filter",
              appendHistoryToResult: true,
              resultText: "TURN2_FRESH_REPLY",
            },
          ],
        });

        // 1. STAR_MANAGED=1 must reject `star create` with 403 / managedForbidden.
        const managedCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            subDir,
          ],
          cwd: ctx.repoDir,
          env: { ...ctx.env, STAR_MANAGED: "1" },
        });
        assert.equal(managedCreate.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(managedCreate.stderr).data
            .code,
          "MANAGED_RECURSION_FORBIDDEN",
        );

        // 2. Non-Git directory rejects `create --workspace worktree` clearly.
        const nonGitDir = path.join(ctx.rootDir, "plain-dir");
        mkdirSync(nonGitDir, { recursive: true });
        const nonGitCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            nonGitDir,
          ],
          cwd: nonGitDir,
          env: ctx.env,
        });
        assert.equal(nonGitCreate.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(nonGitCreate.stderr).data
            .code,
          "NOT_A_GIT_REPOSITORY",
        );

        // 3. Create monorepo worktree session WITHOUT --effort (`harness_default`).
        const cRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            subDir,
            "--request-id",
            "req-create-sub",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cRes.exitCode, 0, cRes.stderr);
        const created = parseJsonData<{
          readonly sessionId: string;
          readonly summaryStatus: string;
          readonly effortSelection: string;
          readonly turnCount: number;
          readonly workspace: {
            readonly mode: string;
            readonly baseCommit: string;
            readonly worktreePath: string;
            readonly effectiveCwd: string;
            readonly repoRelativeCwd: string;
          };
        }>(cRes.stdout).data;

        assert.equal(created.summaryStatus, "created");
        assert.equal(created.effortSelection, "harness_default");
        assert.equal(created.turnCount, 0);
        assert.equal(created.workspace.mode, "worktree");
        assert.ok(created.workspace.baseCommit.length >= 7);
        assert.equal(
          created.workspace.effectiveCwd,
          path.join(created.workspace.worktreePath, "apps", "web"),
        );
        assert.equal(
          created.workspace.worktreePath.startsWith(ctx.repoDir),
          false,
          "Worktree must live outside repo directory tree",
        );
        // Git tracked content present; untracked ignored file must NOT be copied; harness session NOT created yet!
        assert.equal(
          existsSync(path.join(created.workspace.effectiveCwd, "app.ts")),
          true,
        );
        assert.equal(
          existsSync(
            path.join(created.workspace.worktreePath, "secret.ignored"),
          ),
          false,
        );
        assert.equal(existsSync(sessionsFile), false);

        // Replay `create` returns same sessionId.
        const cReplay = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            subDir,
            "--request-id",
            "req-create-sub",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cReplay.exitCode, 0);
        assert.equal(
          parseJsonData<{
            readonly sessionId: string;
            readonly idempotentReplay: boolean;
          }>(cReplay.stdout).data.sessionId,
          created.sessionId,
        );
        assert.equal(
          parseJsonData<{ readonly idempotentReplay: boolean }>(cReplay.stdout)
            .data.idempotentReplay,
          true,
        );

        // Caller stages an untracked preparation file in worktree before first `send`.
        const prepFile = path.join(
          created.workspace.effectiveCwd,
          "prep-note.txt",
        );
        writeFileSync(prepFile, "caller prepared input\n", "utf8");

        // 4. `send` strictly forbids model/harness override via CLI & HTTP.
        const sendSwitchCli = await runSourceCliCommand({
          args: [
            "send",
            created.sessionId,
            "-p",
            "turn1-prep",
            "--harness",
            "codex",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendSwitchCli.exitCode, 2);

        // 5. Catalog drift before Turn 1: only other provider `globex/shared-model` remains -> rejects pre-acceptance!
        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
          models: [baseModels[1]!],
        });
        const sendDrift = await runSourceCliCommand({
          args: [
            "send",
            created.sessionId,
            "-p",
            "turn1-prep",
            "--request-id",
            "req-send-t1",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendDrift.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(sendDrift.stderr).data
            .code,
          "MODEL_NOT_FOUND",
        );
        assert.equal(existsSync(prepFile), true);
        const statusAfterDrift = await runSourceCliCommand({
          args: ["status", created.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(
          parseJsonData<{
            readonly session: {
              readonly summaryStatus: string;
              readonly turnCount: number;
            };
          }>(statusAfterDrift.stdout).data.session.summaryStatus,
          "created",
        );

        // 6. Recover catalog -> retry SAME requestId succeeds!
        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
          emitHistoryReplayOnResume: true,
          models: baseModels,
          turns: [
            {
              matchPromptIncludes: "turn1-prep",
              appendHistoryToResult: true,
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "gap_t1",
                  _meta: {
                    transcriptGap: true,
                    gapSummary:
                      "Simulated harmless gap inside completed turn 1",
                  },
                  content: { type: "text", text: "" },
                },
              ],
              resultText: "TURN1_ASSISTANT_REPLY",
            },
            {
              matchPromptIncludes: "turn2-replay-filter",
              appendHistoryToResult: true,
              resultText: "TURN2_FRESH_REPLY",
            },
          ],
        });

        const sendT1 = await runSourceCliCommand({
          args: [
            "send",
            created.sessionId,
            "-p",
            "turn1-prep",
            "--request-id",
            "req-send-t1",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendT1.exitCode, 0, sendT1.stderr);
        const t1Data = parseJsonData<{
          readonly turnId: string;
          readonly status: string;
        }>(sendT1.stdout).data;
        assert.equal(t1Data.status, "completed");

        // Commit prep-note.txt inside worktree so clean worktree doesn't block later close test.
        git(created.workspace.worktreePath, "add", ".");
        git(
          created.workspace.worktreePath,
          "commit",
          "-q",
          "-m",
          "commit prep",
        );

        // 7. Restart daemon cleanly -> Turn 1 with missing_gap MUST remain `completed` (NOT `lost`!),
        //    and Turn 2 cold resume must filter out replayed history items!
        await ctx.stopDaemonGracefully();
        const sendT2 = await runSourceCliCommand({
          args: ["send", created.sessionId, "-p", "turn2-replay-filter"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendT2.exitCode, 0, sendT2.stderr);
        const t2Data = parseJsonData<{
          readonly turnId: string;
          readonly resultText?: string;
        }>(sendT2.stdout).data;
        assert.ok(
          t2Data.resultText?.includes("[history:turn1-prep=>completed]"),
          `Expected cold resume to carry turn1 history, got: ${String(t2Data.resultText)}`,
        );

        const client = await ctx.getDaemonClient();
        const turnsAfterResumeRes = await client.v1.sessions[
          ":sessionId"
        ].turns.$get({
          param: { sessionId: created.sessionId },
          query: {},
        });
        assert.equal(turnsAfterResumeRes.status, 200);
        const turnsAfterResume = await turnsAfterResumeRes.json();
        assert.equal(turnsAfterResume.items[0]?.status, "completed");
        assert.equal(turnsAfterResume.items[0]?.hasTranscriptGap, true);
        assert.equal(turnsAfterResume.items[1]?.status, "completed");

        const t2TranscriptRes = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: created.sessionId },
          query: { turnId: t2Data.turnId },
        });
        assert.equal(t2TranscriptRes.status, 200);
        const t2Transcript = await t2TranscriptRes.json();
        const assistantItemsInT2 = t2Transcript.items.filter(
          (item) => item.kind === "assistant_message",
        );
        assert.equal(
          assistantItemsInT2.length,
          1,
          "Replayed history item must never duplicate inside Turn 2 transcript",
        );

        // Close session cleanly -> creates preservedGitRef and cleans worktree, commit remains extractable!
        const closeRes = await runSourceCliCommand({
          args: ["close", created.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);
        const closed = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly preservedGitRef?: string;
          readonly reclamation?: {
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          };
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
        }>(closeRes.stdout).data;
        assert.equal(closed.worktreeRetained, false);
        assert.equal(existsSync(created.workspace.worktreePath), false);
        assert.equal(
          closed.preservedGitRef,
          `refs/star/sessions/${created.sessionId}`,
        );
        assert.equal(
          closed.reclamation?.preservedGitRef,
          `refs/star/sessions/${created.sessionId}`,
        );
        assert.equal(
          closed.session.workspace.reclamation?.preservedGitRef,
          `refs/star/sessions/${created.sessionId}`,
        );
        assert.equal("headCommit" in closed.session.workspace, false);
        assert.equal("dirty" in closed.session.workspace, false);
        const extracted = git(
          ctx.repoDir,
          "show",
          `${closed.preservedGitRef}:apps/web/prep-note.txt`,
        );
        assert.equal(extracted, "caller prepared input");

        // Transcript remains queryable AFTER close & worktree removal!
        const transcriptAfterClose = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: created.sessionId },
          query: {},
        });
        assert.equal(transcriptAfterClose.status, 200);
        if (transcriptAfterClose.status !== 200) return;
        assert.ok((await transcriptAfterClose.json()).items.length >= 4);

        // 8. `invoke --workspace worktree` is semantically equivalent to `create` + `send`.
        const invWt = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            subDir,
            "-p",
            "turn1-prep",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(invWt.exitCode, 0, invWt.stderr);
        const invWtData = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: {
            readonly mode: string;
            readonly worktreePath: string;
            readonly effectiveCwd: string;
          };
        }>(invWt.stdout).data;
        assert.equal(invWtData.workspace.mode, "worktree");
        assert.equal(
          invWtData.workspace.effectiveCwd,
          path.join(invWtData.workspace.worktreePath, "apps", "web"),
        );
        const closeInvWt = await runSourceCliCommand({
          args: ["close", invWtData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeInvWt.exitCode, 0);

        // 9. Catalog drift keeps native model present but removes explicit --effort -> EFFORT_UNSUPPORTED pre-acceptance!
        const cEffort = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "worktree",
            "--cwd",
            subDir,
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(cEffort.exitCode, 0, cEffort.stderr);
        const effortSes = parseJsonData<{
          readonly sessionId: string;
          readonly effortSelection: string;
          readonly workspace: {
            readonly worktreePath: string;
            readonly effectiveCwd: string;
          };
        }>(cEffort.stdout).data;
        assert.equal(effortSes.effortSelection, "explicit");
        const effortPrep = path.join(
          effortSes.workspace.effectiveCwd,
          "prep-effort.txt",
        );
        writeFileSync(effortPrep, "keep-me\n", "utf8");

        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
          emitHistoryReplayOnResume: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            { matchPromptIncludes: "effort-ok", resultText: "EFFORT_DONE" },
          ],
        });

        const sendBadEffort = await runSourceCliCommand({
          args: [
            "send",
            effortSes.sessionId,
            "-p",
            "effort-ok",
            "--request-id",
            "req-effort-drift",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendBadEffort.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(sendBadEffort.stderr).data
            .code,
          "EFFORT_UNSUPPORTED",
        );
        assert.equal(existsSync(effortPrep), true);
        const statusEffortDrift = await runSourceCliCommand({
          args: ["status", effortSes.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusEffortDrift.exitCode, 0);
        const driftStatusData = parseJsonData<{
          readonly session: {
            readonly summaryStatus: string;
            readonly turnCount: number;
            readonly workspace: { readonly worktreeRetained: boolean };
          };
        }>(statusEffortDrift.stdout).data;
        assert.equal(driftStatusData.session.summaryStatus, "created");
        assert.equal(driftStatusData.session.turnCount, 0);
        assert.equal(driftStatusData.session.workspace.worktreeRetained, true);

        // Restore supportedEfforts -> same requestId now succeeds!
        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
          emitHistoryReplayOnResume: true,
          models: baseModels,
          turns: [
            { matchPromptIncludes: "effort-ok", resultText: "EFFORT_DONE" },
          ],
        });
        const sendEffortRecovered = await runSourceCliCommand({
          args: [
            "send",
            effortSes.sessionId,
            "-p",
            "effort-ok",
            "--request-id",
            "req-effort-drift",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(
          sendEffortRecovered.exitCode,
          0,
          sendEffortRecovered.stderr,
        );
        assert.equal(
          parseJsonData<{ readonly status: string }>(sendEffortRecovered.stdout)
            .data.status,
          "completed",
        );
        await runSourceCliCommand({
          args: ["close", effortSes.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
      });
    },
  );

  void it(
    "handles concurrent single-turn mutex, unrecoverable Turn 1 vs recoverable retry, interrupt races, disconnect/EPIPE non-cancel, wait pinning/any/unknown, and worktree GC",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const slowGate = path.join(ctx.rootDir, "slow-gate.txt");
        const otherGate2 = path.join(ctx.rootDir, "other-gate2.txt");
        const anyGate = path.join(ctx.rootDir, "any-gate.txt");
        const hangStartedFile = path.join(ctx.rootDir, "hang-started.txt");
        const stopStartedFile = path.join(ctx.rootDir, "stop-started.txt");
        const stopReleaseGate = path.join(ctx.rootDir, "stop-release-gate.txt");
        ctx.writeFakeConfig({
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
            {
              matchPrompt: "unrec-fail",
              failTurn: {
                rpcCode: -32002,
                message: "Fatal Turn 1 context failure",
                nativeContextRecoverable: false,
              },
            },
            {
              matchPrompt: "temp-fail",
              failTurn: {
                rpcCode: 429,
                message: "Transient 429",
                nativeContextRecoverable: true,
              },
            },
            {
              matchPrompt: "gated-slow",
              waitForFileBeforeTurnComplete: slowGate,
              turnStartedFile: hangStartedFile,
              resultText: "Slow gate released cleanly",
            },
            {
              matchPrompt: "gated-other2",
              waitForFileBeforeTurnComplete: otherGate2,
              resultText: "Other 2 gate released cleanly",
            },
            {
              matchPrompt: "gated-any",
              waitForFileBeforeTurnComplete: anyGate,
              resultText: "Any gate released cleanly",
            },
            {
              matchPrompt: "race-complete",
              hangUntilInterrupt: true,
              raceCompleteOnInterrupt: true,
              resultText: "Natural completion won interrupt race",
            },
            {
              matchPrompt: "stopping-delay",
              hangUntilInterrupt: true,
              turnStartedFile: stopStartedFile,
              waitForFileBeforeInterruptReply: stopReleaseGate,
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_partial_int",
                  content: { type: "text", text: "PARTIAL_BEFORE_INTERRUPT " },
                },
              ],
            },
          ],
        });

        // 1. Unrecoverable Turn 1 failure retains failed turn, session, and worktree, and refuses subsequent `send`.
        const cFail = await runSourceCliCommand({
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
        assert.equal(cFail.exitCode, 0);
        const sesFail = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cFail.stdout).data;

        const failT1 = await runSourceCliCommand({
          args: ["send", sesFail.sessionId, "-p", "unrec-fail"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(failT1.exitCode, 1);
        assert.equal(existsSync(sesFail.workspace.worktreePath), true);

        const secondSendOnUnrec = await runSourceCliCommand({
          args: ["send", sesFail.sessionId, "-p", "ok"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(secondSendOnUnrec.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(secondSendOnUnrec.stderr)
            .data.code,
          "CONTEXT_UNRECOVERABLE",
        );
        await runSourceCliCommand({
          args: ["close", sesFail.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // 2. Recoverable transient failure allows follow-up send on same session.
        const cRec = await runSourceCliCommand({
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
        const recSid = parseJsonData<{ readonly sessionId: string }>(
          cRec.stdout,
        ).data.sessionId;
        const tmpFail = await runSourceCliCommand({
          args: ["send", recSid, "-p", "temp-fail"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(tmpFail.exitCode, 1);
        const recOk = await runSourceCliCommand({
          args: ["send", recSid, "-p", "ok-after-temp-fail"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(recOk.exitCode, 0);
        // Late interrupt on already-completed turn returns `completed` cleanly without harming next turn.
        const lateInt = await runSourceCliCommand({
          args: ["interrupt", recSid],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(lateInt.exitCode, 0);
        assert.equal(
          parseJsonData<{ readonly status: string }>(lateInt.stdout).data
            .status,
          "completed",
        );
        await runSourceCliCommand({
          args: ["close", recSid],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // 3. Interrupt race (natural completion wins), stopping delay (tool exiting), partial transcript preservation, and follow-up turn.
        const cInt = await runSourceCliCommand({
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
        const intSid = parseJsonData<{ readonly sessionId: string }>(
          cInt.stdout,
        ).data.sessionId;
        const raceDetached = await runSourceCliCommand({
          args: ["send", intSid, "-p", "race-complete", "--detach"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const raceTurnId = parseJsonData<{ readonly turnId: string }>(
          raceDetached.stdout,
        ).data.turnId;
        await new Promise((r) => setTimeout(r, 120));
        const intRace = await runSourceCliCommand({
          args: ["interrupt", intSid, "--turn", raceTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(intRace.exitCode, 0);
        const waitRace = await runSourceCliCommand({
          args: ["wait", raceTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(waitRace.exitCode, 0);
        assert.equal(
          parseJsonData<{
            readonly turns: readonly { readonly status: string }[];
          }>(waitRace.stdout).data.turns[0]?.status,
          "completed",
        );

        // Stopping-delay turn preserves partial output & accepts next turn once settled.
        const stopDet = await runSourceCliCommand({
          args: ["send", intSid, "-p", "stopping-delay", "--detach"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const stopTurnId = parseJsonData<{ readonly turnId: string }>(
          stopDet.stdout,
        ).data.turnId;
        const client = await ctx.getDaemonClient();
        const deadlinePartial = Date.now() + 10_000;
        let hasPartialChunk = false;
        while (Date.now() < deadlinePartial) {
          if (existsSync(stopStartedFile)) {
            const partialPoll = await client.v1.sessions[
              ":sessionId"
            ].transcript.$get({
              param: { sessionId: intSid },
              query: { turnId: stopTurnId },
            });
            if (partialPoll.status === 200) {
              const items = (await partialPoll.json()).items;
              if (items.some((item) => item.kind === "assistant_message")) {
                hasPartialChunk = true;
                break;
              }
            }
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          hasPartialChunk,
          true,
          "Expected partial assistant_message to reach daemon before interrupt",
        );
        const reqStop = await runSourceCliCommand({
          args: ["interrupt", intSid],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(reqStop.exitCode, 0);
        // Concurrent send while still stopping/active must reject 409 (`ACTIVE_TURN_RUNNING`).
        const sendWhileStopping = await runSourceCliCommand({
          args: ["send", intSid, "-p", "too-soon"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendWhileStopping.exitCode, 1);

        writeFileSync(stopReleaseGate, "release\n", "utf8");
        const waitStop = await runSourceCliCommand({
          args: ["wait", stopTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(waitStop.exitCode, 0);
        assert.equal(
          parseJsonData<{
            readonly turns: readonly { readonly status: string }[];
          }>(waitStop.stdout).data.turns[0]?.status,
          "interrupted",
        );
        const partialRes = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: intSid },
          query: { turnId: stopTurnId },
        });
        assert.equal(partialRes.status, 200);
        if (partialRes.status !== 200) return;
        const partialEntries = (await partialRes.json()).items;
        assert.ok(
          partialEntries.some((item) => item.kind === "assistant_message"),
          "Partial output received before interrupt must stay inspectable",
        );
        const followUp = await runSourceCliCommand({
          args: ["send", intSid, "-p", "after-interrupt-ok"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(followUp.exitCode, 0);
        await runSourceCliCommand({
          args: ["close", intSid],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // 4. Foreground crash / disconnect + wait pinning (subsequent send does NOT hijack waited target).
        const cSlow = await runSourceCliCommand({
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
        const slowSid = parseJsonData<{ readonly sessionId: string }>(
          cSlow.stdout,
        ).data.sessionId;

        // Spawn a foreground CLI process executing `invoke` on a slow turn, then SIGKILL it mid-flight!
        const crashTurnReqId = "req-cli-sigkill-non-cancel";
        const childCli = spawn(
          process.execPath,
          [
            "--conditions=source",
            "--experimental-strip-types",
            path.join(packageRoot, "src", "cli.ts"),
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "gated-slow",
            "--request-id",
            crashTurnReqId,
          ],
          { cwd: ctx.repoDir, env: ctx.env, stdio: ["ignore", "pipe", "pipe"] },
        );
        await new Promise<void>((resolve) => {
          const deadline = Date.now() + 4000;
          const poll = () => {
            if (existsSync(hangStartedFile) || Date.now() >= deadline) {
              resolve();
              return;
            }
            setTimeout(poll, 25);
          };
          poll();
        });
        childCli.kill("SIGKILL");
        await new Promise((r) => childCli.once("close", r));
        // Replay via SAME requestId verifies the turn is STILL running (was NOT cancelled by foreground SIGKILL!).
        const replayCheck = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "gated-slow",
            "--request-id",
            crashTurnReqId,
            "--detach",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(replayCheck.exitCode, 0);
        const crashedInvokeData = parseJsonData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly idempotentReplay: boolean;
        }>(replayCheck.stdout).data;
        assert.equal(crashedInvokeData.idempotentReplay, true);
        assert.equal(crashedInvokeData.status, "running");

        const detSlow = await runSourceCliCommand({
          args: ["send", slowSid, "-p", "gated-slow", "--detach"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const slowTurn1 = parseJsonData<{ readonly turnId: string }>(
          detSlow.stdout,
        ).data.turnId;

        // Also create a second fast session so wait --any / wait --all pinning can be tested.
        const cOther = await runSourceCliCommand({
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
        const otherSid = parseJsonData<{ readonly sessionId: string }>(
          cOther.stdout,
        ).data.sessionId;
        const otherT1 = await runSourceCliCommand({
          args: ["send", otherSid, "-p", "fast-1"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(otherT1.exitCode, 0);

        // Start `star wait --all <slowSid> <otherSid>` concurrently; while it is waiting,
        // actually dispatch a NEW slow turn on `otherSid` (`otherTurn2`) blocked on `otherGate2`.
        // Releasing `slowGate` alone MUST settle `wait --all` for `(slowTurn1, otherT1)` without waiting for `otherTurn2`!
        const daemonClient = await ctx.getDaemonClient();
        const waitForWaiterRegistered = async (
          turnId: string,
        ): Promise<void> => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const res = await daemonClient.v1.turns.waiters.$get();
            if (res.status === 200) {
              const payload = await res.json();
              if (payload.turnIds.includes(turnId)) {
                return;
              }
            }
            await new Promise((r) => setTimeout(r, 15));
          }
          throw new Error(`Timed out waiting for waiter on ${turnId}`);
        };

        const waitAllPromise = runSourceCliCommand({
          args: ["wait", "--all", slowSid, otherSid],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        await waitForWaiterRegistered(slowTurn1);

        const otherT2 = await runSourceCliCommand({
          args: ["send", otherSid, "-p", "gated-other2", "--detach"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(otherT2.exitCode, 0, otherT2.stderr);
        const otherTurn2Id = parseJsonData<{ readonly turnId: string }>(
          otherT2.stdout,
        ).data.turnId;

        writeFileSync(slowGate, "go\n", "utf8");
        const waitAllRes = await waitAllPromise;
        assert.equal(waitAllRes.exitCode, 0, waitAllRes.stderr);
        const waitBody = parseJsonData<{
          readonly satisfied: boolean;
          readonly turns: readonly { readonly turnId: string }[];
        }>(waitAllRes.stdout).data;
        assert.equal(waitBody.satisfied, true);
        assert.equal(
          waitBody.turns.some((turn) => turn.turnId === slowTurn1),
          true,
        );
        assert.equal(
          waitBody.turns.some((turn) => turn.turnId === otherTurn2Id),
          false,
          "Follow-up send must NOT alter pinned targets of an active wait",
        );

        const otherT2StillRunning = await runSourceCliCommand({
          args: ["status", otherTurn2Id],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(otherT2StillRunning.exitCode, 0);
        assert.equal(
          parseJsonData<{ readonly turn: { readonly status: string } }>(
            otherT2StillRunning.stdout,
          ).data.turn.status,
          "running",
        );

        // `star wait --any <otherSid> <anySid>` returns immediately as soon as `anySid` completes while `otherTurn2` stays blocked!
        const invAny = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "gated-any",
            "--detach",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(invAny.exitCode, 0, invAny.stderr);
        const anyData = parseJsonData<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invAny.stdout).data;

        const waitAnyPromise = runSourceCliCommand({
          args: ["wait", "--any", otherSid, anyData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        await waitForWaiterRegistered(anyData.turnId);
        writeFileSync(anyGate, "go-any\n", "utf8");
        const waitAnyRes = await waitAnyPromise;
        assert.equal(waitAnyRes.exitCode, 0, waitAnyRes.stderr);
        const waitAnyBody = parseJsonData<{
          readonly satisfied: boolean;
          readonly mode: string;
          readonly pendingTurnIds: readonly string[];
          readonly turns: readonly {
            readonly turnId: string;
            readonly status: string;
          }[];
        }>(waitAnyRes.stdout).data;
        assert.equal(waitAnyBody.mode, "any");
        assert.equal(waitAnyBody.satisfied, true);
        assert.equal(waitAnyBody.pendingTurnIds.includes(otherTurn2Id), true);
        assert.equal(
          waitAnyBody.turns.some(
            (turnEntry) =>
              turnEntry.turnId === anyData.turnId &&
              turnEntry.status === "completed",
          ),
          true,
        );

        writeFileSync(otherGate2, "go-other2\n", "utf8");
        const waitOther2 = await runSourceCliCommand({
          args: ["wait", otherTurn2Id],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(waitOther2.exitCode, 0);
        await runSourceCliCommand({
          args: ["close", anyData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // 5. Worktree dirty protection variants + --keep-worktree + ignored-only cleanup + `gc`!
        const dirtyCases: {
          readonly name: string;
          readonly keepWorktree: boolean;
          readonly expectRetainedAfterClose: boolean;
          readonly setup: (wtPath: string) => void;
        }[] = [
          {
            name: "staged",
            keepWorktree: false,
            expectRetainedAfterClose: true,
            setup: (wt) => {
              writeFileSync(path.join(wt, "staged.txt"), "staged\n", "utf8");
              git(wt, "add", "staged.txt");
            },
          },
          {
            name: "unstaged",
            keepWorktree: false,
            expectRetainedAfterClose: true,
            setup: (wt) => {
              writeFileSync(path.join(wt, "README.md"), "modified\n", "utf8");
            },
          },
          {
            name: "unignored-untracked",
            keepWorktree: false,
            expectRetainedAfterClose: true,
            setup: (wt) => {
              writeFileSync(path.join(wt, "fresh.txt"), "untracked\n", "utf8");
            },
          },
          {
            name: "ignored-only",
            keepWorktree: false,
            expectRetainedAfterClose: false,
            setup: (wt) => {
              writeFileSync(path.join(wt, ".gitignore"), "*.ign\n", "utf8");
              git(wt, "add", ".gitignore");
              git(wt, "commit", "-q", "-m", "add gitignore");
              writeFileSync(path.join(wt, "cache.ign"), "trash\n", "utf8");
            },
          },
          {
            name: "explicit-keep",
            keepWorktree: true,
            expectRetainedAfterClose: true,
            setup: () => {},
          },
        ];

        const retainedPaths: string[] = [];
        for (const dc of dirtyCases) {
          const res = await runSourceCliCommand({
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
          assert.equal(res.exitCode, 0);
          const ses = parseJsonData<{
            readonly sessionId: string;
            readonly workspace: { readonly worktreePath: string };
          }>(res.stdout).data;
          dc.setup(ses.workspace.worktreePath);

          const closeArgs = ["close", ses.sessionId];
          if (dc.keepWorktree) {
            closeArgs.push("--keep-worktree");
          }
          const closeOut = await runSourceCliCommand({
            args: closeArgs,
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(closeOut.exitCode, 0, closeOut.stderr);
          const receipt = parseJsonData<{ readonly worktreeRetained: boolean }>(
            closeOut.stdout,
          ).data;
          assert.equal(
            receipt.worktreeRetained,
            dc.expectRetainedAfterClose,
            `Case ${dc.name} worktreeRetained mismatch`,
          );
          assert.equal(
            existsSync(ses.workspace.worktreePath),
            dc.expectRetainedAfterClose,
            `Case ${dc.name} filesystem existence mismatch`,
          );
          if (dc.expectRetainedAfterClose) {
            retainedPaths.push(ses.workspace.worktreePath);
            const statusTxt = await runSourceCliCommand({
              args: ["status", ses.sessionId, "--output", "text"],
              cwd: ctx.repoDir,
              env: ctx.env,
            });
            assert.equal(statusTxt.exitCode, 0);
            assert.ok(statusTxt.stdout.includes("WorktreePath:"));
            assert.ok(statusTxt.stdout.includes("BaseCommit:"));
            assert.equal(statusTxt.stdout.includes("Dirty:"), false);
            assert.equal(statusTxt.stdout.includes("headCommit="), false);
          }
        }

        // Close `inherit` sessions (wait for the SIGKILL'd foreground invoke turn after releasing slowGate too!)
        const waitCrashCliTurn = await runSourceCliCommand({
          args: ["wait", crashedInvokeData.turnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(waitCrashCliTurn.exitCode, 0);
        for (const sid of [slowSid, otherSid, crashedInvokeData.sessionId]) {
          await runSourceCliCommand({
            args: ["close", sid],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
        }
        assert.equal(existsSync(ctx.repoDir), true);

        // Keep one idle open session alive so an idle worker stays in pool for `gc --idle-ms 0`.
        const idleOpenRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "idle-open-gc",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(idleOpenRes.exitCode, 0, idleOpenRes.stderr);
        const idleOpenData = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(idleOpenRes.stdout).data;

        // Run `star gc --idle-ms 0` -> evicts idle worker, keeps open session worktree & dirty/keep-worktree trees!
        const gcRes = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcRes.exitCode, 0, gcRes.stderr);
        const gcData = parseJsonData<{
          readonly evictedWorkerCount: number;
          readonly retainedWorktreePaths: readonly string[];
        }>(gcRes.stdout).data;
        assert.ok(gcData.evictedWorkerCount >= 1);
        for (const rp of [
          ...retainedPaths,
          idleOpenData.workspace.worktreePath,
        ]) {
          assert.equal(existsSync(rp), true);
          assert.ok(gcData.retainedWorktreePaths.includes(rp));
        }
        await runSourceCliCommand({
          args: ["close", idleOpenData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(existsSync(ctx.repoDir), true);
      });
    },
  );

  void it(
    "stops unknown/stuck worker process groups via kill, keeps unknown waits non-blocking, settles lost waits, protects dirty worktrees on kill/close --force, and supports real stdout EPIPE non-cancel",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        ctx.writeFakeConfig({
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
            {
              matchPrompt: "ignore-int-forever",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
            {
              matchPrompt: "slow-pipe",
              delayMs: 350,
              resultText: "PIPE_OK",
            },
          ],
        });

        // 1. Unknown turn after daemon crash -> wait returns immediately (exitCode 1, satisfied: false),
        //    then `star kill` stops the surviving worker process group cleanly, marks `aborted`, removes clean worktree!
        const cUnk = await runSourceCliCommand({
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
        const unkSid = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath: string };
        }>(cUnk.stdout).data;

        const sUnk = await runSourceCliCommand({
          args: [
            "send",
            unkSid.sessionId,
            "-p",
            "ignore-int-forever",
            "--detach",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sUnk.exitCode, 0);
        const unkTurnId = parseJsonData<{ readonly turnId: string }>(
          sUnk.stdout,
        ).data.turnId;

        // Wait until worker is attached & alive.
        let diagBefore = await ctx.readDiagnostics();
        const workerDeadline = Date.now() + 10_000;
        while (
          (diagBefore?.workerPool.managedProcesses.length ?? 0) < 1 &&
          Date.now() < workerDeadline
        ) {
          await new Promise((r) => setTimeout(r, 50));
          diagBefore = await ctx.readDiagnostics();
        }
        assert.equal(diagBefore?.workerPool.managedProcesses.length, 1);

        await ctx.killDaemonForcefully();

        // Immediate non-blocking `star wait` on unknown turn!
        const tStart = Date.now();
        const waitUnk = await runSourceCliCommand({
          args: ["wait", unkTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 10_000,
        });
        assert.equal(waitUnk.exitCode, 1);
        assert.ok(
          Date.now() - tStart < 3000,
          "Wait on unknown must return immediately",
        );
        const unkBody = parseJsonFailure<{
          readonly satisfied: boolean;
          readonly unknownTurnIds: readonly string[];
        }>(waitUnk.stderr).data;
        assert.equal(unkBody.satisfied, false);
        assert.deepStrictEqual(unkBody.unknownTurnIds, [unkTurnId]);

        // `star kill` kills the surviving orphan process group and proves stop -> `aborted` + removes worktree!
        const killRes = await runSourceCliCommand({
          args: ["kill", unkSid.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(killRes.exitCode, 0, killRes.stderr);
        const killData = parseJsonData<{
          readonly worktreeRetained: boolean;
          readonly session: { readonly lifecycle: string };
        }>(killRes.stdout).data;
        assert.equal(killData.session.lifecycle, "aborted");
        assert.equal(killData.worktreeRetained, false);
        assert.equal(existsSync(unkSid.workspace.worktreePath), false);

        // Verify genuine `star` CLI stdout EPIPE does NOT cancel an active turn!
        const pipeChild = spawn(
          process.execPath,
          [
            "--conditions=source",
            "--experimental-strip-types",
            path.join(packageRoot, "src", "cli.ts"),
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "slow-pipe",
          ],
          {
            cwd: ctx.repoDir,
            env: ctx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        // Destroy stdout reader pipe once turn is running (or shortly after start), wait for child exit.
        await new Promise((r) => setTimeout(r, 120));
        pipeChild.stdout.destroy();
        await new Promise((r) => pipeChild.once("close", r));

        // Verify turn on daemon finished `"completed"` despite closed stdout pipe!
        await new Promise((r) => setTimeout(r, 500));
        const listRes = await runSourceCliCommand({
          args: ["list"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        const listItems = parseJsonData<{
          readonly items: readonly {
            readonly sessionId: string;
            readonly summaryStatus: string;
            readonly latestTurnStatus?: string;
          }[];
        }>(listRes.stdout).data.items;
        const pipeSession = listItems.find(
          (s) => s.latestTurnStatus !== undefined,
        );
        assert.ok(pipeSession !== undefined);
        assert.equal(pipeSession.latestTurnStatus, "completed");
        await runSourceCliCommand({
          args: ["close", pipeSession.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // `star wait` on a `lost` turn (worker exited before daemon restart) counts as terminal (`satisfied: true`, exitCode 0).
        const lostCreated = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "ignore-int-forever",
            "--detach",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(lostCreated.exitCode, 0);
        const lostData = parseJsonData<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(lostCreated.stdout).data;
        let lostWorkerPid: number | undefined;
        for (let i = 0; i < 40; i += 1) {
          const d = await ctx.readDiagnostics();
          const p = d?.workerPool.managedProcesses[0]?.pid;
          if (p !== undefined) {
            lostWorkerPid = p;
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(lostWorkerPid !== undefined);
        try {
          process.kill(-lostWorkerPid, "SIGKILL");
        } catch {
          process.kill(lostWorkerPid, "SIGKILL");
        }
        await ctx.killDaemonForcefully();

        const waitLost = await runSourceCliCommand({
          args: ["wait", lostData.turnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(waitLost.exitCode, 0, waitLost.stderr);
        const waitLostData = parseJsonData<{
          readonly satisfied: boolean;
          readonly unknownTurnIds: readonly string[];
          readonly pendingTurnIds: readonly string[];
          readonly turns: readonly { readonly status: string }[];
        }>(waitLost.stdout).data;
        assert.equal(waitLostData.satisfied, true);
        assert.deepStrictEqual(waitLostData.unknownTurnIds, []);
        assert.deepStrictEqual(waitLostData.pendingTurnIds, []);
        assert.equal(waitLostData.turns[0]?.status, "lost");
        await runSourceCliCommand({
          args: ["close", lostData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });

        // `kill` and `close --force` during an active turn on a worktree with protected dirty edits -> `aborted` + `worktreeRetained: true`.
        for (const forceMethod of ["kill", "close-force"] as const) {
          const dirtyActive = await runSourceCliCommand({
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
          assert.equal(dirtyActive.exitCode, 0);
          const daData = parseJsonData<{
            readonly sessionId: string;
            readonly workspace: { readonly worktreePath: string };
          }>(dirtyActive.stdout).data;
          const daSend = await runSourceCliCommand({
            args: [
              "send",
              daData.sessionId,
              "-p",
              "ignore-int-forever",
              "--detach",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(daSend.exitCode, 0);
          await new Promise((r) => setTimeout(r, 150));

          const dirtyFile = path.join(
            daData.workspace.worktreePath,
            `${forceMethod}-protected.txt`,
          );
          writeFileSync(dirtyFile, "protected-content\n", "utf8");
          if (forceMethod === "close-force") {
            git(
              daData.workspace.worktreePath,
              "add",
              `${forceMethod}-protected.txt`,
            );
          }

          const termRes = await runSourceCliCommand({
            args:
              forceMethod === "kill"
                ? ["kill", daData.sessionId]
                : ["close", daData.sessionId, "--force"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(termRes.exitCode, 0, termRes.stderr);
          const termData = parseJsonData<{
            readonly worktreeRetained: boolean;
            readonly session: { readonly lifecycle: string };
          }>(termRes.stdout).data;
          assert.equal(termData.session.lifecycle, "aborted");
          assert.equal(termData.worktreeRetained, true);
          assert.equal(existsSync(dirtyFile), true);

          const gcCheck = await runSourceCliCommand({
            args: ["gc", "--idle-ms", "0"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(gcCheck.exitCode, 0);
          assert.equal(
            parseJsonData<{
              readonly retainedWorktreePaths: readonly string[];
            }>(gcCheck.stdout).data.retainedWorktreePaths.includes(
              daData.workspace.worktreePath,
            ),
            true,
          );
        }
      });
    },
  );

  void it(
    "reclaims clean orphan worktrees via star gc, freezes STAR_HUB_INGEST_URL archiveMode on create/invoke across restarts, and keeps inherit baseCommit fixed without routine Git polling",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        // Claim ownership of this node's worktrees root first (as any node does on first worktree/gc use),
        // then simulate orphan worktrees left behind by an interrupted creation in that owned root.
        const initGc = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(initGc.exitCode, 0, initGc.stderr);

        // 1. Orphan worktrees (not recorded in SQLite) -> clean orphan removed + ref preserved; dirty orphan retained.
        const orphanGroupDir = path.join(
          ctx.stateDir,
          "worktrees",
          "orphan-group",
        );
        mkdirSync(orphanGroupDir, { recursive: true });
        const orphanCleanPath = path.join(orphanGroupDir, "ses_orphan_clean");
        const orphanDirtyPath = path.join(orphanGroupDir, "ses_orphan_dirty");

        git(
          ctx.repoDir,
          "worktree",
          "add",
          "--detach",
          "--quiet",
          orphanCleanPath,
          "HEAD",
        );
        writeFileSync(
          path.join(orphanCleanPath, "orphan-artifact.txt"),
          "orphan-committed\n",
          "utf8",
        );
        git(orphanCleanPath, "add", "orphan-artifact.txt");
        git(orphanCleanPath, "commit", "-q", "-m", "orphan commit");

        git(
          ctx.repoDir,
          "worktree",
          "add",
          "--detach",
          "--quiet",
          orphanDirtyPath,
          "HEAD",
        );
        writeFileSync(
          path.join(orphanDirtyPath, "orphan-dirty.txt"),
          "keep-orphan\n",
          "utf8",
        );

        const gcOrphanRes = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcOrphanRes.exitCode, 0, gcOrphanRes.stderr);
        const gcOrphanData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly retainedWorktreePaths: readonly string[];
          readonly preservedGitRefs: readonly string[];
        }>(gcOrphanRes.stdout).data;
        assert.equal(
          gcOrphanData.removedWorktreePaths.includes(orphanCleanPath),
          true,
        );
        assert.equal(existsSync(orphanCleanPath), false);
        assert.equal(
          gcOrphanData.preservedGitRefs.includes(
            "refs/star/sessions/ses_orphan_clean",
          ),
          true,
        );
        assert.equal(
          git(
            ctx.repoDir,
            "show",
            "refs/star/sessions/ses_orphan_clean:orphan-artifact.txt",
          ),
          "orphan-committed",
        );
        assert.equal(
          gcOrphanData.retainedWorktreePaths.includes(orphanDirtyPath),
          true,
        );
        assert.equal(existsSync(orphanDirtyPath), true);
        git(ctx.repoDir, "worktree", "remove", "--force", orphanDirtyPath);

        // 2. Open `inherit` session keeps creation `baseCommit` without refreshing live `headCommit` or `dirty`; caller checks native Git directly.
        const cInherit = await runSourceCliCommand({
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
        assert.equal(cInherit.exitCode, 0);
        const inheritData = parseJsonData<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
          readonly workspace: {
            readonly effectiveCwd: string;
            readonly baseCommit: string;
          };
        }>(cInherit.stdout).data;
        assert.equal(inheritData.archiveMode, "local_only");
        assert.equal(inheritData.archiveHubUrl, undefined);
        assert.equal("headCommit" in inheritData.workspace, false);
        assert.equal("dirty" in inheritData.workspace, false);

        writeFileSync(
          path.join(ctx.repoDir, "inherit-live.txt"),
          "live-change\n",
          "utf8",
        );
        git(ctx.repoDir, "add", "inherit-live.txt");
        git(ctx.repoDir, "commit", "-q", "-m", "inherit advance HEAD");
        const newMainHead = git(ctx.repoDir, "rev-parse", "HEAD");
        assert.notEqual(newMainHead, inheritData.workspace.baseCommit);
        writeFileSync(
          path.join(ctx.repoDir, "inherit-dirty.txt"),
          "dirty-now\n",
          "utf8",
        );

        const inheritStatusRes = await runSourceCliCommand({
          args: ["status", inheritData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(inheritStatusRes.exitCode, 0);
        const inheritLive = parseJsonData<{
          readonly session: {
            readonly workspace: {
              readonly effectiveCwd: string;
              readonly baseCommit?: string;
            };
          };
        }>(inheritStatusRes.stdout).data.session;
        assert.equal(
          inheritLive.workspace.baseCommit,
          inheritData.workspace.baseCommit,
        );
        assert.equal("headCommit" in inheritLive.workspace, false);
        assert.equal("dirty" in inheritLive.workspace, false);
        assert.equal(
          git(inheritLive.workspace.effectiveCwd, "rev-parse", "HEAD"),
          newMainHead,
        );
        assert.equal(
          git(
            inheritLive.workspace.effectiveCwd,
            "status",
            "--porcelain",
          ).includes("inherit-dirty.txt"),
          true,
        );

        // 3. `STAR_HUB_INGEST_URL` validation and creation-time archive destination fixation across daemon restarts.
        const invLocal = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "local-inv",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(invLocal.exitCode, 0);
        const invLocalData = parseJsonData<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(invLocal.stdout).data;
        assert.equal(invLocalData.archiveMode, "local_only");
        assert.equal(invLocalData.archiveHubUrl, undefined);

        // Restart daemon with invalid STAR_HUB_INGEST_URL -> create & invoke MUST reject clearly!
        await ctx.stopDaemonGracefully();
        const invalidHubEnv = {
          ...ctx.env,
          STAR_HUB_INGEST_URL: "ftp://bad-hub:4100",
        };
        const badCreate = await runSourceCliCommand({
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
          env: invalidHubEnv,
        });
        assert.equal(badCreate.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(badCreate.stderr).data
            .code,
          "INVALID_HUB_URL",
        );
        const badInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "should-reject",
          ],
          cwd: ctx.repoDir,
          env: invalidHubEnv,
        });
        assert.equal(badInvoke.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(badInvoke.stderr).data
            .code,
          "INVALID_HUB_URL",
        );

        // Restart daemon with valid STAR_HUB_INGEST_URL -> models shows hub; old local_only session & follow-up send stay local_only; new create & invoke fix hub + archiveHubUrl!
        await ctx.stopDaemonGracefully();
        const hubOneUrl = "http://127.0.0.1:4100";
        const hubOneEnv = {
          ...ctx.env,
          STAR_HUB_INGEST_URL: `${hubOneUrl}/`,
          STAR_HUB_INGEST_TOKEN: "tok-hub-one",
        };

        const modelsHubJson = await runSourceCliCommand({
          args: ["models"],
          cwd: ctx.repoDir,
          env: hubOneEnv,
        });
        assert.equal(modelsHubJson.exitCode, 0);
        const modelsHubData = parseJsonData<{
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(modelsHubJson.stdout).data;
        assert.equal(modelsHubData.archiveMode, "hub");
        assert.equal(modelsHubData.archiveHubUrl, hubOneUrl);

        const modelsHubText = await runSourceCliCommand({
          args: ["models", "--output", "text"],
          cwd: ctx.repoDir,
          env: hubOneEnv,
        });
        assert.equal(modelsHubText.exitCode, 0);
        assert.ok(
          modelsHubText.stdout.includes(`Archive: hub (${hubOneUrl})`),
          `Unexpected models text: ${modelsHubText.stdout}`,
        );

        const sendOldLocal = await runSourceCliCommand({
          args: ["send", inheritData.sessionId, "-p", "after-hub-configured"],
          cwd: ctx.repoDir,
          env: hubOneEnv,
        });
        assert.equal(sendOldLocal.exitCode, 0, sendOldLocal.stderr);
        const sendOldLocalData = parseJsonData<{
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(sendOldLocal.stdout).data;
        assert.equal(sendOldLocalData.archiveMode, "local_only");
        assert.equal(sendOldLocalData.archiveHubUrl, undefined);

        const createHub = await runSourceCliCommand({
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
          env: hubOneEnv,
        });
        assert.equal(createHub.exitCode, 0);
        const createHubData = parseJsonData<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(createHub.stdout).data;
        assert.equal(createHubData.archiveMode, "hub");
        assert.equal(createHubData.archiveHubUrl, hubOneUrl);

        const invokeHub = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "hub-inv",
          ],
          cwd: ctx.repoDir,
          env: hubOneEnv,
        });
        assert.equal(invokeHub.exitCode, 0);
        const invokeHubData = parseJsonData<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(invokeHub.stdout).data;
        assert.equal(invokeHubData.archiveMode, "hub");
        assert.equal(invokeHubData.archiveHubUrl, hubOneUrl);

        // Restart daemon with a different STAR_HUB_INGEST_URL, then with cleared STAR_HUB_INGEST_URL -> existing sessions NEVER change archive destinations!
        await ctx.stopDaemonGracefully();
        const hubTwoEnv = {
          ...ctx.env,
          STAR_HUB_INGEST_URL: "https://hub-two.example.com:8443/api",
        };
        const sendHubAfterChange = await runSourceCliCommand({
          args: ["send", createHubData.sessionId, "-p", "after-hub-changed"],
          cwd: ctx.repoDir,
          env: hubTwoEnv,
        });
        assert.equal(sendHubAfterChange.exitCode, 0);
        const sendHubChangedData = parseJsonData<{
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        }>(sendHubAfterChange.stdout).data;
        assert.equal(sendHubChangedData.archiveMode, "hub");
        assert.equal(sendHubChangedData.archiveHubUrl, hubOneUrl);

        await ctx.stopDaemonGracefully();
        const clearedEnv = { ...ctx.env, STAR_HUB_INGEST_URL: "" };
        for (const sid of [createHubData.sessionId, invokeHubData.sessionId]) {
          const st = await runSourceCliCommand({
            args: ["status", sid],
            cwd: ctx.repoDir,
            env: clearedEnv,
          });
          assert.equal(st.exitCode, 0);
          const stSes = parseJsonData<{
            readonly session: {
              readonly archiveMode: string;
              readonly archiveHubUrl?: string;
            };
          }>(st.stdout).data.session;
          assert.equal(stSes.archiveMode, "hub");
          assert.equal(stSes.archiveHubUrl, hubOneUrl);
        }
        const stLocal = await runSourceCliCommand({
          args: ["status", invLocalData.sessionId],
          cwd: ctx.repoDir,
          env: clearedEnv,
        });
        assert.equal(stLocal.exitCode, 0);
        assert.equal(
          parseJsonData<{
            readonly session: { readonly archiveMode: string };
          }>(stLocal.stdout).data.session.archiveMode,
          "local_only",
        );

        for (const sid of [
          inheritData.sessionId,
          invLocalData.sessionId,
          createHubData.sessionId,
          invokeHubData.sessionId,
        ]) {
          await runSourceCliCommand({
            args: ["close", sid],
            cwd: ctx.repoDir,
            env: clearedEnv,
          });
        }
      });
    },
  );

  void it(
    "auto-reverifies surviving workers through CLI queries/rejections and protects missing-PID unknown turns & worktrees",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const orphanStartedFile = path.join(ctx.rootDir, "cli-orphan.started");
        const orphanGateFile = path.join(ctx.rootDir, "cli-orphan.gate");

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
              matchPrompt: "cli-survive-then-exit",
              turnStartedFile: orphanStartedFile,
              waitForFileBeforeTurnComplete: orphanGateFile,
              keepAliveOnStdinEof: true,
              exitOnTurnFinishWhenStdinClosed: true,
              resultText: "SURVIVOR_FINISHED",
            },
            {
              matchPrompt: "cli-fast-complete",
              resultText: "FAST_OK",
            },
          ],
        });

        const completedInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "cli-fast-complete",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(completedInv.exitCode, 0, completedInv.stderr);
        const completedTurnId = parseJsonData<{ readonly turnId: string }>(
          completedInv.stdout,
        ).data.turnId;

        const createRes = await runSourceCliCommand({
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
        assert.equal(createRes.exitCode, 0, createRes.stderr);
        const session1 = parseJsonData<{
          readonly sessionId: string;
          readonly workspace: { readonly worktreePath?: string };
        }>(createRes.stdout).data;
        const wt1 = session1.workspace.worktreePath!;
        assert.equal(existsSync(wt1), true);

        const detachRes = await runSourceCliCommand({
          args: [
            "send",
            session1.sessionId,
            "--detach",
            "-p",
            "cli-survive-then-exit",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(detachRes.exitCode, 0, detachRes.stderr);
        const unknownTurnId = parseJsonData<{ readonly turnId: string }>(
          detachRes.stdout,
        ).data.turnId;

        while (!existsSync(orphanStartedFile)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        let orphanPid: number | undefined;
        const workerDeadline = Date.now() + 4000;
        while (Date.now() < workerDeadline) {
          const diag1 = await ctx.readDiagnostics();
          orphanPid = diag1?.workerPool.managedProcesses.find(
            (w) => w.activeSessions > 0 && w.idleSince === undefined,
          )?.pid;
          if (orphanPid !== undefined) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(typeof orphanPid, "number");

        await ctx.killDaemonForcefully();
        assert.equal(isPidAlive(orphanPid!), true);

        // Phase 1: survivor still alive -> CLI surfaces `unknown` + readable reason and blocks mutations & GC.
        const stUnknownText = await runSourceCliCommand({
          args: ["status", session1.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(stUnknownText.exitCode, 0, stUnknownText.stderr);
        assert.match(stUnknownText.stdout, /status|unknown/);
        assert.match(stUnknownText.stdout, /Unknown Reason:/);

        const stUnknownJson = await runSourceCliCommand({
          args: ["status", session1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(stUnknownJson.exitCode, 0, stUnknownJson.stderr);
        const stData = parseJsonData<{
          readonly latestTurn?: { readonly status: string };
          readonly unknownReason?: string;
          readonly unknownDetail?: string;
        }>(stUnknownJson.stdout).data;
        assert.equal(stData.latestTurn?.status, "unknown");
        assert.equal(stData.unknownReason, "daemon_restarted");
        assert.equal((stData.unknownDetail ?? "").length > 0, true);

        const listUnknown = await runSourceCliCommand({
          args: ["list"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(listUnknown.exitCode, 0, listUnknown.stderr);
        const listed1 = parseJsonData<{
          readonly items: readonly {
            readonly sessionId: string;
            readonly summaryStatus: string;
            readonly latestTurnStatus?: string;
          }[];
        }>(listUnknown.stdout).data.items.find(
          (item) => item.sessionId === session1.sessionId,
        );
        assert.equal(listed1?.summaryStatus, "unknown");
        assert.equal(listed1?.latestTurnStatus, "unknown");

        const waitUnknown = await runSourceCliCommand({
          args: ["wait", session1.sessionId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(waitUnknown.exitCode, 1);
        assert.match(waitUnknown.stderr, /UnverifiedTargets:/);
        assert.match(waitUnknown.stderr, new RegExp(unknownTurnId));

        const waitAny = await runSourceCliCommand({
          args: ["wait", "--any", completedTurnId, unknownTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(waitAny.exitCode, 0, waitAny.stderr);
        assert.equal(
          parseJsonData<{ readonly satisfied: boolean }>(waitAny.stdout).data
            .satisfied,
          true,
        );

        const waitAll = await runSourceCliCommand({
          args: ["wait", "--all", completedTurnId, unknownTurnId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(waitAll.exitCode, 1);
        const waitAllData = parseJsonFailure<{
          readonly satisfied: boolean;
          readonly unknownTurnIds: readonly string[];
          readonly unknownReasons?: Readonly<Record<string, string>>;
        }>(waitAll.stderr).data;
        assert.equal(waitAllData.satisfied, false);
        assert.deepEqual(waitAllData.unknownTurnIds, [unknownTurnId]);
        assert.equal(
          (waitAllData.unknownReasons?.[unknownTurnId] ?? "").length > 0,
          true,
        );

        const sendBlocked = await runSourceCliCommand({
          args: ["send", session1.sessionId, "-p", "cli-fast-complete"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendBlocked.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(sendBlocked.stderr).data
            .code,
          "ACTIVE_TURN_RUNNING",
        );

        const closeBlocked = await runSourceCliCommand({
          args: ["close", session1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeBlocked.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(closeBlocked.stderr).data
            .code,
          "ACTIVE_TURN_RUNNING",
        );
        assert.equal(existsSync(wt1), true);

        const gcBlocked = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcBlocked.exitCode, 0, gcBlocked.stderr);
        const gcBlockedData = parseJsonData<{
          readonly removedWorktreePaths: readonly string[];
          readonly retainedWorktreePaths: readonly string[];
        }>(gcBlocked.stdout).data;
        assert.equal(gcBlockedData.removedWorktreePaths.includes(wt1), false);
        assert.equal(existsSync(wt1), true);

        // Phase 2: survivor exits later -> next CLI calls converge unknown -> lost WITHOUT daemon restart.
        writeFileSync(orphanGateFile, "release\n", "utf8");
        const exitDeadline = Date.now() + 5000;
        while (Date.now() < exitDeadline && isPidAlive(orphanPid!)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(isPidAlive(orphanPid!), false);

        const stLost = await runSourceCliCommand({
          args: ["status", session1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(stLost.exitCode, 0, stLost.stderr);
        const stLostData = parseJsonData<{
          readonly session: { readonly summaryStatus: string };
          readonly latestTurn?: { readonly status: string };
          readonly unknownReason?: string;
        }>(stLost.stdout).data;
        assert.equal(stLostData.latestTurn?.status, "lost");
        assert.equal(stLostData.session.summaryStatus, "lost");
        assert.equal(stLostData.unknownReason, undefined);

        const listLost = await runSourceCliCommand({
          args: ["list"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(listLost.exitCode, 0, listLost.stderr);
        const listedLost = parseJsonData<{
          readonly items: readonly {
            readonly sessionId: string;
            readonly summaryStatus: string;
            readonly latestTurnStatus?: string;
          }[];
        }>(listLost.stdout).data.items.find(
          (item) => item.sessionId === session1.sessionId,
        );
        assert.equal(listedLost?.summaryStatus, "lost");
        assert.equal(listedLost?.latestTurnStatus, "lost");

        const waitLost = await runSourceCliCommand({
          args: ["wait", session1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(waitLost.exitCode, 0, waitLost.stderr);
        const waitLostData = parseJsonData<{
          readonly satisfied: boolean;
          readonly unknownTurnIds: readonly string[];
          readonly turns: readonly { readonly status: string }[];
        }>(waitLost.stdout).data;
        assert.equal(waitLostData.satisfied, true);
        assert.deepEqual(waitLostData.unknownTurnIds, []);
        assert.equal(waitLostData.turns[0]?.status, "lost");

        const closeAfterLost = await runSourceCliCommand({
          args: ["close", session1.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeAfterLost.exitCode, 0, closeAfterLost.stderr);
        assert.equal(existsSync(wt1), false);

        // Phase 3: missing worker_pid preserves `unknown`, retains worktree across `close --force` and `gc`,
        // and never duplicates gaps/milestones across repeated re-verifications.
        const invMissing = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "cli-fast-complete",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(invMissing.exitCode, 0, invMissing.stderr);
        const invMissingData = parseJsonData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly workspace: { readonly worktreePath?: string };
        }>(invMissing.stdout).data;
        const wt2 = invMissingData.workspace.worktreePath!;
        assert.equal(existsSync(wt2), true);

        await ctx.stopDaemonGracefully();

        const paths = resolveStarPaths(ctx.env, ctx.rootDir);
        const rawDb = new DatabaseSync(paths.dbPath);
        rawDb
          .prepare(
            `UPDATE turns SET
              status = 'running',
              ended_at = NULL,
              result_blob_hash = NULL,
              error_json = NULL,
              worker_pid = NULL,
              worker_pgid = NULL,
              worker_start_ticks = NULL,
              dispatch_state = 'uncertain',
              unknown_reason = 'dispatch_ack_timeout'
             WHERE turn_id = ?`,
          )
          .run(invMissingData.turnId);
        rawDb.close();

        const stMissingTurn = await runSourceCliCommand({
          args: ["status", invMissingData.turnId, "--output", "text"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(stMissingTurn.exitCode, 0, stMissingTurn.stderr);
        assert.match(stMissingTurn.stdout, /status=unknown/);
        assert.match(stMissingTurn.stdout, /Unknown Reason:/);

        const stMissingJson = await runSourceCliCommand({
          args: ["status", invMissingData.turnId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(stMissingJson.exitCode, 0, stMissingJson.stderr);
        const stMissingData = parseJsonData<{
          readonly turn: { readonly status: string };
          readonly unknownReason?: string;
          readonly unknownDetail?: string;
        }>(stMissingJson.stdout).data;
        assert.equal(stMissingData.turn.status, "unknown");
        assert.equal(stMissingData.unknownReason, "dispatch_ack_timeout");
        assert.match(stMissingData.unknownDetail ?? "", /worker process ID/i);

        const waitMissing = await runSourceCliCommand({
          args: ["wait", invMissingData.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(waitMissing.exitCode, 1);

        const sendMissing = await runSourceCliCommand({
          args: ["send", invMissingData.sessionId, "-p", "cli-fast-complete"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(sendMissing.exitCode, 1);

        const forceCloseMissing = await runSourceCliCommand({
          args: ["close", invMissingData.sessionId, "--force"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(forceCloseMissing.exitCode, 1);
        assert.equal(
          parseJsonFailure<{ readonly code: string }>(forceCloseMissing.stderr)
            .data.code,
          "ACTIVE_TURN_UNCONFIRMED",
        );
        assert.equal(existsSync(wt2), true);

        const gcMissing = await runSourceCliCommand({
          args: ["gc", "--idle-ms", "0"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcMissing.exitCode, 0, gcMissing.stderr);
        assert.equal(existsSync(wt2), true);

        await ctx.stopDaemonGracefully();

        const verifyStorage = new StarStorage({
          dbPath: paths.dbPath,
          stateDir: paths.stateDir,
          nodeId: "verify-node",
          minFreeDiskBytes: 0,
        });
        try {
          const ownership = verifyStorage.getTurnOwnership(
            invMissingData.turnId,
          );
          assert.equal(ownership?.dispatchState, "uncertain");
          assert.equal(ownership?.unknownReason, "dispatch_ack_timeout");
          assert.equal(
            (ownership?.ownerDaemonInstanceId ?? "").startsWith("dmn_"),
            true,
          );

          const completedOwnership =
            verifyStorage.getTurnOwnership(completedTurnId);
          assert.equal(completedOwnership?.dispatchState, "confirmed");
          assert.equal(
            (completedOwnership?.ownerDaemonInstanceId ?? "").startsWith(
              "dmn_",
            ),
            true,
          );

          const repeated = verifyStorage.reverifyTurn(invMissingData.turnId);
          assert.equal(repeated?.changed, false);
          assert.equal(repeated?.turn.status, "unknown");

          const missingTx = verifyStorage.listTranscriptPage({
            scope: "session",
            sessionId: invMissingData.sessionId,
            limit: 1000,
          });
          assert.equal(missingTx.ok, true);
          const gapCount = missingTx.ok
            ? missingTx.page.items.filter((e) => e.kind === "gap").length
            : 0;
          assert.equal(gapCount, 1);

          const lostTx = verifyStorage.listTranscriptPage({
            scope: "session",
            sessionId: session1.sessionId,
            limit: 1000,
          });
          assert.equal(lostTx.ok, true);
          const lostGapCount = lostTx.ok
            ? lostTx.page.items.filter((e) => e.kind === "gap").length
            : 0;
          assert.equal(lostGapCount, 1);
        } finally {
          verifyStorage.close();
        }
      });
    },
  );

  void it(
    "omits routine Git status on create/send/retry/list/status/export, verifies copied files via native Git, and preserves branch-protected & unbranched reclamation evidence through Hub and export",
    { timeout: 90_000 },
    async (t) => {
      const hubDir = mkdtempSync(path.join(tmpdir(), "star-wt-evidence-hub-"));
      const ingestToken = "wt-evidence-ingest-token";
      const readToken = "wt-evidence-read-token";
      const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const hubProc = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", hubEntry],
        {
          env: {
            ...process.env,
            PORT: "0",
            HOST: "127.0.0.1",
            STAR_HUB_DB_PATH: path.join(hubDir, "hub.sqlite"),
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_READ_TOKEN: readToken,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      t.after(async () => {
        if (hubProc.exitCode === null) {
          hubProc.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              hubProc.kill("SIGKILL");
              resolve();
            }, 5000);
            hubProc.once("close", () => {
              clearTimeout(timer);
              resolve();
            });
          });
        }
        rmSync(hubDir, { recursive: true, force: true });
      });

      let hubStderr = "";
      hubProc.stderr.on("data", (chunk: Buffer) => {
        hubStderr += chunk.toString("utf8");
      });
      const hubUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(
              new Error(`Temp Hub did not start in time. stderr=${hubStderr}`),
            ),
          15_000,
        );
        const rl = createInterface({ input: hubProc.stdout });
        rl.on("line", (line) => {
          const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
          if (match?.[1] !== undefined) {
            clearTimeout(timer);
            rl.close();
            resolve(match[1]);
          }
        });
        hubProc.once("close", (code) => {
          clearTimeout(timer);
          rl.close();
          reject(
            new Error(
              `Temp Hub exited early (${String(code)}). stderr=${hubStderr}`,
            ),
          );
        });
      });

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: hubUrl,
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_SYNC_INTERVAL_MS: "50",
          },
        },
        async (ctx) => {
          const realGit = execFileSync("which", ["git"], {
            encoding: "utf8",
          }).trim();
          const gitLogPath = path.join(ctx.rootDir, "git-audit.log");
          const wrappedGit = path.join(ctx.binDir, "git");
          writeFileSync(
            wrappedGit,
            `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(gitLogPath)}, JSON.stringify(args) + "\\n");
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
            "utf8",
          );
          chmodSync(wrappedGit, 0o755);

          const subDir = path.join(ctx.repoDir, "packages", "app");
          mkdirSync(subDir, { recursive: true });
          writeFileSync(
            path.join(subDir, "index.ts"),
            "export const ok = true;\n",
            "utf8",
          );
          git(ctx.repoDir, "add", ".");
          git(ctx.repoDir, "commit", "-q", "-m", "add monorepo package");
          const repoHead = git(ctx.repoDir, "rev-parse", "HEAD");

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
                matchPrompt: "worktree-prep-turn",
                delayMs: 50,
                resultText: "PREP_TURN_DONE",
              },
              {
                matchPrompt: "branch-protected-turn",
                resultText: "BRANCH_PROTECTED_DONE",
              },
              {
                matchPrompt: "unbranched-gc-turn",
                resultText: "UNBRANCHED_GC_DONE",
              },
            ],
          });

          const sdk = createStarClient({ env: ctx.env, cwd: ctx.repoDir });

          // 1. Acceptance 1 & 3: create in monorepo subdir -> copy file -> native git verifies -> send --detach + retry without snapshot promise.
          const createRes = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
              "--cwd",
              subDir,
              "--request-id",
              "req-wt-create-1",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(createRes.exitCode, 0, createRes.stderr);
          const created = parseJsonData<{
            readonly sessionId: string;
            readonly workspace: {
              readonly effectiveCwd: string;
              readonly worktreePath: string;
              readonly baseCommit: string;
              readonly worktreeRetained: boolean;
            };
          }>(createRes.stdout).data;
          assert.equal(
            created.workspace.effectiveCwd,
            path.join(created.workspace.worktreePath, "packages", "app"),
          );
          assert.equal(created.workspace.baseCommit, repoHead);
          assert.equal(created.workspace.worktreeRetained, true);
          assert.equal("dirty" in created.workspace, false);
          assert.equal("headCommit" in created.workspace, false);

          const createReplayText = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
              "--cwd",
              subDir,
              "--request-id",
              "req-wt-create-1",
              "--output",
              "text",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(createReplayText.exitCode, 0, createReplayText.stderr);
          assert.ok(
            createReplayText.stdout.includes(
              `WorktreePath: ${created.workspace.worktreePath}`,
            ),
          );
          assert.ok(
            createReplayText.stdout.includes(`BaseCommit: ${repoHead}`),
          );
          assert.equal(createReplayText.stdout.includes("Dirty:"), false);
          assert.equal(createReplayText.stdout.includes("headCommit="), false);

          // Copy untracked file between create and send; native git shows it.
          const copiedBetweenPath = path.join(
            created.workspace.effectiveCwd,
            "copied-between.txt",
          );
          writeFileSync(copiedBetweenPath, "copied-before-send\n", "utf8");
          assert.equal(
            execFileSync("git", ["status", "--porcelain"], {
              cwd: created.workspace.worktreePath,
              encoding: "utf8",
            }).includes("copied-between.txt"),
            true,
          );

          // Reset Git audit log right before send/retry/status/list; none of them may run Git.
          writeFileSync(gitLogPath, "", "utf8");

          const sendDetachRes = await runSourceCliCommand({
            args: [
              "send",
              created.sessionId,
              "-p",
              "worktree-prep-turn",
              "--detach",
              "--request-id",
              "req-wt-send-1",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(sendDetachRes.exitCode, 0, sendDetachRes.stderr);
          const sent1 = parseJsonData<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly reused: boolean;
            readonly workspace: {
              readonly effectiveCwd: string;
              readonly worktreePath: string;
              readonly baseCommit: string;
              readonly worktreeRetained: boolean;
            };
          }>(sendDetachRes.stdout).data;
          assert.equal(sent1.reused, false);
          assert.equal(sent1.workspace.baseCommit, repoHead);
          assert.equal(sent1.workspace.worktreeRetained, true);
          assert.equal("dirty" in sent1.workspace, false);
          assert.equal("headCommit" in sent1.workspace, false);

          // Modify disk after initial send; retry recovers exact same sessionId & turnId without rolling back or promising snapshot.
          const postDispatchFile = path.join(
            created.workspace.worktreePath,
            "post-dispatch.txt",
          );
          writeFileSync(postDispatchFile, "keep-latest-on-disk\n", "utf8");

          const wait1 = await sdk.waitForTurns({
            ids: [sent1.turnId],
            mode: "all",
          });
          assert.equal(wait1.satisfied, true);

          const sendRetryRes = await runSourceCliCommand({
            args: [
              "send",
              created.sessionId,
              "-p",
              "worktree-prep-turn",
              "--detach",
              "--request-id",
              "req-wt-send-1",
              "--output",
              "text",
            ],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(sendRetryRes.exitCode, 0, sendRetryRes.stderr);
          assert.ok(sendRetryRes.stdout.includes(sent1.sessionId));
          assert.ok(sendRetryRes.stdout.includes(sent1.turnId));
          assert.ok(
            sendRetryRes.stdout.includes(
              `WorktreePath: ${created.workspace.worktreePath}`,
            ),
          );
          assert.ok(sendRetryRes.stdout.includes(`BaseCommit: ${repoHead}`));
          assert.equal(sendRetryRes.stdout.includes("Dirty:"), false);
          assert.equal(sendRetryRes.stdout.includes("headCommit="), false);

          const sendRetryJson = await sdk.sendTurn({
            sessionId: created.sessionId,
            prompt: "worktree-prep-turn",
            requestId: "req-wt-send-1",
          });
          assert.equal(sendRetryJson.reused, true);
          assert.equal(sendRetryJson.session.sessionId, created.sessionId);
          assert.equal(sendRetryJson.turn.turnId, sent1.turnId);
          assert.equal("dirty" in sendRetryJson.session.workspace, false);
          assert.equal("headCommit" in sendRetryJson.session.workspace, false);
          assert.equal(
            readFileSync(postDispatchFile, "utf8"),
            "keep-latest-on-disk\n",
          );

          // Routine status (by sessionId and turnId) and list (allRepos + text) trigger zero Git calls.
          const stByTurn = await runSourceCliCommand({
            args: ["status", sent1.turnId, "--output", "text"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(stByTurn.exitCode, 0, stByTurn.stderr);
          assert.ok(stByTurn.stdout.includes(`BaseCommit: ${repoHead}`));
          assert.equal(stByTurn.stdout.includes("Dirty:"), false);
          assert.equal(stByTurn.stdout.includes("headCommit="), false);

          const listAllText = await runSourceCliCommand({
            args: ["list", "--all", "--output", "text"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(listAllText.exitCode, 0, listAllText.stderr);
          assert.ok(listAllText.stdout.includes(`summary=idle`));
          assert.ok(listAllText.stdout.includes(`latestTurn=completed`));
          assert.ok(listAllText.stdout.includes(`baseCommit=${repoHead}`));
          assert.ok(
            listAllText.stdout.includes(
              `worktreePath=${created.workspace.worktreePath}`,
            ),
          );
          assert.equal(listAllText.stdout.includes("headCommit="), false);
          assert.equal(listAllText.stdout.includes("Dirty:"), false);

          assert.equal(
            readFileSync(gitLogPath, "utf8").trim(),
            "",
            "send, retry, wait, status, and list --all must not invoke Git",
          );

          // Close dirty worktree -> protects copied files.
          const dirtyClose = await sdk.closeSession({
            sessionId: created.sessionId,
          });
          assert.equal(dirtyClose.worktreeRetained, true);
          assert.equal(dirtyClose.worktreeRetainedReason, "dirty_workspace");
          assert.ok(
            dirtyClose.worktreeRetainedDetail?.includes(
              created.workspace.worktreePath,
            ) && dirtyClose.worktreeRetainedDetail?.includes("git -C"),
          );
          assert.equal(existsSync(copiedBetweenPath), true);
          assert.equal(existsSync(postDispatchFile), true);

          // 2. Acceptance 5 (branch-protected commit): close records branch ref without creating refs/star/sessions/<id>.
          const branchedInv = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            prompt: "branch-protected-turn",
          });
          assert.equal(branchedInv.turn.status, "completed");
          const branchedWt = branchedInv.session.workspace.worktreePath!;
          writeFileSync(
            path.join(branchedWt, "branch-feature.txt"),
            "saved-on-branch\n",
            "utf8",
          );
          execFileSync(realGit, ["add", "branch-feature.txt"], {
            cwd: branchedWt,
          });
          execFileSync(realGit, ["commit", "-q", "-m", "feature commit"], {
            cwd: branchedWt,
          });
          const branchedSha = execFileSync(realGit, ["rev-parse", "HEAD"], {
            cwd: branchedWt,
            encoding: "utf8",
          }).trim();
          execFileSync(realGit, ["branch", "feature/saved-work", branchedSha], {
            cwd: ctx.repoDir,
          });

          const branchedCloseRes = await runSourceCliCommand({
            args: ["close", branchedInv.session.sessionId],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(branchedCloseRes.exitCode, 0, branchedCloseRes.stderr);
          const branchedCloseData = parseJsonData<{
            readonly worktreeRetained: boolean;
            readonly preservedGitRef?: string;
            readonly reclamation?: {
              readonly reclaimedAt: string;
              readonly commitHash: string;
              readonly preservedGitRef: string;
            };
          }>(branchedCloseRes.stdout).data;
          assert.equal(branchedCloseData.worktreeRetained, false);
          assert.equal(existsSync(branchedWt), false);
          assert.equal(
            branchedCloseData.preservedGitRef,
            "refs/heads/feature/saved-work",
          );
          assert.equal(branchedCloseData.reclamation?.commitHash, branchedSha);
          assert.equal(
            branchedCloseData.reclamation?.preservedGitRef,
            "refs/heads/feature/saved-work",
          );
          assert.throws(() =>
            execFileSync(
              realGit,
              [
                "rev-parse",
                "--verify",
                `refs/star/sessions/${branchedInv.session.sessionId}`,
              ],
              { cwd: ctx.repoDir, stdio: "ignore" },
            ),
          );

          // 3. Acceptance 5 (unbranched commit reclaimed via `gc --output text`): creates refs/star/sessions/<id> & records historical evidence.
          const unbranchedInv = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            prompt: "unbranched-gc-turn",
          });
          assert.equal(unbranchedInv.turn.status, "completed");
          const unbranchedWt = unbranchedInv.session.workspace.worktreePath!;
          writeFileSync(
            path.join(unbranchedWt, "detached-only.txt"),
            "saved-via-session-ref\n",
            "utf8",
          );
          execFileSync(realGit, ["add", "detached-only.txt"], {
            cwd: unbranchedWt,
          });
          execFileSync(realGit, ["commit", "-q", "-m", "detached commit"], {
            cwd: unbranchedWt,
          });
          const unbranchedSha = execFileSync(realGit, ["rev-parse", "HEAD"], {
            cwd: unbranchedWt,
            encoding: "utf8",
          }).trim();
          const tempDirty = path.join(unbranchedWt, "hold-until-gc.txt");
          writeFileSync(tempDirty, "retain-on-close\n", "utf8");
          const retainedClose = await sdk.closeSession({
            sessionId: unbranchedInv.session.sessionId,
          });
          assert.equal(retainedClose.worktreeRetained, true);

          rmSync(tempDirty, { force: true });
          const gcTextRes = await runSourceCliCommand({
            args: ["gc", "--idle-ms", "0", "--output", "text"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(gcTextRes.exitCode, 0, gcTextRes.stderr);
          assert.equal(existsSync(unbranchedWt), false);
          assert.ok(
            gcTextRes.stdout.includes(
              "ReclaimedWorktree (historical evidence, not live Git state):",
            ),
          );
          assert.ok(gcTextRes.stdout.includes(`commitHash=${unbranchedSha}`));
          assert.ok(
            gcTextRes.stdout.includes(
              `preservedGitRef=refs/star/sessions/${unbranchedInv.session.sessionId}`,
            ),
          );

          // 4. Post-reclaim queries across CLI status/list, SDK, Hub API, and export all report historical reclamation evidence (not live state).
          for (const checkCase of [
            {
              sessionId: branchedInv.session.sessionId,
              turnId: branchedInv.turn.turnId,
              commitHash: branchedSha,
              preservedGitRef: "refs/heads/feature/saved-work",
            },
            {
              sessionId: unbranchedInv.session.sessionId,
              turnId: unbranchedInv.turn.turnId,
              commitHash: unbranchedSha,
              preservedGitRef: `refs/star/sessions/${unbranchedInv.session.sessionId}`,
            },
          ]) {
            const stText = await runSourceCliCommand({
              args: ["status", checkCase.sessionId, "--output", "text"],
              cwd: ctx.repoDir,
              env: ctx.env,
            });
            assert.equal(stText.exitCode, 0, stText.stderr);
            assert.ok(
              stText.stdout.includes(
                "ReclamationHistory (historical evidence, not live Git state):",
              ),
            );
            assert.ok(
              stText.stdout.includes(`commitHash=${checkCase.commitHash}`),
            );
            assert.ok(
              stText.stdout.includes(
                `preservedGitRef=${checkCase.preservedGitRef}`,
              ),
            );
            assert.equal(stText.stdout.includes("headCommit="), false);
            assert.equal(stText.stdout.includes("Dirty:"), false);

            const listClosedText = await runSourceCliCommand({
              args: ["list", "--status", "closed", "--output", "text"],
              cwd: ctx.repoDir,
              env: ctx.env,
            });
            assert.equal(listClosedText.exitCode, 0, listClosedText.stderr);
            assert.ok(
              listClosedText.stdout.includes("reclamationHistory(") &&
                listClosedText.stdout.includes(
                  `commit=${checkCase.commitHash}`,
                ) &&
                listClosedText.stdout.includes(
                  `ref=${checkCase.preservedGitRef}`,
                ),
            );

            const exportDir = path.join(
              ctx.rootDir,
              `export-${checkCase.sessionId}`,
            );
            const exportRes = await runSourceCliCommand({
              args: [
                "export",
                "--session",
                checkCase.sessionId,
                "--out",
                exportDir,
              ],
              cwd: ctx.repoDir,
              env: ctx.env,
            });
            assert.equal(exportRes.exitCode, 0, exportRes.stderr);
            const lines = readFileSync(
              path.join(exportDir, "transcript.jsonl"),
              "utf8",
            )
              .trim()
              .split("\n");
            assert.ok(lines.length >= 1);
            const firstRecord = portableExportRecordSchema.parse(
              JSON.parse(lines[0]!),
            );
            assert.equal("headCommit" in firstRecord.workspace, false);
            assert.equal("dirty" in firstRecord.workspace, false);
            assert.equal(
              firstRecord.workspace.reclamation?.commitHash,
              checkCase.commitHash,
            );
            assert.equal(
              firstRecord.workspace.reclamation?.preservedGitRef,
              checkCase.preservedGitRef,
            );
          }

          // Wait for Hub sync to persist reclamation evidence on both reclaimed sessions.
          const hubClient = hc<HubApi>(hubUrl);
          const hubHeaders = { authorization: `Bearer ${readToken}` };
          const syncDeadline = Date.now() + 15_000;
          let hubBranchedSynced = false;
          let hubUnbranchedSynced = false;
          while (
            Date.now() < syncDeadline &&
            (!hubBranchedSynced || !hubUnbranchedSynced)
          ) {
            const r1 = await hubClient.api.v2.sessions[":sessionId"].$get(
              { param: { sessionId: branchedInv.session.sessionId } },
              { headers: hubHeaders },
            );
            if (r1.status === 200) {
              const d1 = await r1.json();
              if (
                !d1.session.workspace.worktreeRetained &&
                d1.session.workspace.reclamation?.commitHash === branchedSha &&
                d1.session.workspace.reclamation.preservedGitRef ===
                  "refs/heads/feature/saved-work"
              ) {
                assert.equal("headCommit" in d1.session.workspace, false);
                assert.equal("dirty" in d1.session.workspace, false);
                hubBranchedSynced = true;
              }
            }
            const r2 = await hubClient.api.v2.sessions[":sessionId"].$get(
              { param: { sessionId: unbranchedInv.session.sessionId } },
              { headers: hubHeaders },
            );
            if (r2.status === 200) {
              const d2 = await r2.json();
              if (
                !d2.session.workspace.worktreeRetained &&
                d2.session.workspace.reclamation?.commitHash ===
                  unbranchedSha &&
                d2.session.workspace.reclamation.preservedGitRef ===
                  `refs/star/sessions/${unbranchedInv.session.sessionId}`
              ) {
                assert.equal("headCommit" in d2.session.workspace, false);
                assert.equal("dirty" in d2.session.workspace, false);
                hubUnbranchedSynced = true;
              }
            }
            if (!hubBranchedSynced || !hubUnbranchedSynced) {
              await new Promise((r) => setTimeout(r, 75));
            }
          }
          assert.equal(
            hubBranchedSynced,
            true,
            "Hub must sync branch-protected reclamation evidence",
          );
          assert.equal(
            hubUnbranchedSynced,
            true,
            "Hub must sync unbranched reclamation evidence",
          );
        },
      );
    },
  );
});
