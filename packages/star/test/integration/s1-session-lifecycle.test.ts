import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  fakeHarnessBinPath,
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

void describe("S1 full session lifecycle, worktree isolation, interrupt/wait, and GC", () => {
  void it("covers create->prep->drift/recovery->send, monorepo worktrees, invoke equivalence, managed 403, and cold-resume replay filtering", async (t) => {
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
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        sessionsFile,
        emitHistoryReplayOnResume: true,
        models: baseModels,
        turns: [
          {
            matchPromptIncludes: "turn1-prep",
            appendHistoryToResult: true,
            events: [
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "gap",
                  role: "gap",
                  completeness: "missing_gap",
                  summary: "Simulated harmless gap inside completed turn 1",
                },
              },
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  nativeItemId: "msg_t1",
                  role: "final",
                  contentText: "TURN1_ASSISTANT_REPLY",
                  completeness: "complete",
                },
              },
            ],
            resultText: "TURN1_ASSISTANT_REPLY",
          },
          {
            matchPromptIncludes: "turn2-replay-filter",
            appendHistoryToResult: true,
            emitReplayEvents: [
              {
                itemKind: "assistant_message",
                role: "final",
                nativeItemId: "msg_t1",
                contentText: "TURN1_ASSISTANT_REPLY",
              },
            ],
            events: [
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  nativeItemId: "msg_t2",
                  role: "final",
                  contentText: "TURN2_FRESH_REPLY",
                  completeness: "complete",
                },
              },
            ],
            resultText: "TURN2_FRESH_REPLY",
          },
        ],
      });

      // 1. STAR_MANAGED=1 must reject `star create` with 403 / managedForbidden.
      const managedCreate = await runSourceCliCommand({
        args: [
          "create",
          "--harness",
          "fake",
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
          "fake",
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
          "fake",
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
        existsSync(path.join(created.workspace.worktreePath, "secret.ignored")),
        false,
      );
      assert.equal(existsSync(sessionsFile), false);

      // Replay `create` returns same sessionId.
      const cReplay = await runSourceCliCommand({
        args: [
          "create",
          "--harness",
          "fake",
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
        harnessVersion: "fake-1.0.0",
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
        parseJsonFailure<{ readonly code: string }>(sendDrift.stderr).data.code,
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
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        sessionsFile,
        emitHistoryReplayOnResume: true,
        models: baseModels,
        turns: [
          {
            matchPromptIncludes: "turn1-prep",
            appendHistoryToResult: true,
            events: [
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "gap",
                  role: "gap",
                  completeness: "missing_gap",
                  summary: "Simulated harmless gap inside completed turn 1",
                },
              },
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  nativeItemId: "msg_t1",
                  role: "final",
                  contentText: "TURN1_ASSISTANT_REPLY",
                  completeness: "complete",
                },
              },
            ],
            resultText: "TURN1_ASSISTANT_REPLY",
          },
          {
            matchPromptIncludes: "turn2-replay-filter",
            appendHistoryToResult: true,
            emitReplayEvents: [
              {
                itemKind: "assistant_message",
                role: "final",
                nativeItemId: "msg_t1",
                contentText: "TURN1_ASSISTANT_REPLY",
              },
            ],
            events: [
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  nativeItemId: "msg_t2",
                  role: "final",
                  contentText: "TURN2_FRESH_REPLY",
                  completeness: "complete",
                },
              },
            ],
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
      git(created.workspace.worktreePath, "commit", "-q", "-m", "commit prep");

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
      const detailAfterResume = await client.v1.sessions[":sessionId"].$get({
        param: { sessionId: created.sessionId },
      });
      assert.equal(detailAfterResume.status, 200);
      const detailJson = await detailAfterResume.json();
      assert.equal(detailJson.turns[0]?.status, "completed");
      assert.equal(detailJson.turns[0]?.hasTranscriptGap, true);
      assert.equal(detailJson.turns[1]?.status, "completed");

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
        readonly session: {
          readonly workspace: { readonly headCommit?: string };
        };
      }>(closeRes.stdout).data;
      assert.equal(closed.worktreeRetained, false);
      assert.equal(existsSync(created.workspace.worktreePath), false);
      assert.equal(
        closed.preservedGitRef,
        `refs/star/sessions/${created.sessionId}`,
      );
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
          "fake",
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
    });
  });

  void it("handles concurrent single-turn mutex, unrecoverable Turn 1 vs recoverable retry, interrupt races, disconnect/EPIPE non-cancel, wait pinning/unknown, and worktree GC", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const slowGate = path.join(ctx.rootDir, "slow-gate.txt");
      const hangStartedFile = path.join(ctx.rootDir, "hang-started.txt");
      ctx.writeFakeConfig({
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
          {
            matchPrompt: "unrec-fail",
            failTurn: {
              code: "harness_error",
              message: "Fatal Turn 1 context failure",
              nativeContextRecoverable: false,
            },
          },
          {
            matchPrompt: "temp-fail",
            failTurn: {
              code: "rate_limited",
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
            matchPrompt: "race-complete",
            hangUntilInterrupt: true,
            raceCompleteOnInterrupt: true,
            resultText: "Natural completion won interrupt race",
          },
          {
            matchPrompt: "stopping-delay",
            hangUntilInterrupt: true,
            interruptDelayMs: 180,
            events: [
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  role: "delta",
                  contentText: "PARTIAL_BEFORE_INTERRUPT ",
                  completeness: "unknown",
                },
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
          "fake",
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
          "fake",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
        ],
        cwd: ctx.repoDir,
        env: ctx.env,
      });
      const recSid = parseJsonData<{ readonly sessionId: string }>(cRec.stdout)
        .data.sessionId;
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
        parseJsonData<{ readonly status: string }>(lateInt.stdout).data.status,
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
          "fake",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
        ],
        cwd: ctx.repoDir,
        env: ctx.env,
      });
      const intSid = parseJsonData<{ readonly sessionId: string }>(cInt.stdout)
        .data.sessionId;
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
      await new Promise((r) => setTimeout(r, 120));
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
      const client = await ctx.getDaemonClient();
      const partialRes = await client.v1.sessions[":sessionId"].transcript.$get(
        {
          param: { sessionId: intSid },
          query: { turnId: stopTurnId },
        },
      );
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
          "fake",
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
          path.join(
            path.dirname(fakeHarnessBinPath),
            "..",
            "..",
            "src",
            "cli.ts",
          ),
          "invoke",
          "--harness",
          "fake",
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
          "fake",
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
          "fake",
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

      // Start `star wait --all <slowSid> <otherSid>` concurrently; once `slowTurn1` completes,
      // even if another turn on `slowSid` is later started, this `wait` MUST resolve cleanly for `slowTurn1`!
      const waitAllPromise = runSourceCliCommand({
        args: ["wait", "--all", slowSid, otherSid],
        cwd: ctx.repoDir,
        env: ctx.env,
        waitTimeoutMs: 5000,
      });
      await new Promise((r) => setTimeout(r, 80));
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
            "fake",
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
          assert.ok(statusTxt.stdout.includes("Commits: baseCommit="));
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
          "fake",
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
  });

  void it("stops unknown/stuck worker process groups via kill, keeps unknown waits non-blocking, and supports real stdout EPIPE non-cancel", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      ctx.writeFakeConfig({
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
          "fake",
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
      const unkTurnId = parseJsonData<{ readonly turnId: string }>(sUnk.stdout)
        .data.turnId;

      // Wait until worker is attached & alive.
      await new Promise((r) => setTimeout(r, 150));
      const diagBefore = await ctx.readDiagnostics();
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
          path.join(
            path.dirname(fakeHarnessBinPath),
            "..",
            "..",
            "src",
            "cli.ts",
          ),
          "invoke",
          "--harness",
          "fake",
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
    });
  });
});
