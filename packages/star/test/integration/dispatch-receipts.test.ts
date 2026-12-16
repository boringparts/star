import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createStarClient, isStarClientError } from "@boringparts/star";
import { createStarClient as createStarClientFromSubpath } from "@boringparts/star/client";

import { buildCallerArchiveIntent } from "../../src/shared/env.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseStructuredData<T>(stdout: string): {
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(stdout) as {
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

function listManagedRepoBuckets(worktreesDir: string): readonly string[] {
  if (!existsSync(worktreesDir)) {
    return [];
  }
  return readdirSync(worktreesDir).filter(
    (entry) => entry !== ".star-worktree-owner.json",
  );
}

void describe("Dispatch receipts, target verification, and requestId recovery across SDK and CLI", () => {
  void it(
    "exposes createSession, sendTurn, and invoke on SDK with STAR_MANAGED protection, immediate receipts, and CLI parity",
    { timeout: 60_000 },
    async (t) => {
      // 1. STAR_MANAGED blocks createSession, sendTurn, and invoke with zero side effects.
      const guardRoot = mkdtempSync(path.join(tmpdir(), "star-guard-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "star-g-"));
      t.after(() => {
        rmSync(guardRoot, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const untouchedStateDir = path.join(guardRoot, "state");
      const untouchedWorktreesDir = path.join(guardRoot, "worktrees");
      const untouchedSocket = path.join(sockDir, "g.sock");

      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const guardedSdk = createStarClient({
          stateDir: untouchedStateDir,
          worktreesDir: untouchedWorktreesDir,
          socketPath: untouchedSocket,
          cwd: guardRoot,
        });
        process.env.STAR_MANAGED = "1";

        for (const call of [
          () =>
            guardedSdk.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
            }),
          () =>
            guardedSdk.sendTurn({
              sessionId: "ses_blocked",
              prompt: "blocked",
            }),
          () =>
            guardedSdk.invoke({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              prompt: "blocked",
            }),
        ]) {
          await assert.rejects(
            call,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "managed_forbidden" &&
              err.code === "MANAGED_RECURSION_FORBIDDEN",
          );
        }
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedWorktreesDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      // 2. SDK immediate acceptance receipts (`reused: false`) and cross-operability with CLI.
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdkGate = path.join(envCtx.rootDir, "sdk-slow.gate");
        const cliGate = path.join(envCtx.rootDir, "cli-slow.gate");

        envCtx.writeFakeConfig({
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
              matchPrompt: "sdk-gated-turn",
              waitForFileBeforeTurnComplete: sdkGate,
              resultText: "SDK_GATED_DONE",
            },
            {
              matchPrompt: "cli-gated-turn",
              waitForFileBeforeTurnComplete: cliGate,
              resultText: "CLI_GATED_DONE",
            },
            {
              matchPrompt: "sdk-step-2",
              resultText: "SDK_STEP_2_DONE",
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // 2a. SDK createSession starts with no turns (`summaryStatus: "created"`, `reused: false`).
        const created = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "worktree",
          requestId: "req-receipt-create",
        });
        assert.equal(created.reused, false);
        assert.equal(created.session.summaryStatus, "created");
        assert.equal(created.session.turnCount, 0);
        assert.equal(created.session.latestTurnId, undefined);
        assert.equal(created.session.effortSelection, "harness_default");
        assert.equal(created.session.workspace.mode, "worktree");

        // Replay createSession via CLI -> same sessionId and reused/idempotentReplay = true.
        const cliCreateReplay = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--request-id",
            "req-receipt-create",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliCreateReplay.exitCode, 0, cliCreateReplay.stderr);
        const cliCreateData = parseStructuredData<{
          readonly sessionId: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(cliCreateReplay.stdout).data;
        assert.equal(cliCreateData.sessionId, created.session.sessionId);
        assert.equal(cliCreateData.reused, true);
        assert.equal(cliCreateData.idempotentReplay, true);

        // 2b. SDK sendTurn returns immediately while turn is STILL gated/running.
        const sent1 = await sdk.sendTurn({
          sessionId: created.session.sessionId,
          prompt: "sdk-gated-turn",
          requestId: "req-receipt-send-1",
        });
        assert.equal(sent1.reused, false);
        assert.equal(sent1.session.sessionId, created.session.sessionId);
        assert.equal(sent1.turn.status, "running");

        // Unblock and wait via CLI foreground send replay (with same requestId) -> waits & returns completed!
        writeFileSync(sdkGate, "go\n", "utf8");
        const cliSendReplay = await runSourceCliCommand({
          args: [
            "send",
            created.session.sessionId,
            "-p",
            "sdk-gated-turn",
            "--request-id",
            "req-receipt-send-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliSendReplay.exitCode, 0, cliSendReplay.stderr);
        const cliSendData = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly resultText?: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(cliSendReplay.stdout).data;
        assert.equal(cliSendData.sessionId, created.session.sessionId);
        assert.equal(cliSendData.turnId, sent1.turn.turnId);
        assert.equal(cliSendData.status, "completed");
        assert.equal(cliSendData.resultText, "SDK_GATED_DONE");
        assert.equal(cliSendData.reused, true);
        assert.equal(cliSendData.idempotentReplay, true);

        // 2c. SDK invoke returns immediately while turn is STILL gated/running.
        const invoked = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          effort: "high",
          workspace: "inherit",
          prompt: "cli-gated-turn",
          requestId: "req-receipt-invoke",
        });
        assert.equal(invoked.reused, false);
        assert.equal(invoked.session.effortSelection, "explicit");
        assert.equal(invoked.session.executionTarget.effort, "high");
        assert.equal(invoked.turn.status, "running");

        // CLI `--detach` replay returns immediately with same turnId while still running.
        const cliDetachReplay = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "cli-gated-turn",
            "--request-id",
            "req-receipt-invoke",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliDetachReplay.exitCode, 0, cliDetachReplay.stderr);
        const detachData = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(cliDetachReplay.stdout).data;
        assert.equal(detachData.sessionId, invoked.session.sessionId);
        assert.equal(detachData.turnId, invoked.turn.turnId);
        assert.equal(detachData.status, "running");
        assert.equal(detachData.reused, true);
        assert.equal(detachData.idempotentReplay, true);

        // Unblock and verify via CLI foreground wait & SDK status.
        writeFileSync(cliGate, "go\n", "utf8");
        const cliFgInvokeReplay = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "cli-gated-turn",
            "--request-id",
            "req-receipt-invoke",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliFgInvokeReplay.exitCode, 0, cliFgInvokeReplay.stderr);
        assert.equal(
          parseStructuredData<{ readonly resultText?: string }>(
            cliFgInvokeReplay.stdout,
          ).data.resultText,
          "CLI_GATED_DONE",
        );

        // Verify milestones recorded in order via CLI logs.
        const logs = await runSourceCliCommand({
          args: ["logs", invoked.session.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logs.exitCode, 0);
        const milestoneRecords = logs.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind: string;
                readonly data?: {
                  readonly kind?: string;
                  readonly turnStatus?: string;
                };
              },
          )
          .filter((item) => item.kind === "record")
          .map((item) => item.data);
        assert.ok(milestoneRecords.some((m) => m?.kind === "session.created"));
        assert.ok(milestoneRecords.some((m) => m?.kind === "turn.accepted"));
        assert.ok(
          milestoneRecords.some(
            (m) =>
              m?.kind === "turn.status_changed" && m.turnStatus === "completed",
          ),
        );

        // Clean up open sessions.
        for (const sid of [
          created.session.sessionId,
          invoked.session.sessionId,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }
      });
    },
  );

  void it(
    "recovers requestId receipts before cwd/archive/target checks across moved dirs, changed hub env, pre-response disconnects, and rejects mismatched conflicts",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const turnExecLogPath = path.join(envCtx.rootDir, "turn-exec.jsonl");
        const startGate = path.join(envCtx.rootDir, "disconnect-start.gate");

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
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
              matchPrompt: "disconnect-once",
              waitForFileBeforeTurnStart: startGate,
              resultText: "DISCONNECT_ONCE_DONE",
            },
            {
              matchPrompt: "moved-dir-once",
              resultText: "MOVED_DIR_DONE",
            },
            {
              matchPrompt: "send-once",
              resultText: "SEND_ONCE_DONE",
            },
          ],
        });

        // Create two independent temporary working directories so we can move/delete them after acceptance.
        const dirForCreate = path.join(envCtx.rootDir, "ephemeral-create-dir");
        const movedDirForCreate = path.join(envCtx.rootDir, "moved-create-dir");
        const dirForInvoke = path.join(envCtx.rootDir, "ephemeral-invoke-dir");
        mkdirSync(dirForCreate, { recursive: true });
        mkdirSync(dirForInvoke, { recursive: true });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // 1. Create & Invoke succeed in original directories while node is local_only.
        const created = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: dirForCreate,
          requestId: "req-moved-create",
        });
        assert.equal(created.reused, false);
        assert.equal(created.session.archiveMode, "local_only");

        const sent = await sdk.sendTurn({
          sessionId: created.session.sessionId,
          prompt: "send-once",
          requestId: "req-moved-send",
        });
        assert.equal(sent.reused, false);

        const invoked = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: dirForInvoke,
          prompt: "moved-dir-once",
          requestId: "req-moved-invoke",
        });
        assert.equal(invoked.reused, false);
        assert.equal(invoked.session.archiveMode, "local_only");

        // Wait for both turns to complete before mutating environment/directories.
        for (const tid of [sent.turn.turnId, invoked.turn.turnId]) {
          for (let i = 0; i < 60; i += 1) {
            const st = await sdk.getTurnStatus({ turnId: tid });
            if (st.turn.status === "completed") break;
            await new Promise((r) => setTimeout(r, 25));
          }
        }

        // Mutate environment dramatically:
        // (a) Move `dirForCreate` and delete `dirForInvoke`;
        renameSync(dirForCreate, movedDirForCreate);
        rmSync(dirForInvoke, { recursive: true, force: true });
        // (b) Remove all models from fake catalog;
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
          models: [],
        });
        // (c) Restart daemon with a different/invalid STAR_HUB_INGEST_URL env!
        await envCtx.stopDaemonGracefully();
        const changedHubEnv = {
          ...envCtx.env,
          STAR_HUB_INGEST_URL: "http://127.0.0.1:49999",
          STAR_HUB_INGEST_TOKEN: "tok-hub-change",
        };
        const sdkAfterHubChange = createStarClientFromSubpath({
          env: changedHubEnv,
          cwd: envCtx.repoDir,
        });

        // Close session to also verify closed sessions still recover original receipt!
        const closedCreated = await runSourceCliCommand({
          args: ["close", created.session.sessionId],
          cwd: envCtx.repoDir,
          env: changedHubEnv,
        });
        assert.equal(closedCreated.exitCode, 0, closedCreated.stderr);

        // Retry `create` with original `cwd: dirForCreate` (now moved!) -> recovers original receipt!
        const createRetrySdk = await sdkAfterHubChange.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: dirForCreate,
          requestId: "req-moved-create",
        });
        assert.equal(createRetrySdk.reused, true);
        assert.equal(
          createRetrySdk.session.sessionId,
          created.session.sessionId,
        );
        assert.equal(createRetrySdk.session.archiveMode, "local_only");

        const createRetryCli = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--cwd",
            dirForCreate,
            "--request-id",
            "req-moved-create",
          ],
          cwd: envCtx.repoDir,
          env: changedHubEnv,
        });
        assert.equal(createRetryCli.exitCode, 0, createRetryCli.stderr);
        assert.equal(
          parseStructuredData<{ readonly reused: boolean }>(
            createRetryCli.stdout,
          ).data.reused,
          true,
        );

        // Retry `send` on now-closed session -> recovers original receipt!
        const sendRetrySdk = await sdkAfterHubChange.sendTurn({
          sessionId: created.session.sessionId,
          prompt: "send-once",
          requestId: "req-moved-send",
        });
        assert.equal(sendRetrySdk.reused, true);
        assert.equal(sendRetrySdk.turn.turnId, sent.turn.turnId);

        // Retry `invoke` with original `cwd: dirForInvoke` (now deleted!) -> recovers original receipt, zero extra execution!
        const invokeRetrySdk = await sdkAfterHubChange.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: dirForInvoke,
          prompt: "moved-dir-once",
          requestId: "req-moved-invoke",
        });
        assert.equal(invokeRetrySdk.reused, true);
        assert.equal(
          invokeRetrySdk.session.sessionId,
          invoked.session.sessionId,
        );
        assert.equal(invokeRetrySdk.turn.turnId, invoked.turn.turnId);
        assert.equal(invokeRetrySdk.session.archiveMode, "local_only");

        const invokeRetryCli = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--cwd",
            dirForInvoke,
            "-p",
            "moved-dir-once",
            "--request-id",
            "req-moved-invoke",
          ],
          cwd: envCtx.repoDir,
          env: changedHubEnv,
        });
        assert.equal(invokeRetryCli.exitCode, 0, invokeRetryCli.stderr);
        assert.equal(
          parseStructuredData<{
            readonly turnId: string;
            readonly reused: boolean;
            readonly resultText?: string;
          }>(invokeRetryCli.stdout).data.turnId,
          invoked.turn.turnId,
        );

        // Reuse same requestId with altered explicit inputs -> 409 IDEMPOTENCY_CONFLICT (state_conflict)!
        for (const conflictCall of [
          () =>
            sdkAfterHubChange.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "worktree",
              cwd: dirForCreate,
              requestId: "req-moved-create",
            }),
          () =>
            sdkAfterHubChange.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: path.join(envCtx.rootDir, "never-existed"),
              requestId: "req-moved-create",
            }),
          () =>
            sdkAfterHubChange.sendTurn({
              sessionId: created.session.sessionId,
              prompt: "send-mutated",
              requestId: "req-moved-send",
            }),
          () =>
            sdkAfterHubChange.sendTurn({
              sessionId: invoked.session.sessionId,
              prompt: "send-once",
              requestId: "req-moved-send",
            }),
          () =>
            sdkAfterHubChange.invoke({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: dirForInvoke,
              prompt: "moved-dir-mutated",
              requestId: "req-moved-invoke",
            }),
          () =>
            sdkAfterHubChange.invoke({
              harness: "mcode",
              model: "acme/shared-model",
              effort: "high",
              workspace: "inherit",
              cwd: dirForInvoke,
              prompt: "moved-dir-once",
              requestId: "req-moved-invoke",
            }),
        ]) {
          await assert.rejects(
            conflictCall,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "IDEMPOTENCY_CONFLICT" &&
              err.status === 409,
          );
        }

        // Restore catalog and test client disconnecting BEFORE receiving HTTP response (while server processes request).
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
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
              matchPrompt: "disconnect-once",
              waitForFileBeforeTurnStart: startGate,
              resultText: "DISCONNECT_ONCE_DONE",
            },
          ],
        });

        // Raw HTTP client sends POST /v1/sessions/invoke and destroys socket immediately after sending body!
        await new Promise<void>((resolve, reject) => {
          const req = http.request(
            {
              socketPath: envCtx.socketPath,
              method: "POST",
              path: "/v1/sessions/invoke",
              headers: {
                host: "star.local",
                "content-type": "application/json",
              },
            },
            () => resolve(),
          );
          req.on("error", () => resolve());
          req.write(
            JSON.stringify({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "disconnect-once",
              requestId: "req-pre-response-drop",
              callerArchiveIntent: buildCallerArchiveIntent(changedHubEnv),
            }),
          );
          req.end(() => {
            setTimeout(() => {
              req.destroy();
              resolve();
            }, 5);
          });
          setTimeout(
            () => reject(new Error("Timed out sending raw req")),
            3000,
          );
        });

        // Immediate retry with same requestId recovers the exact accepted turn (possibly even before response returned on 1st socket).
        const recoveredAfterDrop = await sdkAfterHubChange.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "disconnect-once",
          requestId: "req-pre-response-drop",
        });
        assert.equal(recoveredAfterDrop.turn.turnSeq, 1);

        // Second retry definitely sees reused: true.
        const secondReplayAfterDrop = await sdkAfterHubChange.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "disconnect-once",
          requestId: "req-pre-response-drop",
        });
        assert.equal(secondReplayAfterDrop.reused, true);
        assert.equal(
          secondReplayAfterDrop.turn.turnId,
          recoveredAfterDrop.turn.turnId,
        );

        writeFileSync(startGate, "go\n", "utf8");
        for (let i = 0; i < 60; i += 1) {
          const st = await sdkAfterHubChange.getTurnStatus({
            turnId: recoveredAfterDrop.turn.turnId,
          });
          if (st.turn.status === "completed") break;
          await new Promise((r) => setTimeout(r, 25));
        }

        // Verify harness executed exactly 3 prompts total (`send-once`, `moved-dir-once`, `disconnect-once`), NEVER duplicated!
        const execLogLines = readFileSync(turnExecLogPath, "utf8")
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { readonly prompt: string });
        assert.deepStrictEqual(execLogLines.map((e) => e.prompt).toSorted(), [
          "disconnect-once",
          "moved-dir-once",
          "send-once",
        ]);

        for (const sid of [
          invoked.session.sessionId,
          recoveredAfterDrop.session.sessionId,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: changedHubEnv,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }
      });
    },
  );

  void it(
    "validates targets in the actual execution directory for worktree invoke and stepwise send, cleans failed invoke worktrees safely, guards concurrent/unrecoverable sends, and rejects invalid new-request cwd",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const worktreesDir = path.join(envCtx.rootDir, "worktrees");
        const isolatedEnv = {
          ...envCtx.env,
          STAR_WORKTREES_DIR: worktreesDir,
        };
        const turnExecLogPath = path.join(envCtx.rootDir, "turn-exec.jsonl");
        const slowGate = path.join(envCtx.rootDir, "slow-turn.gate");

        // Place an untracked model marker ONLY in repoDir (never committed, so clean worktrees lack it).
        writeFileSync(
          path.join(envCtx.repoDir, ".gitignore"),
          ".untracked-model.json\n",
          "utf8",
        );
        execFileSync("git", ["add", ".gitignore"], { cwd: envCtx.repoDir });
        execFileSync("git", ["commit", "-q", "-m", "ignore untracked marker"], {
          cwd: envCtx.repoDir,
        });
        writeFileSync(
          path.join(envCtx.repoDir, ".untracked-model.json"),
          JSON.stringify({ model: "local/untracked-only" }),
          "utf8",
        );

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
            {
              model: "local/untracked-only",
              provider: "local",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
              requiredFile: ".untracked-model.json",
            },
          ],
          turns: [
            {
              matchPrompt: "worktree-ok",
              resultText: "WORKTREE_OK",
            },
            {
              matchPrompt: "inherit-ok",
              resultText: "INHERIT_OK",
            },
            {
              matchPrompt: "slow-active-turn",
              waitForFileBeforeTurnComplete: slowGate,
              resultText: "SLOW_ACTIVE_DONE",
            },
            {
              matchPrompt: "fatal-unrecoverable",
              failTurn: {
                rpcCode: -32002,
                message: "Native context permanently lost",
                nativeContextRecoverable: false,
              },
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: isolatedEnv,
          cwd: envCtx.repoDir,
        });

        // 1. Source directory `models` shows `local/untracked-only` is available in repoDir.
        const modelsCli = await runSourceCliCommand({
          args: ["models", "--cwd", envCtx.repoDir],
          cwd: envCtx.repoDir,
          env: isolatedEnv,
        });
        assert.equal(modelsCli.exitCode, 0, modelsCli.stderr);
        const modelsList = parseStructuredData<{
          readonly models: readonly { readonly model: string }[];
        }>(modelsCli.stdout).data.models;
        assert.ok(modelsList.some((m) => m.model === "local/untracked-only"));

        // 2. `invoke --workspace worktree` MUST verify target in the checked-out worktree dir,
        //    reject MODEL_NOT_FOUND, leave zero sessions/idempotency records, and clean up temp worktree!
        await assert.rejects(
          () =>
            sdk.invoke({
              harness: "mcode",
              model: "local/untracked-only",
              workspace: "worktree",
              cwd: envCtx.repoDir,
              prompt: "should-not-accept",
              requestId: "req-wt-model-miss",
            }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.code === "MODEL_NOT_FOUND" &&
            err.status === 422,
        );
        const cliWtMiss = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "local/untracked-only",
            "--workspace",
            "worktree",
            "--cwd",
            envCtx.repoDir,
            "-p",
            "should-not-accept",
            "--request-id",
            "req-wt-model-miss",
          ],
          cwd: envCtx.repoDir,
          env: isolatedEnv,
        });
        assert.equal(cliWtMiss.exitCode, 1);
        assert.ok(cliWtMiss.stderr.includes("MODEL_NOT_FOUND"));

        assert.deepStrictEqual(
          (await sdk.listSessions({ allRepos: true, includeClosed: true }))
            .items,
          [],
        );
        assert.equal(
          listManagedRepoBuckets(worktreesDir).length,
          0,
          "Failed worktree invoke must remove temporary empty worktree and empty parent dir",
        );
        const gitWorktrees = execFileSync(
          "git",
          ["worktree", "list", "--porcelain"],
          { cwd: envCtx.repoDir, encoding: "utf8" },
        );
        assert.equal(
          gitWorktrees.split("worktree ").length - 1,
          1,
          `Expected only main repo worktree, got:\n${gitWorktrees}`,
        );

        // Because failed invoke wrote NO idempotency record, the same requestId works on --workspace inherit!
        const inheritWithSameReq = await sdk.invoke({
          harness: "mcode",
          model: "local/untracked-only",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "inherit-ok",
          requestId: "req-wt-model-miss",
        });
        assert.equal(inheritWithSameReq.reused, false);
        for (let i = 0; i < 60; i += 1) {
          const st = await sdk.getTurnStatus({
            turnId: inheritWithSameReq.turn.turnId,
          });
          if (st.turn.status === "completed") break;
          await new Promise((r) => setTimeout(r, 25));
        }

        // 3. Stepwise `create` + first `send` on worktree:
        //    `create` prepares worktree; `send` before copying marker file rejects pre-acceptance;
        //    `send` after copying marker file succeeds!
        const stepwiseCreated = await sdk.createSession({
          harness: "mcode",
          model: "local/untracked-only",
          workspace: "worktree",
          cwd: envCtx.repoDir,
          requestId: "req-stepwise-create",
        });
        assert.equal(stepwiseCreated.session.summaryStatus, "created");

        await assert.rejects(
          () =>
            sdk.sendTurn({
              sessionId: stepwiseCreated.session.sessionId,
              prompt: "worktree-ok",
              requestId: "req-stepwise-send",
            }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.code === "MODEL_NOT_FOUND" &&
            err.status === 422,
        );
        const afterFirstSendReject = await sdk.getSessionStatus({
          sessionId: stepwiseCreated.session.sessionId,
        });
        assert.equal(afterFirstSendReject.session.summaryStatus, "created");
        assert.equal(afterFirstSendReject.session.turnCount, 0);

        // Copy untracked marker into worktree effectiveCwd -> retry SAME requestId now succeeds!
        writeFileSync(
          path.join(
            stepwiseCreated.session.workspace.effectiveCwd,
            ".untracked-model.json",
          ),
          JSON.stringify({ model: "local/untracked-only" }),
          "utf8",
        );
        const stepwiseSent = await sdk.sendTurn({
          sessionId: stepwiseCreated.session.sessionId,
          prompt: "worktree-ok",
          requestId: "req-stepwise-send",
        });
        assert.equal(stepwiseSent.reused, false);
        for (let i = 0; i < 60; i += 1) {
          const st = await sdk.getTurnStatus({
            turnId: stepwiseSent.turn.turnId,
          });
          if (st.turn.status === "completed") break;
          await new Promise((r) => setTimeout(r, 25));
        }
        // Clean out the untracked marker from worktree so close can clean worktree cleanly.
        rmSync(
          path.join(
            stepwiseCreated.session.workspace.effectiveCwd,
            ".untracked-model.json",
          ),
          { force: true },
        );

        // 4. Genuine new requests reject invalid cwd cleanly without falling back to daemon cwd.
        const missingDir = path.join(envCtx.rootDir, "no-such-dir");
        const plainFile = path.join(envCtx.rootDir, "not-a-dir.txt");
        writeFileSync(plainFile, "file", "utf8");
        for (const badCwd of [missingDir, plainFile]) {
          await assert.rejects(
            () =>
              sdk.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: badCwd,
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_CWD",
          );
          await assert.rejects(
            () =>
              sdk.invoke({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: badCwd,
                prompt: "bad-cwd",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_CWD",
          );
        }

        // 5. Concurrent sendTurn allows at most one unfinished turn per session and rejects target override.
        const activeSession = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "slow-active-turn",
        });
        await assert.rejects(
          () =>
            sdk.sendTurn({
              sessionId: activeSession.session.sessionId,
              prompt: "concurrent-turn-blocked",
            }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "state_conflict" &&
            err.code === "ACTIVE_TURN_RUNNING" &&
            err.details?.existingTurnId === activeSession.turn.turnId,
        );
        await assert.rejects(
          () =>
            sdk.sendTurn({
              sessionId: activeSession.session.sessionId,
              prompt: "override",
              model: "local/untracked-only",
            } as unknown as Parameters<typeof sdk.sendTurn>[0]),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "TARGET_OVERRIDE_FORBIDDEN",
        );

        writeFileSync(slowGate, "go\n", "utf8");
        for (let i = 0; i < 60; i += 1) {
          const st = await sdk.getTurnStatus({
            turnId: activeSession.turn.turnId,
          });
          if (st.turn.status === "completed") break;
          await new Promise((r) => setTimeout(r, 25));
        }

        // 6. Unrecoverable native context refuses follow-up sendTurn instead of spawning a new harness session.
        const unrecInvoke = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "fatal-unrecoverable",
        });
        let settledUnrecStatus = unrecInvoke.turn.status;
        for (let i = 0; i < 60; i += 1) {
          const st = await sdk.getTurnStatus({
            turnId: unrecInvoke.turn.turnId,
          });
          settledUnrecStatus = st.turn.status;
          if (settledUnrecStatus === "failed") break;
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.equal(settledUnrecStatus, "failed");

        const execCountBeforeSend = readFileSync(turnExecLogPath, "utf8")
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean).length;

        await assert.rejects(
          () =>
            sdk.sendTurn({
              sessionId: unrecInvoke.session.sessionId,
              prompt: "cannot-resume-dead-context",
            }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "state_conflict" &&
            err.code === "CONTEXT_UNRECOVERABLE",
        );

        const execCountAfterSend = readFileSync(turnExecLogPath, "utf8")
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean).length;
        assert.equal(
          execCountAfterSend,
          execCountBeforeSend,
          "Unrecoverable session must never invoke harness again",
        );

        for (const sid of [
          inheritWithSameReq.session.sessionId,
          stepwiseCreated.session.sessionId,
          activeSession.session.sessionId,
          unrecInvoke.session.sessionId,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: isolatedEnv,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }
      });
    },
  );

  void it(
    "guards concurrent Promise.all sendTurn, failResume unrecoverable continuation, dirty probe worktree preservation, hub-to-invalid-hub replay, and pre-connect SDK argument validation",
    { timeout: 60_000 },
    async (t) => {
      // 1. Pre-connect SDK invalid_argument validation with zero filesystem side effects.
      const argRoot = mkdtempSync(path.join(tmpdir(), "star-args-"));
      const argSockDir = mkdtempSync(path.join(tmpdir(), "star-a-"));
      t.after(() => {
        rmSync(argRoot, { recursive: true, force: true });
        rmSync(argSockDir, { recursive: true, force: true });
      });
      const untouchedState = path.join(argRoot, "state");
      const untouchedSock = path.join(argSockDir, "a.sock");
      const argSdk = createStarClientFromSubpath({
        stateDir: untouchedState,
        socketPath: untouchedSock,
        cwd: argRoot,
      });

      for (const badCall of [
        () =>
          argSdk.createSession({
            harness: "",
            model: "m",
            workspace: "inherit",
          }),
        () =>
          argSdk.createSession({
            harness: "mcode",
            model: "",
            workspace: "inherit",
          }),
        () =>
          argSdk.createSession({
            harness: "mcode",
            model: "m",
            effort: "",
            workspace: "inherit",
          }),
        () =>
          argSdk.createSession({
            harness: "mcode",
            model: "m",
            workspace: "bogus" as unknown as "inherit",
          }),
        () =>
          argSdk.createSession({
            harness: "mcode",
            model: "m",
            workspace: "inherit",
            cwd: "   ",
          }),
        () =>
          argSdk.createSession({
            harness: "mcode",
            model: "m",
            workspace: "inherit",
            requestId: " ",
          }),
        () => argSdk.sendTurn({ sessionId: "..", prompt: "hi" }),
        () => argSdk.sendTurn({ sessionId: "ses_1", prompt: "" }),
        () =>
          argSdk.invoke({
            harness: "mcode",
            model: "m",
            workspace: "inherit",
            prompt: "",
          }),
      ]) {
        await assert.rejects(
          badCall,
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
      }
      assert.equal(existsSync(untouchedState), false);
      assert.equal(existsSync(untouchedSock), false);

      // 2. Concurrent Promise.all sendTurn, failResume -> CONTEXT_UNRECOVERABLE, and hub->invalid-hub replay.
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
            STAR_HUB_INGEST_TOKEN: "tok-dispatch-hub",
          },
        },
        async (envCtx) => {
          const sessionsFile = path.join(
            envCtx.rootDir,
            "sessions-dispatch.json",
          );
          const turnExecLogPath = path.join(
            envCtx.rootDir,
            "exec-dispatch.jsonl",
          );
          const concurrentGate = path.join(envCtx.rootDir, "conc.gate");

          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            sessionsFile,
            turnExecLogPath,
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
                matchPrompt: "turn1-ok",
                resultText: "T1_OK",
              },
              {
                matchPrompt: "concurrent-turn",
                waitForFileBeforeTurnComplete: concurrentGate,
                resultText: "CONCURRENT_DONE",
              },
            ],
          });

          const sdk = createStarClientFromSubpath({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });

          const ses = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            requestId: "req-hub-orig-create",
          });
          assert.equal(ses.session.archiveMode, "hub");
          assert.equal(ses.session.archiveHubUrl, "http://127.0.0.1:4310");

          // Concurrent Promise.all sendTurn with distinct requestIds: strictly 1 succeeds, 1 rejects 409 ACTIVE_TURN_RUNNING.
          const [rA, rB] = await Promise.allSettled([
            sdk.sendTurn({
              sessionId: ses.session.sessionId,
              prompt: "concurrent-turn",
              requestId: "req-conc-a",
            }),
            sdk.sendTurn({
              sessionId: ses.session.sessionId,
              prompt: "concurrent-turn",
              requestId: "req-conc-b",
            }),
          ]);
          const fulfilled = [rA, rB].filter((r) => r.status === "fulfilled");
          const rejected = [rA, rB].filter((r) => r.status === "rejected");
          assert.equal(fulfilled.length, 1);
          assert.equal(rejected.length, 1);
          assert.ok(
            isStarClientError(rejected[0]!.reason) &&
              rejected[0]!.reason.category === "state_conflict" &&
              rejected[0]!.reason.code === "ACTIVE_TURN_RUNNING",
          );

          writeFileSync(concurrentGate, "go\n", "utf8");
          const winningTurnId = fulfilled[0]!.value.turn.turnId;
          for (let i = 0; i < 60; i += 1) {
            const st = await sdk.getTurnStatus({ turnId: winningTurnId });
            if (st.turn.status === "completed") break;
            await new Promise((r) => setTimeout(r, 25));
          }

          // Restart daemon so Turn 2 performs a cold resume, then fail native session resume (`failResume: true`)
          // -> Turn 3 MUST reject CONTEXT_UNRECOVERABLE without creating a second native session!
          await envCtx.stopDaemonGracefully();
          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            sessionsFile,
            failResume: true,
            turnExecLogPath,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
          });

          const turn2 = await sdk.sendTurn({
            sessionId: ses.session.sessionId,
            prompt: "turn2-fail-resume",
          });
          let t2Status = turn2.turn.status;
          for (let i = 0; i < 60; i += 1) {
            const st = await sdk.getTurnStatus({ turnId: turn2.turn.turnId });
            t2Status = st.turn.status;
            if (t2Status === "failed") break;
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.equal(t2Status, "failed");

          // Restore normal harness config; Turn 3 must STILL be refused because nativeContextRecoverable became false!
          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            sessionsFile,
            turnExecLogPath,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
          });
          await assert.rejects(
            () =>
              sdk.sendTurn({
                sessionId: ses.session.sessionId,
                prompt: "turn3-must-not-start-fresh-native",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "CONTEXT_UNRECOVERABLE",
          );
          assert.equal(readdirSync(`${sessionsFile}.d`).length, 1);

          // Restart daemon with an INVALID STAR_HUB_INGEST_URL:
          // (a) existing requestId STILL recovers original hub archiveMode & archiveHubUrl;
          // (b) genuine new request fails cleanly with config_conflict (`INVALID_HUB_URL`).
          await envCtx.stopDaemonGracefully();
          const invalidHubEnv = {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: "not-a-valid-url",
          };
          const invalidHubSdk = createStarClientFromSubpath({
            env: invalidHubEnv,
            cwd: envCtx.repoDir,
          });
          const replayAfterInvalidHub = await invalidHubSdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            requestId: "req-hub-orig-create",
          });
          assert.equal(replayAfterInvalidHub.reused, true);
          assert.equal(
            replayAfterInvalidHub.session.sessionId,
            ses.session.sessionId,
          );
          assert.equal(replayAfterInvalidHub.session.archiveMode, "hub");
          assert.equal(
            replayAfterInvalidHub.session.archiveHubUrl,
            "http://127.0.0.1:4310",
          );

          await assert.rejects(
            () =>
              invalidHubSdk.invoke({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: "turn1-ok",
                requestId: "req-brand-new-invalid-hub",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "config_conflict" &&
              err.code === "INVALID_HUB_URL",
          );

          const closed = await runSourceCliCommand({
            args: ["close", ses.session.sessionId],
            cwd: envCtx.repoDir,
            env: invalidHubEnv,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        },
      );

      // 3. Artifact protection on failed `invoke --workspace worktree`:
      //    if probe leaves an untracked file inside the freshly created worktree before failing,
      //    cleanup MUST retain the dirty worktree and its artifact instead of deleting it!
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const worktreesDir = path.join(envCtx.rootDir, "worktrees-dirty");
        const isolatedEnv = {
          ...envCtx.env,
          STAR_WORKTREES_DIR: worktreesDir,
        };
        const mcodePath = path.join(envCtx.binDir, "mcode");
        writeFileSync(
          mcodePath,
          `#!${process.execPath}
import { writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentInfo: { name: "mcode", version: "0.8.8" }, agentCapabilities: {}, authMethods: [] },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    if (msg.params?.cwd && String(msg.params.cwd).startsWith(${JSON.stringify(worktreesDir)})) {
      writeFileSync(path.join(msg.params.cwd, "probe-artifact.txt"), "precious\\n", "utf8");
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32603, message: "probe failed after writing file" },
    }) + "\\n");
  }
});
`,
          "utf8",
        );
        chmodSync(mcodePath, 0o755);

        const sdk = createStarClientFromSubpath({
          env: isolatedEnv,
          cwd: envCtx.repoDir,
        });
        await assert.rejects(
          () =>
            sdk.invoke({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "worktree",
              cwd: envCtx.repoDir,
              prompt: "dirty-probe-fail",
            }),
          (err: unknown) =>
            isStarClientError(err) && err.code === "HARNESS_PROTOCOL_ERROR",
        );

        assert.deepStrictEqual(
          (await sdk.listSessions({ allRepos: true, includeClosed: true }))
            .items,
          [],
        );
        const repoBuckets = listManagedRepoBuckets(worktreesDir);
        assert.equal(repoBuckets.length, 1);
        const wtDirs = readdirSync(path.join(worktreesDir, repoBuckets[0]!));
        assert.equal(wtDirs.length, 1);
        const retainedArtifact = path.join(
          worktreesDir,
          repoBuckets[0]!,
          wtDirs[0]!,
          "probe-artifact.txt",
        );
        assert.equal(readFileSync(retainedArtifact, "utf8"), "precious\n");
      });
    },
  );
});
