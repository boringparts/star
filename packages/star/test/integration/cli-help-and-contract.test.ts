import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseJsonStdout<T>(stdout: string): {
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

function parseJsonStderr<T>(stderr: string): {
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(stderr) as {
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

async function waitForValue<T>(
  fn: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for condition`,
  );
}

void describe("star CLI help, structured schema contracts, and runtime behavior parity", () => {
  void it(
    "projects wait variadic placeholder, mode defaults, and exit/status parity accurately",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const helpRes = await runSourceCliCommand({
          args: ["wait", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(helpRes.exitCode, 0);
        assert.equal(helpRes.stdout.includes("<id...>"), true);
        assert.equal(helpRes.stdout.includes("<id......>"), false);
        assert.equal(
          helpRes.stdout.includes("[--all] (default: false)"),
          false,
        );
        assert.match(
          helpRes.stdout,
          /default.*neither --all nor --any|when neither --all nor --any/iu,
        );
        assert.match(helpRes.stdout, /NO_TURNS_IN_SESSION|no turns/iu);
        assert.match(helpRes.stdout, /unknown/iu);
        assert.match(helpRes.stdout, /Examples/u);

        const inputSchemaRes = await runSourceCliCommand({
          args: ["wait", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(inputSchemaRes.exitCode, 0);
        const inputDoc = JSON.parse(inputSchemaRes.stdout) as {
          readonly input: {
            readonly inputSchema: {
              readonly properties: {
                readonly all: { readonly default?: unknown };
                readonly any: { readonly default?: unknown };
              };
            };
          };
        };
        assert.equal(
          inputDoc.input.inputSchema.properties.all.default,
          undefined,
        );
        assert.equal(
          inputDoc.input.inputSchema.properties.any.default,
          undefined,
        );

        const summarySchemaRes = await runSourceCliCommand({
          args: ["wait", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(summarySchemaRes.exitCode, 0);
        const summaryDoc = JSON.parse(summarySchemaRes.stdout) as {
          readonly examples: readonly { readonly shell: string }[];
        };
        assert.ok(summaryDoc.examples.length >= 1);

        envCtx.writeFakeConfig({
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
              matchPrompt: "fail-wait-check",
              failTurn: {
                rpcCode: 500,
                message: "simulated turn failure",
                nativeContextRecoverable: true,
              },
            },
            {
              matchPrompt: "ok-wait-check",
              resultText: "done",
            },
            {
              matchPrompt: "orphan-wait-check",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        // Empty session wait fails with conflict NO_TURNS_IN_SESSION.
        const emptySes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptySes.exitCode, 0, emptySes.stderr);
        const emptySesId = parseJsonStdout<{ readonly sessionId: string }>(
          emptySes.stdout,
        ).data.sessionId;
        const emptyWait = await runSourceCliCommand({
          args: ["wait", emptySesId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyWait.exitCode, 1);
        assert.equal(
          parseJsonStderr<{ readonly code: string }>(emptyWait.stderr).data
            .code,
          "NO_TURNS_IN_SESSION",
        );

        // Failed turn still settles `wait` with exit code 0, requiring caller to inspect `turns[].status`.
        const failedSend = await runSourceCliCommand({
          args: ["send", emptySesId, "-p", "fail-wait-check", "--detach"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(failedSend.exitCode, 0, failedSend.stderr);
        const failedTurnId = parseJsonStdout<{ readonly turnId: string }>(
          failedSend.stdout,
        ).data.turnId;

        const waitFailed = await runSourceCliCommand({
          args: ["wait", failedTurnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitFailed.exitCode, 0, waitFailed.stderr);
        const waitFailedPayload = parseJsonStdout<{
          readonly satisfied: boolean;
          readonly mode: string;
          readonly turns: readonly {
            readonly turnId: string;
            readonly status: string;
          }[];
        }>(waitFailed.stdout);
        assert.equal(waitFailedPayload.variant, "waited");
        assert.equal(waitFailedPayload.data.satisfied, true);
        assert.equal(waitFailedPayload.data.mode, "all");
        assert.equal(waitFailedPayload.data.turns[0]?.status, "failed");

        // Second turn in same session; wait <sessionId> resolves to latest turn and defaults to `all`, while `--any` sets `mode: "any"`.
        const okSend = await runSourceCliCommand({
          args: ["send", emptySesId, "-p", "ok-wait-check", "--detach"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(okSend.exitCode, 0, okSend.stderr);
        const okTurnId = parseJsonStdout<{ readonly turnId: string }>(
          okSend.stdout,
        ).data.turnId;

        const defaultModeWait = await runSourceCliCommand({
          args: ["wait", emptySesId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(defaultModeWait.exitCode, 0, defaultModeWait.stderr);
        const defaultModeData = parseJsonStdout<{
          readonly mode: string;
          readonly turns: readonly {
            readonly turnId: string;
            readonly status: string;
          }[];
        }>(defaultModeWait.stdout).data;
        assert.equal(defaultModeData.mode, "all");
        assert.equal(defaultModeData.turns[0]?.turnId, okTurnId);
        assert.equal(defaultModeData.turns[0]?.status, "completed");

        const anyModeWait = await runSourceCliCommand({
          args: ["wait", "--any", failedTurnId, okTurnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(anyModeWait.exitCode, 0, anyModeWait.stderr);
        assert.equal(
          parseJsonStdout<{ readonly mode: string }>(anyModeWait.stdout).data
            .mode,
          "any",
        );

        await runSourceCliCommand({
          args: ["close", emptySesId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Unknown turn exits 1 (unsettled / blockedByUnknown) until worker stops.
        const orphanInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "orphan-wait-check",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(orphanInvoke.exitCode, 0, orphanInvoke.stderr);
        const orphanData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(orphanInvoke.stdout).data;
        const orphanPid = await waitForValue(async () => {
          const diag = await envCtx.readDiagnostics();
          return diag?.workerPool.managedProcesses[0]?.pid;
        });

        try {
          await envCtx.killDaemonForcefully();

          const waitUnknown = await runSourceCliCommand({
            args: ["wait", orphanData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            waitTimeoutMs: 2000,
          });
          assert.equal(waitUnknown.exitCode, 1);
          const waitUnknownErr = parseJsonStderr<{
            readonly satisfied: boolean;
            readonly blockedByUnknown: boolean;
            readonly unknownTurnIds: readonly string[];
          }>(waitUnknown.stderr);
          assert.equal(waitUnknownErr.variant, "unsettled");
          assert.equal(waitUnknownErr.data.satisfied, false);
          assert.equal(waitUnknownErr.data.blockedByUnknown, true);
          assert.deepStrictEqual(waitUnknownErr.data.unknownTurnIds, [
            orphanData.turnId,
          ]);
        } finally {
          try {
            process.kill(-orphanPid, "SIGKILL");
          } catch {
            try {
              process.kill(orphanPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
          await waitForValue(() => {
            try {
              process.kill(orphanPid, 0);
              return undefined;
            } catch {
              return true;
            }
          });
          await runSourceCliCommand({
            args: ["close", orphanData.sessionId, "--force"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
        }
      });
    },
  );

  void it(
    "projects doctor active default refresh=true vs passive --no-refresh in help, schema, and cold invocations",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const helpRes = await runSourceCliCommand({
          args: ["doctor", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(helpRes.exitCode, 0);
        assert.match(
          helpRes.stdout,
          /--refresh, --no-refresh\] \(default: true\)/u,
        );
        assert.match(helpRes.stdout, /--no-refresh.*passive/iu);
        assert.match(helpRes.stdout, /starts?.*daemon/iu);

        const inputRes = await runSourceCliCommand({
          args: ["doctor", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(inputRes.exitCode, 0);
        const inputDoc = JSON.parse(inputRes.stdout) as {
          readonly input: {
            readonly inputSchema: {
              readonly properties: {
                readonly refresh: { readonly default?: unknown };
              };
            };
            readonly outputSchema: {
              readonly properties: {
                readonly refresh: { readonly default?: unknown };
              };
            };
          };
        };
        assert.equal(
          inputDoc.input.inputSchema.properties.refresh.default,
          true,
        );
        assert.equal(
          inputDoc.input.outputSchema.properties.refresh.default,
          true,
        );

        // Cold untouched stateDir: `doctor --no-refresh` stays strictly passive; default `doctor` starts daemon and probes.
        const coldStateDir = path.join(envCtx.rootDir, "cold-doctor-state");
        const coldSockDir = mkdtempSync(path.join(tmpdir(), "cdc-"));
        const coldSocketPath = path.join(coldSockDir, "d.sock");
        const coldEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: coldStateDir,
          STAR_SOCKET_PATH: coldSocketPath,
        };
        try {
          const passiveCold = await runSourceCliCommand({
            args: ["doctor", "--no-refresh"],
            cwd: envCtx.repoDir,
            env: coldEnv,
          });
          assert.equal(passiveCold.exitCode, 0, passiveCold.stderr);
          const passiveData = parseJsonStdout<{
            readonly daemonRunning: boolean;
            readonly harnessesSummary?: { readonly probeTriggered: boolean };
          }>(passiveCold.stdout).data;
          assert.equal(passiveData.daemonRunning, false);
          assert.equal(passiveData.harnessesSummary?.probeTriggered, false);
          assert.equal(
            existsSync(path.join(coldStateDir, "star.sqlite")),
            false,
          );

          const activeCold = await runSourceCliCommand({
            args: ["doctor"],
            cwd: envCtx.repoDir,
            env: coldEnv,
          });
          assert.equal(activeCold.exitCode, 0, activeCold.stderr);
          const activeData = parseJsonStdout<{
            readonly daemonRunning: boolean;
            readonly harnessesSummary?: { readonly probeTriggered: boolean };
          }>(activeCold.stdout).data;
          assert.equal(activeData.daemonRunning, true);
          assert.equal(activeData.harnessesSummary?.probeTriggered, true);
          assert.equal(
            existsSync(path.join(coldStateDir, "star.sqlite")),
            true,
          );

          const stopCold = await runSourceCliCommand({
            args: ["daemon", "stop"],
            cwd: envCtx.repoDir,
            env: coldEnv,
          });
          assert.equal(stopCold.exitCode, 0, stopCold.stderr);
        } finally {
          rmSync(coldSockDir, { recursive: true, force: true });
        }
      });
    },
  );

  void it(
    "documents root boundaries, dispatch/workspace/idempotency rules, and interrupt/close semantics with runtime parity",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // 1. Root `--help` covers STAR_MANAGED, passive vs auto-start commands, env overrides, and --json.
        const rootHelp = await runSourceCliCommand({
          args: ["--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootHelp.exitCode, 0);
        assert.match(rootHelp.stdout, /STAR_MANAGED/u);
        assert.match(rootHelp.stdout, /daemon status/u);
        assert.match(rootHelp.stdout, /doctor --no-refresh/u);
        assert.match(rootHelp.stdout, /STAR_STATE_DIR/u);
        assert.match(rootHelp.stdout, /--json/u);

        // 2. `create`, `invoke`, `send` help/schema contracts.
        for (const cmd of ["create", "invoke"] as const) {
          const help = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(help.exitCode, 0);
          assert.match(help.stdout, /HEAD/u);
          assert.match(help.stdout, /inherit/u);
          assert.match(help.stdout, /--local-only.*default: false/iu);
          assert.match(help.stdout, /--request-id/u);
          assert.match(help.stdout, /Examples/u);

          const schemaInput = await runSourceCliCommand({
            args: [cmd, "--schema=input"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(schemaInput.exitCode, 0);
          const parsedInput = JSON.parse(schemaInput.stdout) as {
            readonly input: {
              readonly inputSchema: {
                readonly properties: {
                  readonly localOnly: { readonly default?: unknown };
                };
              };
            };
          };
          assert.equal(
            parsedInput.input.inputSchema.properties.localOnly.default,
            false,
          );
        }

        const sendHelp = await runSourceCliCommand({
          args: ["send", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendHelp.exitCode, 0);
        assert.match(sendHelp.stdout, /--detach/u);
        assert.match(sendHelp.stdout, /--request-id/u);
        assert.match(sendHelp.stdout, /completed/u);

        const sendFailures = await runSourceCliCommand({
          args: ["send", "--schema=failures:structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendFailures.exitCode, 0);
        const failuresDoc = JSON.parse(sendFailures.stdout) as {
          readonly failures: Record<string, unknown>;
        };
        assert.ok("managedForbidden" in failuresDoc.failures);

        const interruptHelp = await runSourceCliCommand({
          args: ["interrupt", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(interruptHelp.exitCode, 0);
        assert.match(interruptHelp.stdout, /stopping/u);
        assert.match(interruptHelp.stdout, /star wait|star status/u);

        for (const cmd of ["close", "kill", "gc"] as const) {
          const h = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(h.exitCode, 0);
          assert.match(h.stdout, /refs\/star\/sessions/u);
        }

        // 3. Runtime parity: worktree only checks out committed HEAD, excluding uncommitted files.
        writeFileSync(
          path.join(envCtx.repoDir, "uncommitted.txt"),
          "not-committed\n",
          "utf8",
        );
        const uncommSubdir = path.join(envCtx.repoDir, "uncommitted-sub");
        mkdirSync(uncommSubdir, { recursive: true });

        const missingSubdirCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--cwd",
            uncommSubdir,
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingSubdirCreate.exitCode, 1);
        assert.equal(
          parseJsonStderr<{ readonly code: string }>(missingSubdirCreate.stderr)
            .data.code,
          "INVALID_CWD",
        );

        const wtCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--request-id",
            "req-wt-create-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(wtCreate.exitCode, 0, wtCreate.stderr);
        const wtCreatedData = parseJsonStdout<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly workspace: { readonly worktreePath?: string };
        }>(wtCreate.stdout).data;
        assert.equal(wtCreatedData.archiveMode, "local_only");
        assert.ok(wtCreatedData.workspace.worktreePath !== undefined);
        assert.equal(
          existsSync(
            path.join(wtCreatedData.workspace.worktreePath, "uncommitted.txt"),
          ),
          false,
        );

        // Changing setup default Hub later does not change existing session's archive destination.
        const setupRes = await runSourceCliCommand({
          args: [
            "setup",
            "--hub-url",
            "http://127.0.0.1:4399",
            "--token-stdin",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: "tok_setup_parity\n",
        });
        assert.equal(setupRes.exitCode, 0, setupRes.stderr);

        const wtStatusAfterSetup = await runSourceCliCommand({
          args: ["status", wtCreatedData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(wtStatusAfterSetup.exitCode, 0, wtStatusAfterSetup.stderr);
        assert.equal(
          parseJsonStdout<{
            readonly session: { readonly archiveMode: string };
          }>(wtStatusAfterSetup.stdout).data.session.archiveMode,
          "local_only",
        );

        // STAR_HUB_READ_TOKEN conflict rejected unless --local-only is passed.
        const conflictCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: {
            ...envCtx.env,
            STAR_HUB_URL: "http://127.0.0.1:4399",
            STAR_HUB_READ_TOKEN: "tok_read_wrong",
          },
        });
        assert.equal(conflictCreate.exitCode, 1);
        assert.equal(
          parseJsonStderr<{ readonly code: string }>(conflictCreate.stderr).data
            .code,
          "HUB_READ_TOKEN_CANNOT_ARCHIVE",
        );

        const localOverrideCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--local-only",
          ],
          cwd: envCtx.repoDir,
          env: {
            ...envCtx.env,
            STAR_HUB_URL: "http://127.0.0.1:4399",
            STAR_HUB_READ_TOKEN: "tok_read_wrong",
          },
        });
        assert.equal(
          localOverrideCreate.exitCode,
          0,
          localOverrideCreate.stderr,
        );
        const localOverrideId = parseJsonStdout<{ readonly sessionId: string }>(
          localOverrideCreate.stdout,
        ).data.sessionId;
        await runSourceCliCommand({
          args: ["close", localOverrideId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Commit inside worktree and close -> unbranched commit preserved via refs/star/sessions/<sessionId>.
        const wtPath = wtCreatedData.workspace.worktreePath;
        writeFileSync(
          path.join(wtPath, "deliverable.txt"),
          "worktree-commit\n",
          "utf8",
        );
        execFileSync("git", ["add", "deliverable.txt"], { cwd: wtPath });
        execFileSync("git", ["commit", "-q", "-m", "worktree work"], {
          cwd: wtPath,
        });
        const wtClose = await runSourceCliCommand({
          args: ["close", wtCreatedData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(wtClose.exitCode, 0, wtClose.stderr);
        const wtCloseData = parseJsonStdout<{
          readonly worktreeRetained: boolean;
          readonly preservedGitRef?: string;
        }>(wtClose.stdout).data;
        assert.equal(wtCloseData.worktreeRetained, false);
        assert.equal(
          wtCloseData.preservedGitRef,
          `refs/star/sessions/${wtCreatedData.sessionId}`,
        );

        // Run gc, then replay create with original --request-id -> still replays (reused: true); mismatched args -> IDEMPOTENCY_CONFLICT.
        await runSourceCliCommand({
          args: ["gc"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const replayCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "--request-id",
            "req-wt-create-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(replayCreate.exitCode, 0, replayCreate.stderr);
        const replayData = parseJsonStdout<{
          readonly sessionId: string;
          readonly reused: boolean;
        }>(replayCreate.stdout).data;
        assert.equal(replayData.sessionId, wtCreatedData.sessionId);
        assert.equal(replayData.reused, true);

        const conflictReqId = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--request-id",
            "req-wt-create-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(conflictReqId.exitCode, 1);
        assert.equal(
          parseJsonStderr<{ readonly code: string }>(conflictReqId.stderr).data
            .code,
          "IDEMPOTENCY_CONFLICT",
        );

        // Interrupt acceptance (`stopping`) vs settlement, and dirty worktree retention.
        const slowStarted = path.join(envCtx.rootDir, "interrupt-slow.started");
        const slowRelease = path.join(envCtx.rootDir, "interrupt-slow.gate");
        envCtx.writeFakeConfig({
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
              matchPrompt: "slow-interrupt-test",
              turnStartedFile: slowStarted,
              ignoreInterrupt: true,
              waitForFileBeforeTurnComplete: slowRelease,
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "working..." },
                },
              ],
              resultText: "released",
            },
          ],
        });
        await runSourceCliCommand({
          args: ["setup", "--no-hub"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        const slowInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "slow-interrupt-test",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(slowInv.exitCode, 0, slowInv.stderr);
        const slowData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly workspace: { readonly worktreePath?: string };
        }>(slowInv.stdout).data;

        // Wait until worker starts running so interrupt enters `stopping` without settling yet.
        await waitForValue(async () =>
          existsSync(slowStarted) ? true : undefined,
        );

        const intRes = await runSourceCliCommand({
          args: ["interrupt", slowData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(intRes.exitCode, 0, intRes.stderr);
        assert.equal(
          parseJsonStdout<{ readonly status: string }>(intRes.stdout).data
            .status,
          "stopping",
        );

        // Non-forced close still rejected while `stopping`.
        const closeWhileStopping = await runSourceCliCommand({
          args: ["close", slowData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeWhileStopping.exitCode, 1);

        // Release turn so it settles, write dirty file in worktree, and verify close retains dirty worktree.
        writeFileSync(slowRelease, "go\n", "utf8");
        const waitAfterInt = await runSourceCliCommand({
          args: ["wait", slowData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitAfterInt.exitCode, 0, waitAfterInt.stderr);

        const slowWtPath = slowData.workspace.worktreePath!;
        writeFileSync(path.join(slowWtPath, "dirty.txt"), "keep-me\n", "utf8");
        const dirtyClose = await runSourceCliCommand({
          args: ["close", slowData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(dirtyClose.exitCode, 0, dirtyClose.stderr);
        const dirtyCloseData = parseJsonStdout<{
          readonly worktreeRetained: boolean;
          readonly worktreeRetainedReason?: string;
        }>(dirtyClose.stdout).data;
        assert.equal(dirtyCloseData.worktreeRetained, true);
        assert.equal(dirtyCloseData.worktreeRetainedReason, "dirty_workspace");

        // Cleanup uncommitted files in repoDir before finishing.
        rmSync(path.join(envCtx.repoDir, "uncommitted.txt"), { force: true });
        rmSync(uncommSubdir, { recursive: true, force: true });
      });
    },
  );

  void it(
    "documents export, setup, query, and daemon contracts with runtime parity",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // 1. Export `--help` and `--schema` contract checks.
        const exportHelp = await runSourceCliCommand({
          args: ["export", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(exportHelp.exitCode, 0);
        assert.match(exportHelp.stdout, /--strict.*default: false/iu);
        assert.match(exportHelp.stdout, /Examples/u);
        assert.match(exportHelp.stdout, /transcript\.jsonl/u);
        assert.match(exportHelp.stdout, /attachments\//u);
        assert.match(exportHelp.stdout, /symlink/iu);
        assert.match(
          exportHelp.stdout,
          /external_reference|external reference/iu,
        );
        assert.match(exportHelp.stdout, /Hub/u);

        const exportSchema = await runSourceCliCommand({
          args: ["export", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(exportSchema.exitCode, 0);
        const exportInputDoc = JSON.parse(exportSchema.stdout) as {
          readonly input: {
            readonly inputSchema: {
              readonly properties: {
                readonly strict: { readonly default?: unknown };
              };
            };
          };
        };
        assert.equal(
          exportInputDoc.input.inputSchema.properties.strict.default,
          false,
        );

        // 2. Setup & daemon & query commands `--help` / `--schema` checks (including leak guards).
        const setupHelp = await runSourceCliCommand({
          args: ["setup", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(setupHelp.exitCode, 0);
        assert.match(setupHelp.stdout, /Examples/u);
        assert.match(setupHelp.stdout, /--no-hub/u);
        assert.match(setupHelp.stdout, /--apply/u);
        assert.doesNotMatch(setupHelp.stdout, /--from-env/u);

        for (const cmd of ["models", "quota"] as const) {
          const schemaDoc = JSON.parse(
            (
              await runSourceCliCommand({
                args: [cmd, "--schema=input"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              })
            ).stdout,
          ) as {
            readonly input: {
              readonly inputSchema: {
                readonly properties: {
                  readonly refresh: { readonly default?: unknown };
                };
              };
            };
          };
          assert.equal(
            schemaDoc.input.inputSchema.properties.refresh.default,
            false,
          );
        }

        const quotaHelp = await runSourceCliCommand({
          args: ["quota", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaHelp.exitCode, 0);
        assert.match(quotaHelp.stdout, /--refresh.*default: false/iu);
        assert.match(quotaHelp.stdout, /Notes/u);

        for (const cmd of ["models", "status", "list", "logs"] as const) {
          const h = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(h.exitCode, 0);
          assert.match(h.stdout, /Notes/u);
        }

        for (const cmd of [
          "transcript",
          "entry",
          "attachment",
          "ledger",
        ] as const) {
          const h = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(h.exitCode, 0);
          assert.match(h.stdout, /Notes/u);
          assert.doesNotMatch(h.stdout, /(sqlite|daemon|hono|ipc|outbox)/iu);
        }

        const daemonStopHelp = await runSourceCliCommand({
          args: ["daemon", "stop", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(daemonStopHelp.exitCode, 0);
        assert.doesNotMatch(daemonStopHelp.stdout, /--force/u);
        assert.match(daemonStopHelp.stdout, /Notes/u);

        for (const sub of ["status", "start", "restart"] as const) {
          const h = await runSourceCliCommand({
            args: ["daemon", sub, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(h.exitCode, 0);
          assert.match(h.stdout, /Notes/u);
          assert.doesNotMatch(h.stdout, /(healthz|realpath)/iu);
        }

        // 3. Runtime parity: setup --no-hub and setup --apply remain passive without starting daemon.
        const coldNoHub = await runSourceCliCommand({
          args: ["setup", "--no-hub"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldNoHub.exitCode, 0, coldNoHub.stderr);
        const coldApply = await runSourceCliCommand({
          args: ["setup", "--apply"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldApply.exitCode, 0, coldApply.stderr);
        assert.equal(
          parseJsonStdout<{ readonly appliedToDaemon: boolean }>(
            coldApply.stdout,
          ).data.appliedToDaemon,
          false,
        );
        const daemonPassiveCheck = await runSourceCliCommand({
          args: ["daemon", "status"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(daemonPassiveCheck.exitCode, 0, daemonPassiveCheck.stderr);
        assert.equal(
          parseJsonStdout<{ readonly running: boolean }>(
            daemonPassiveCheck.stdout,
          ).data.running,
          false,
        );

        // 4. Runtime parity: empty 0-record session export succeeds (including with --strict), replaces only transcript.jsonl & attachments/, preserves sibling files, rejects symlinks.
        const emptyCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyCreate.exitCode, 0, emptyCreate.stderr);
        const emptySessionId = parseJsonStdout<{ readonly sessionId: string }>(
          emptyCreate.stdout,
        ).data.sessionId;

        const exportDir = mkdtempSync(
          path.join(tmpdir(), "star-export-parity-"),
        );
        try {
          writeFileSync(
            path.join(exportDir, "keep-unrelated.txt"),
            "preserve-me\n",
            "utf8",
          );
          writeFileSync(
            path.join(exportDir, "transcript.jsonl"),
            "stale\n",
            "utf8",
          );
          mkdirSync(path.join(exportDir, "attachments"), { recursive: true });
          writeFileSync(
            path.join(exportDir, "attachments", "stale.bin"),
            "old-bytes",
            "utf8",
          );

          const emptyStrictExport = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              emptySessionId,
              "--out",
              exportDir,
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(emptyStrictExport.exitCode, 0, emptyStrictExport.stderr);
          const exportData = parseJsonStdout<{
            readonly recordsCount: number;
            readonly gapsCount: number;
            readonly complete: boolean;
            readonly externalReferencesCount: number;
          }>(emptyStrictExport.stdout).data;
          assert.equal(exportData.recordsCount, 0);
          assert.equal(exportData.gapsCount, 0);
          assert.equal(exportData.complete, true);
          assert.equal(exportData.externalReferencesCount, 0);

          assert.equal(
            readFileSync(path.join(exportDir, "keep-unrelated.txt"), "utf8"),
            "preserve-me\n",
          );
          assert.equal(
            readFileSync(path.join(exportDir, "transcript.jsonl"), "utf8"),
            "",
          );
          assert.equal(
            existsSync(path.join(exportDir, "attachments", "stale.bin")),
            false,
          );

          // Symlink inside --out is rejected without mutating existing files.
          const symlinkOutside = path.join(exportDir, "keep-unrelated.txt");
          const symlinkOut = path.join(envCtx.rootDir, "symlink-out");
          symlinkSync(symlinkOutside, symlinkOut);
          const symlinkReject = await runSourceCliCommand({
            args: ["export", "--session", emptySessionId, "--out", symlinkOut],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(symlinkReject.exitCode, 1);
          assert.equal(
            readFileSync(path.join(exportDir, "keep-unrelated.txt"), "utf8"),
            "preserve-me\n",
          );
        } finally {
          rmSync(exportDir, { recursive: true, force: true });
        }
      });
    },
  );
});
