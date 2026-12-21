import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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

import { z } from "zod";

import {
  packageRoot,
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
        assert.match(helpRes.stdout, /--timeout-ms <ms>/u);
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
                readonly timeoutMs?: { readonly type?: unknown };
              };
              readonly required?: readonly string[];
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
        assert.equal(
          inputDoc.input.inputSchema.properties.timeoutMs?.type,
          "string",
        );
        assert.equal(
          inputDoc.input.inputSchema.required?.includes("timeoutMs") ?? false,
          false,
        );

        // Foreground `invoke` and `send` MUST NOT expose `--timeout-ms` / `timeoutMs`.
        for (const cmd of ["invoke", "send"] as const) {
          const cmdHelp = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cmdHelp.exitCode, 0);
          assert.equal(cmdHelp.stdout.includes("--timeout-ms"), false);

          const cmdSchema = await runSourceCliCommand({
            args: [cmd, "--schema=input"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cmdSchema.exitCode, 0);
          const cmdSchemaDoc = JSON.parse(cmdSchema.stdout) as {
            readonly input: {
              readonly inputSchema: {
                readonly properties: Record<string, unknown>;
              };
            };
          };
          assert.equal(
            "timeoutMs" in cmdSchemaDoc.input.inputSchema.properties,
            false,
          );
        }

        for (const rejectedCmdArgs of [
          [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "hi",
            "--timeout-ms",
            "100",
          ],
          ["send", "ses_dummy", "-p", "hi", "--timeout-ms", "100"],
          ["wait", "ses_dummy", "--timeout-ms", "0"],
          ["wait", "ses_dummy", "--timeout-ms=-1"],
          ["wait", "ses_dummy", "--timeout-ms", "abc"],
          ["wait", "ses_dummy", "--timeout-ms", "1.5"],
          ["wait", "ses_dummy", "--timeout-ms", "01"],
          ["wait", "ses_dummy", "--timeout-ms", "9007199254740992"],
          ["wait", "ses_dummy", "--timeout-ms", ""],
          ["wait", "ses_dummy", "--timeout-ms", "10ms"],
          ["wait", "ses_dummy", "--timeout-ms", "0", "--output", "text"],
        ]) {
          const badTimeoutRes = await runSourceCliCommand({
            args: rejectedCmdArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            badTimeoutRes.exitCode,
            2,
            `Expected usageFailure exit 2 for ${JSON.stringify(rejectedCmdArgs)}, got ${String(badTimeoutRes.exitCode)}: ${badTimeoutRes.stderr}`,
          );
          assert.equal(badTimeoutRes.stdout, "");
          const usageDoc = JSON.parse(badTimeoutRes.stderr) as {
            readonly schemaVersion: string;
            readonly kind: string;
          };
          assert.equal(usageDoc.schemaVersion, "3");
          assert.equal(usageDoc.kind, "usageFailure");
        }
        assert.equal(
          existsSync(path.join(envCtx.stateDir, "star.sqlite")),
          false,
        );

        const summarySchemaRes = await runSourceCliCommand({
          args: ["wait", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(summarySchemaRes.exitCode, 0);
        const summaryDoc = JSON.parse(summarySchemaRes.stdout) as {
          readonly schemaVersion: string;
          readonly outputs: {
            readonly default: string;
            readonly modes: Record<string, unknown>;
          };
          readonly examples: readonly {
            readonly argv: readonly string[];
            readonly outputMode?: string;
          }[];
        };
        assert.equal(summaryDoc.schemaVersion, "7");
        assert.equal(summaryDoc.outputs.default, "structured");
        assert.deepStrictEqual(
          Object.keys(summaryDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );
        assert.ok(summaryDoc.examples.length >= 1);
        for (const ex of summaryDoc.examples) {
          assert.equal("shell" in ex, false);
          assert.equal(ex.argv[0], "wait");
          assert.notEqual(ex.argv[0], "star");
        }
        assert.ok(
          summaryDoc.examples.some(
            (ex) =>
              ex.argv.includes("ses_example") &&
              ex.argv.includes("trn_example"),
          ),
        );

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

          const statusUnknown = await runSourceCliCommand({
            args: ["status", orphanData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusUnknown.exitCode, 0, statusUnknown.stderr);
          const statusUnknownData = parseJsonStdout<{
            readonly turn: { readonly status: string };
            readonly unknownReason?: string;
          }>(statusUnknown.stdout).data;
          assert.equal(statusUnknownData.turn.status, "unknown");
          assert.equal(statusUnknownData.unknownReason, "daemon_restarted");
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
          // Re-checking `status` after worker exit settles `unknown` -> `lost`, unblocking non-forced `close`.
          const statusAfterExit = await runSourceCliCommand({
            args: ["status", orphanData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusAfterExit.exitCode, 0, statusAfterExit.stderr);
          assert.equal(
            parseJsonStdout<{ readonly turn: { readonly status: string } }>(
              statusAfterExit.stdout,
            ).data.turn.status,
            "lost",
          );
          const closeResolved = await runSourceCliCommand({
            args: ["close", orphanData.sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closeResolved.exitCode, 0, closeResolved.stderr);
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

        // Verify `models --harness` is projected in help and input schema, and rejects empty `--harness ""` with usageFailure (exit 2).
        const modelsHelp = await runSourceCliCommand({
          args: ["models", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(modelsHelp.exitCode, 0, modelsHelp.stderr);
        assert.match(modelsHelp.stdout, /--harness/u);

        const modelsInputSchema = await runSourceCliCommand({
          args: ["models", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(modelsInputSchema.exitCode, 0, modelsInputSchema.stderr);
        const modelsInputDoc = z
          .object({
            input: z.object({
              inputSchema: z.object({
                properties: z.object({
                  harness: z.object({ type: z.string() }),
                }),
              }),
            }),
          })
          .parse(JSON.parse(modelsInputSchema.stdout));
        assert.equal(
          modelsInputDoc.input.inputSchema.properties.harness.type,
          "string",
        );

        const emptyHarnessCli = await runSourceCliCommand({
          args: ["models", "--harness", ""],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyHarnessCli.exitCode, 2);
      });
    },
  );

  void it(
    "documents root boundaries, dispatch/workspace/idempotency rules, and interrupt/close semantics with runtime parity",
    { timeout: 120_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // 1. Root `--help` covers STAR_MANAGED, passive vs auto-start commands, env overrides, and unified output modes (no --json).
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
        assert.match(rootHelp.stdout, /--output structured/u);
        assert.match(rootHelp.stdout, /--output text/u);
        assert.doesNotMatch(rootHelp.stdout, /--json/u);
        assert.doesNotMatch(rootHelp.stdout, /--output=json/u);

        // 1b. Traverse root & nested group `--schema` recursively: every discovery doc is v7, wire:structured describes v3, examples carry argv without `shell` or binary name.
        const visitedCommands: string[] = [];
        const visitDirectory = async (
          dirArgs: readonly string[],
        ): Promise<void> => {
          const dirRes = await runSourceCliCommand({
            args: dirArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(dirRes.exitCode, 0, dirRes.stderr);
          const dirDoc = JSON.parse(dirRes.stdout) as {
            readonly kind: string;
            readonly schemaVersion: string;
            readonly children: readonly {
              readonly command: string;
              readonly kind: "group" | "command";
              readonly nextArgv: readonly string[];
            }[];
          };
          assert.equal(dirDoc.kind, "directory");
          assert.equal(dirDoc.schemaVersion, "7");
          assert.ok(dirDoc.children.length >= 1);

          for (const child of dirDoc.children) {
            if (child.kind === "group") {
              await visitDirectory(child.nextArgv);
              continue;
            }
            visitedCommands.push(child.command);
            const sumRes = await runSourceCliCommand({
              args: child.nextArgv,
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(sumRes.exitCode, 0, sumRes.stderr);
            const sumDoc = JSON.parse(sumRes.stdout) as {
              readonly kind: string;
              readonly schemaVersion: string;
              readonly outputs: {
                readonly default: string;
                readonly modes: Record<
                  string,
                  { readonly format: string; readonly delivery: string }
                >;
              };
              readonly examples: readonly {
                readonly argv: readonly string[];
                readonly outputMode?: string;
              }[];
              readonly next: readonly {
                readonly target: string;
                readonly argv: readonly string[];
              }[];
            };
            assert.equal(sumDoc.kind, "summary");
            assert.equal(sumDoc.schemaVersion, "7");
            assert.equal(sumDoc.outputs.default, "structured");
            assert.deepStrictEqual(
              Object.keys(sumDoc.outputs.modes).toSorted(),
              ["structured", "text"],
            );
            assert.equal(
              sumDoc.next.some((n) => n.target.endsWith(":json")),
              false,
            );
            for (const ex of sumDoc.examples) {
              assert.equal("shell" in ex, false);
              assert.notEqual(ex.argv[0], "star");
              assert.ok(ex.argv.length >= 1);
            }
            if (child.command === "invoke") {
              assert.ok(
                sumDoc.examples.some((ex) =>
                  ex.argv.includes("--prompt=Fix failing unit tests"),
                ),
                "Expected invoke example argv to preserve spaced prompt argument intact",
              );
            }

            for (const nextItem of sumDoc.next) {
              const partRes = await runSourceCliCommand({
                args: nextItem.argv,
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(partRes.exitCode, 0, partRes.stderr);
              const partDoc = JSON.parse(partRes.stdout) as {
                readonly schemaVersion?: string;
                readonly kind?: string;
                readonly wire?: {
                  readonly data?: Record<
                    string,
                    {
                      readonly properties?: {
                        readonly schemaVersion?: { readonly const?: unknown };
                      };
                    }
                  >;
                  readonly failure?: Record<
                    string,
                    {
                      readonly properties?: {
                        readonly schemaVersion?: { readonly const?: unknown };
                      };
                    }
                  >;
                  readonly stream?: {
                    readonly header?: {
                      readonly properties?: {
                        readonly schemaVersion?: { readonly const?: unknown };
                      };
                    };
                    readonly records?: Record<
                      string,
                      {
                        readonly properties?: {
                          readonly kind?: { readonly const?: unknown };
                        };
                      }
                    >;
                    readonly terminal?: {
                      readonly properties?: {
                        readonly kind?: { readonly const?: unknown };
                      };
                    };
                  };
                };
              };
              assert.equal(partDoc.schemaVersion, "7");
              if (nextItem.target === "wire:structured") {
                assert.equal(partDoc.kind, "wire");
                for (const d of Object.values(partDoc.wire?.data ?? {})) {
                  assert.equal(d.properties?.schemaVersion?.const, "3");
                }
                for (const f of Object.values(partDoc.wire?.failure ?? {})) {
                  assert.equal(f.properties?.schemaVersion?.const, "3");
                }
                if (partDoc.wire?.stream !== undefined) {
                  assert.equal(
                    partDoc.wire.stream.header?.properties?.schemaVersion
                      ?.const,
                    "3",
                  );
                  assert.equal(
                    partDoc.wire.stream.terminal?.properties?.kind?.const,
                    "streamSuccess",
                  );
                  for (const rec of Object.values(
                    partDoc.wire.stream.records ?? {},
                  )) {
                    assert.equal(rec.properties?.kind?.const, "record");
                  }
                }
              }
            }
          }
        };
        await visitDirectory(["--schema"]);
        assert.ok(visitedCommands.includes("invoke"));
        assert.ok(visitedCommands.includes("logs"));
        assert.ok(visitedCommands.includes("daemonStatus"));

        // Rejected legacy :json schema target.
        const legacySchemaTarget = await runSourceCliCommand({
          args: ["models", "--schema=success:json"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(legacySchemaTarget.exitCode, 2);
        assert.equal(
          JSON.parse(legacySchemaTarget.stderr).kind,
          "usageFailure",
        );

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
          assert.doesNotMatch(help.stdout, /--local-only/u);
          assert.match(help.stdout, /--request-id/u);
          assert.match(help.stdout, /Examples/u);
          if (cmd === "invoke") {
            assert.match(help.stdout, /Fix failing unit tests/u);
          }

          const schemaInput = await runSourceCliCommand({
            args: [cmd, "--schema=input"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(schemaInput.exitCode, 0);
          const parsedInput = JSON.parse(schemaInput.stdout) as {
            readonly input: {
              readonly inputSchema: {
                readonly properties: Record<string, unknown>;
              };
            };
          };
          assert.equal(
            "localOnly" in parsedInput.input.inputSchema.properties,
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
          if (cmd === "close" || cmd === "kill") {
            assert.doesNotMatch(
              h.stdout,
              /worker is shared|shares a worker|execution is shared/iu,
              `${cmd} --help must not retain obsolete shared-worker wording`,
            );
            const f = await runSourceCliCommand({
              args: [cmd, "--schema=failures:structured"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(f.exitCode, 0);
            assert.doesNotMatch(
              f.stdout,
              /worker is shared|shares a worker|execution is shared/iu,
              `${cmd} --schema=failures:structured must not retain obsolete shared-worker wording`,
            );
          }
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

        // Query-only / legacy Hub env vars do not interfere with unconfigured create;
        // incomplete STAR_HUB_INGEST_URL without STAR_HUB_INGEST_TOKEN is rejected,
        // and removed `--local-only` / `--auth-only` flags fail with usageFailure (exit 2).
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
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4399",
            STAR_HUB_READ_TOKEN: "tok_read_wrong",
          },
        });
        assert.equal(conflictCreate.exitCode, 1);
        const conflictErr = parseJsonStderr<{
          readonly code: string;
          readonly message: string;
        }>(conflictCreate.stderr);
        assert.equal(conflictErr.data.code, "INCOMPLETE_HUB_ENV_PAIR");
        assert.match(conflictErr.data.message, /--token-stdin/u);
        assert.doesNotMatch(conflictErr.data.message, /--local-only/u);

        const removedLocalOnly = await runSourceCliCommand({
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
          env: envCtx.env,
        });
        assert.equal(removedLocalOnly.exitCode, 2);
        assert.equal(
          (JSON.parse(removedLocalOnly.stderr) as { readonly kind: string })
            .kind,
          "usageFailure",
        );

        const removedAuthOnly = await runSourceCliCommand({
          args: [
            "setup",
            "--auth-only",
            "--hub-url",
            "http://127.0.0.1:4399",
            "--token-stdin",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: "tok\n",
        });
        assert.equal(removedAuthOnly.exitCode, 2);
        assert.equal(
          (JSON.parse(removedAuthOnly.stderr) as { readonly kind: string })
            .kind,
          "usageFailure",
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
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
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
          readonly reclamation?: {
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          };
        }>(wtClose.stdout).data;
        assert.equal(wtCloseData.worktreeRetained, false);
        assert.equal(
          wtCloseData.preservedGitRef,
          `refs/star/sessions/${wtCreatedData.sessionId}`,
        );
        assert.equal(
          wtCloseData.reclamation?.preservedGitRef,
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
        assert.match(exportHelp.stdout, /EXPORT_DESTINATION_EXISTS/u);
        assert.doesNotMatch(exportHelp.stdout, /atomically replaces/iu);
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
          "tools",
          "tool",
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
          assert.match(h.stdout, /local node daemon/u);
          assert.doesNotMatch(
            h.stdout,
            /(sqlite|hono|ipc|outbox|config\.json|defaultHubUrl|local node service)/iu,
          );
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

        // 4. Runtime parity: empty 0-record session export succeeds into unrelated-only dir (including with --strict), preserves sibling files, rejects existing export items (EXPORT_DESTINATION_EXISTS), and rejects symlinks.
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
          assert.equal(existsSync(path.join(exportDir, "attachments")), false);

          // Re-exporting into directory that now contains empty transcript.jsonl is rejected with EXPORT_DESTINATION_EXISTS.
          const conflictReExport = await runSourceCliCommand({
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
          assert.equal(conflictReExport.exitCode, 1);
          assert.equal(
            (
              JSON.parse(conflictReExport.stderr) as {
                readonly variant: string;
                readonly data: { readonly code: string };
              }
            ).data.code,
            "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(
            readFileSync(path.join(exportDir, "keep-unrelated.txt"), "utf8"),
            "preserve-me\n",
          );
          assert.equal(
            readFileSync(path.join(exportDir, "transcript.jsonl"), "utf8"),
            "",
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

  void it(
    "aligns logs tail/control-frame help, status enums, interrupt target matching, archive env conflicts, and foreground-to-detach request-id replay",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // 1. `logs --help` reports max 1,000,000 + `turn_unknown`/`lastSeq`, and `--tail 600` executes cleanly.
        const logsHelp = await runSourceCliCommand({
          args: ["logs", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsHelp.exitCode, 0);
        assert.doesNotMatch(logsHelp.stdout, /\bmax\s+500\b/iu);
        assert.match(logsHelp.stdout, /1,000,000/u);
        assert.match(logsHelp.stdout, /turn_unknown/u);
        assert.match(logsHelp.stdout, /lastSeq/u);

        // `transcript --help` points to `star entry` and `star attachment` without leaking internals.
        const transcriptHelp = await runSourceCliCommand({
          args: ["transcript", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(transcriptHelp.exitCode, 0);
        assert.match(transcriptHelp.stdout, /star entry <entryId>/u);
        assert.match(
          transcriptHelp.stdout,
          /star attachment <attachmentId> --out <file>/u,
        );
        assert.doesNotMatch(
          transcriptHelp.stdout,
          /(sqlite|hono|ipc|outbox|config\.json|defaultHubUrl|local node service)/iu,
        );

        // `setup --help` documents `--no-hub` pausing reporting while keeping queued uploads and immutable destinations until resumed.
        const setupHelp = await runSourceCliCommand({
          args: ["setup", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(setupHelp.exitCode, 0);
        assert.match(setupHelp.stdout, /--no-hub/u);
        assert.match(setupHelp.stdout, /pauses reporting/iu);
        assert.match(setupHelp.stdout, /local_only/u);
        assert.match(setupHelp.stdout, /queued archive uploads/iu);
        assert.match(setupHelp.stdout, /retained Hub URL/iu);
        assert.match(setupHelp.stdout, /HUB_SWITCH_BLOCKED/u);

        // 2. `status --help` omits `queued` and matches `--schema=wire:structured` status enum, plus `unknown` resolution docs.
        const statusHelp = await runSourceCliCommand({
          args: ["status", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusHelp.exitCode, 0);
        assert.doesNotMatch(statusHelp.stdout, /\bqueued\b/iu);
        assert.match(statusHelp.stdout, /nativeContextRecoverable/u);
        assert.match(statusHelp.stdout, /unknownReason/u);
        assert.match(statusHelp.stdout, /close <sessionId> --force|star kill/u);

        const statusWireRes = await runSourceCliCommand({
          args: ["status", "--schema=wire:structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusWireRes.exitCode, 0);
        const statusWire = JSON.parse(statusWireRes.stdout) as {
          readonly wire: {
            readonly data: {
              readonly session: {
                readonly properties: {
                  readonly data: {
                    readonly properties: {
                      readonly latestTurn: {
                        readonly properties: {
                          readonly status: { readonly enum: readonly string[] };
                        };
                      };
                    };
                  };
                };
              };
              readonly turn: {
                readonly properties: {
                  readonly data: {
                    readonly properties: {
                      readonly turn: {
                        readonly properties: {
                          readonly status: { readonly enum: readonly string[] };
                        };
                      };
                    };
                  };
                };
              };
            };
          };
        };
        const turnStatusEnum =
          statusWire.wire.data.turn.properties.data.properties.turn.properties
            .status.enum;
        const sessionLatestStatusEnum =
          statusWire.wire.data.session.properties.data.properties.latestTurn
            .properties.status.enum;
        assert.deepStrictEqual(turnStatusEnum, sessionLatestStatusEnum);
        assert.equal(turnStatusEnum.includes("queued"), false);
        for (const statusValue of turnStatusEnum) {
          assert.match(
            statusHelp.stdout,
            new RegExp(`\\b${statusValue}\\b`, "u"),
            `status --help must include wire status '${statusValue}'`,
          );
        }

        // 3. `interrupt --help` and `--schema=input` allow same turnId with `--turn` and document no workspace rollback + context check.
        const interruptHelp = await runSourceCliCommand({
          args: ["interrupt", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(interruptHelp.exitCode, 0);
        assert.doesNotMatch(
          interruptHelp.stdout,
          /rejected when positional|passing a turn ID rejects `--turn`/iu,
        );
        assert.match(interruptHelp.stdout, /TARGET_MISMATCH/u);
        assert.match(interruptHelp.stdout, /roll back/iu);
        assert.match(interruptHelp.stdout, /nativeContextRecoverable/u);

        const interruptInputRes = await runSourceCliCommand({
          args: ["interrupt", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(interruptInputRes.exitCode, 0);
        const interruptInputDoc = JSON.parse(interruptInputRes.stdout) as {
          readonly fields: readonly {
            readonly key: string;
            readonly description: string;
          }[];
          readonly input: {
            readonly inputSchema: {
              readonly properties: {
                readonly turn: { readonly description: string };
              };
            };
          };
        };
        const turnFieldDesc =
          interruptInputDoc.fields.find((f) => f.key === "turn")?.description ??
          "";
        const turnSchemaDesc =
          interruptInputDoc.input.inputSchema.properties.turn.description;
        assert.doesNotMatch(turnFieldDesc, /rejected when positional/iu);
        assert.match(turnFieldDesc, /TARGET_MISMATCH/u);
        assert.doesNotMatch(turnSchemaDesc, /rejected when positional/iu);
        assert.match(turnSchemaDesc, /TARGET_MISMATCH/u);

        // 4. Root, create, invoke, send help document single-hub reporting and conflict degradation.
        const rootHelp = await runSourceCliCommand({
          args: ["--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootHelp.exitCode, 0);
        assert.doesNotMatch(rootHelp.stdout, /Transient Hub overrides/iu);
        assert.doesNotMatch(rootHelp.stdout, /(config\.json|defaultHubUrl)/iu);
        assert.match(rootHelp.stdout, /at most one ingest Hub/iu);
        assert.match(rootHelp.stdout, /archiveNotice/u);
        assert.match(rootHelp.stdout, /STAR_HUB_READ_URL/u);
        assert.doesNotMatch(rootHelp.stdout, /--local-only/u);

        for (const cmd of ["create", "invoke"] as const) {
          const cmdHelp = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cmdHelp.exitCode, 0);
          assert.doesNotMatch(cmdHelp.stdout, /(config\.json|defaultHubUrl)/iu);
          assert.doesNotMatch(cmdHelp.stdout, /--local-only/u);
          assert.match(cmdHelp.stdout, /persisted node configuration/iu);
        }

        const sendHelp = await runSourceCliCommand({
          args: ["send", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendHelp.exitCode, 0);
        assert.match(sendHelp.stdout, /nativeContextRecoverable/u);
        assert.match(sendHelp.stdout, /CONTEXT_UNRECOVERABLE/u);
        assert.match(sendHelp.stdout, /roll back/iu);
        assert.match(sendHelp.stdout, /--detach/u);

        const slowStarted = path.join(envCtx.rootDir, "parity-slow.started");
        const slowRelease = path.join(envCtx.rootDir, "parity-slow.gate");
        const liveStarted = path.join(envCtx.rootDir, "parity-live.started");
        const liveRelease = path.join(envCtx.rootDir, "parity-live.gate");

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
              matchPrompt: "fg-invoke-replay",
              resultText: "invoke-done",
            },
            {
              matchPrompt: "fg-send-replay",
              resultText: "send-done",
            },
            {
              matchPrompt: "fg-send-lost-output",
              turnStartedFile: liveStarted,
              waitForFileBeforeTurnComplete: liveRelease,
              resultText: "live-send-done",
            },
            {
              matchPrompt: "interrupt-partial-work",
              turnStartedFile: slowStarted,
              ignoreInterrupt: true,
              waitForFileBeforeTurnComplete: slowRelease,
              writeFile: {
                relativePath: "partial-work.txt",
                content: "partial-output\n",
              },
              resultText: "partial-done",
            },
            {
              matchPrompt: "unrecoverable-turn",
              failTurn: {
                message: "fatal context loss",
                nativeContextRecoverable: false,
              },
            },
          ],
        });

        // 5. Runtime parity: `logs --tail 600` is accepted (not capped at 500), while `1000001` fails validation.
        const logSessionRes = await runSourceCliCommand({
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
        assert.equal(logSessionRes.exitCode, 0, logSessionRes.stderr);
        const logSessionId = parseJsonStdout<{ readonly sessionId: string }>(
          logSessionRes.stdout,
        ).data.sessionId;

        const logs600 = await runSourceCliCommand({
          args: ["logs", logSessionId, "--tail", "600"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logs600.exitCode, 0, logs600.stderr);

        const logsOverMax = await runSourceCliCommand({
          args: ["logs", logSessionId, "--tail", "1000001"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsOverMax.exitCode, 2);

        await runSourceCliCommand({
          args: ["close", logSessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // 6. Runtime parity: foreground `invoke` (without `--detach`) followed by `--detach` replay with same `--request-id`
        // succeeds even after advancing `HEAD`, while changing `prompt` causes `IDEMPOTENCY_CONFLICT`.
        const fgInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "fg-invoke-replay",
            "--request-id",
            "req-fg-invoke-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(fgInvoke.exitCode, 0, fgInvoke.stderr);
        const fgInvokeData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly reused: boolean;
        }>(fgInvoke.stdout).data;
        assert.equal(fgInvokeData.status, "completed");
        assert.equal(fgInvokeData.reused, false);

        writeFileSync(
          path.join(envCtx.repoDir, "head-advance.txt"),
          "new-head\n",
          "utf8",
        );
        execFileSync("git", ["add", "head-advance.txt"], {
          cwd: envCtx.repoDir,
        });
        execFileSync("git", ["commit", "-q", "-m", "advance HEAD"], {
          cwd: envCtx.repoDir,
        });

        const detachInvokeReplay = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "fg-invoke-replay",
            "--request-id",
            "req-fg-invoke-1",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detachInvokeReplay.exitCode, 0, detachInvokeReplay.stderr);
        const detachInvokeReplayParsed = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly idempotentReplay: boolean;
          readonly reused: boolean;
        }>(detachInvokeReplay.stdout);
        assert.equal(detachInvokeReplayParsed.variant, "accepted");
        assert.equal(
          detachInvokeReplayParsed.data.sessionId,
          fgInvokeData.sessionId,
        );
        assert.equal(detachInvokeReplayParsed.data.turnId, fgInvokeData.turnId);
        assert.equal(detachInvokeReplayParsed.data.status, "completed");
        assert.equal(detachInvokeReplayParsed.data.idempotentReplay, true);
        assert.equal(detachInvokeReplayParsed.data.reused, true);

        const promptConflict = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "fg-invoke-replay-different-prompt",
            "--request-id",
            "req-fg-invoke-1",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(promptConflict.exitCode, 1);
        assert.equal(
          parseJsonStderr<{ readonly code: string }>(promptConflict.stderr).data
            .code,
          "IDEMPOTENCY_CONFLICT",
        );

        // Foreground `send` -> `--detach` replay with same `--request-id` (both completed and lost-stdout in-flight cases).
        const fgSend = await runSourceCliCommand({
          args: [
            "send",
            fgInvokeData.sessionId,
            "-p",
            "fg-send-replay",
            "--request-id",
            "req-fg-send-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(fgSend.exitCode, 0, fgSend.stderr);
        const fgSendData = parseJsonStdout<{
          readonly turnId: string;
          readonly status: string;
        }>(fgSend.stdout).data;
        assert.equal(fgSendData.status, "completed");

        const detachSendReplay = await runSourceCliCommand({
          args: [
            "send",
            fgInvokeData.sessionId,
            "-p",
            "fg-send-replay",
            "--request-id",
            "req-fg-send-1",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detachSendReplay.exitCode, 0, detachSendReplay.stderr);
        const detachSendReplayParsed = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly idempotentReplay: boolean;
          readonly reused: boolean;
        }>(detachSendReplay.stdout);
        assert.equal(detachSendReplayParsed.variant, "accepted");
        assert.equal(
          detachSendReplayParsed.data.sessionId,
          fgInvokeData.sessionId,
        );
        assert.equal(detachSendReplayParsed.data.turnId, fgSendData.turnId);
        assert.equal(detachSendReplayParsed.data.reused, true);
        assert.equal(detachSendReplayParsed.data.idempotentReplay, true);

        // Simulate foreground `send` process dying via SIGKILL before printing receipt -> `--detach` replay recovers running turnId cleanly.
        const cliEntry = path.join(packageRoot, "src", "cli.ts");
        const lostChild = spawn(
          process.execPath,
          [
            "--conditions=source",
            cliEntry,
            "send",
            fgInvokeData.sessionId,
            "-p",
            "fg-send-lost-output",
            "--request-id",
            "req-fg-send-lost-1",
          ],
          {
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let recoveredLiveTurnId: string | undefined;
        try {
          await waitForValue(() =>
            existsSync(liveStarted) ? true : undefined,
          );
          lostChild.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            lostChild.once("close", () => resolve());
          });

          const recoveredLiveSend = await runSourceCliCommand({
            args: [
              "send",
              fgInvokeData.sessionId,
              "-p",
              "fg-send-lost-output",
              "--request-id",
              "req-fg-send-lost-1",
              "--detach",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(recoveredLiveSend.exitCode, 0, recoveredLiveSend.stderr);
          const recoveredParsed = parseJsonStdout<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly status: string;
            readonly reused: boolean;
            readonly idempotentReplay: boolean;
          }>(recoveredLiveSend.stdout);
          assert.equal(recoveredParsed.variant, "accepted");
          assert.equal(recoveredParsed.data.sessionId, fgInvokeData.sessionId);
          assert.equal(recoveredParsed.data.status, "running");
          assert.equal(recoveredParsed.data.reused, true);
          assert.equal(recoveredParsed.data.idempotentReplay, true);
          recoveredLiveTurnId = recoveredParsed.data.turnId;
        } finally {
          writeFileSync(liveRelease, "go\n", "utf8");
          if (recoveredLiveTurnId !== undefined) {
            await runSourceCliCommand({
              args: ["wait", recoveredLiveTurnId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
          }
        }

        // 7. Runtime parity: `interrupt <turnId> --turn <sameTurnId>` succeeds, `--turn <mismatch>` returns `TARGET_MISMATCH`,
        // and interruption does not roll back partial workspace edits.
        const partialInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "interrupt-partial-work",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(partialInvoke.exitCode, 0, partialInvoke.stderr);
        const partialData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly workspace: { readonly worktreePath?: string };
        }>(partialInvoke.stdout).data;

        await waitForValue(() =>
          existsSync(slowStarted) &&
          existsSync(
            path.join(partialData.workspace.worktreePath!, "partial-work.txt"),
          )
            ? true
            : undefined,
        );

        const sameTurnInterrupt = await runSourceCliCommand({
          args: ["interrupt", partialData.turnId, "--turn", partialData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sameTurnInterrupt.exitCode, 0, sameTurnInterrupt.stderr);
        const sameTurnInterruptData = parseJsonStdout<{
          readonly turnId: string;
          readonly status: string;
        }>(sameTurnInterrupt.stdout).data;
        assert.equal(sameTurnInterruptData.turnId, partialData.turnId);
        assert.equal(sameTurnInterruptData.status, "stopping");

        const mismatchTurnInterrupt = await runSourceCliCommand({
          args: [
            "interrupt",
            partialData.turnId,
            "--turn",
            fgInvokeData.turnId,
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(mismatchTurnInterrupt.exitCode, 1);
        const mismatchErr = parseJsonStderr<{ readonly code: string }>(
          mismatchTurnInterrupt.stderr,
        );
        assert.equal(mismatchErr.variant, "conflict");
        assert.equal(mismatchErr.data.code, "TARGET_MISMATCH");

        writeFileSync(slowRelease, "go\n", "utf8");
        const partialWait = await runSourceCliCommand({
          args: ["wait", partialData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(partialWait.exitCode, 0, partialWait.stderr);
        assert.equal(
          readFileSync(
            path.join(partialData.workspace.worktreePath!, "partial-work.txt"),
            "utf8",
          ),
          "partial-output\n",
        );

        await runSourceCliCommand({
          args: ["close", fgInvokeData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await runSourceCliCommand({
          args: ["close", partialData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // 8. Runtime parity: `nativeContextRecoverable === false` blocks follow-up `send` with `CONTEXT_UNRECOVERABLE`.
        const unrecInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "unrecoverable-turn",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(unrecInvoke.exitCode, 1);
        const unrecSessionId = parseJsonStderr<{ readonly sessionId: string }>(
          unrecInvoke.stderr,
        ).data.sessionId;

        const unrecStatus = await runSourceCliCommand({
          args: ["status", unrecSessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(unrecStatus.exitCode, 0, unrecStatus.stderr);
        assert.equal(
          parseJsonStdout<{
            readonly session: {
              readonly lifecycle: string;
              readonly nativeContextRecoverable: boolean;
            };
          }>(unrecStatus.stdout).data.session.nativeContextRecoverable,
          false,
        );

        const blockedSend = await runSourceCliCommand({
          args: ["send", unrecSessionId, "-p", "follow-up"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(blockedSend.exitCode, 1);
        const blockedSendErr = parseJsonStderr<{ readonly code: string }>(
          blockedSend.stderr,
        );
        assert.equal(blockedSendErr.variant, "conflict");
        assert.equal(blockedSendErr.data.code, "CONTEXT_UNRECOVERABLE");

        await runSourceCliCommand({
          args: ["close", unrecSessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // 9. Runtime parity: incomplete / conflicting caller Hub env vars trigger `INCOMPLETE_HUB_ENV_PAIR` / `ARCHIVE_DESTINATION_CONFLICT`.
        const unpairedUrl = await runSourceCliCommand({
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
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4410",
          },
        });
        assert.equal(unpairedUrl.exitCode, 1);
        const unpairedUrlErr = parseJsonStderr<{ readonly code: string }>(
          unpairedUrl.stderr,
        );
        assert.equal(unpairedUrlErr.variant, "conflict");
        assert.equal(unpairedUrlErr.data.code, "INCOMPLETE_HUB_ENV_PAIR");

        const unpairedToken = await runSourceCliCommand({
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
            STAR_HUB_INGEST_TOKEN: "tok_only_123",
          },
        });
        assert.equal(unpairedToken.exitCode, 1);
        const unpairedTokenErr = parseJsonStderr<{ readonly code: string }>(
          unpairedToken.stderr,
        );
        assert.equal(unpairedTokenErr.variant, "conflict");
        assert.equal(unpairedTokenErr.data.code, "INCOMPLETE_HUB_ENV_PAIR");

        const callerVsLocalDaemon = await runSourceCliCommand({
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
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4410",
            STAR_HUB_INGEST_TOKEN: "tok_pair_123",
          },
        });
        assert.equal(
          callerVsLocalDaemon.exitCode,
          0,
          callerVsLocalDaemon.stderr,
        );
        const callerVsLocalData = parseJsonStdout<{
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveNotice?: {
            readonly code: string;
            readonly queued: boolean;
            readonly callerHubUrl?: string;
          };
        }>(callerVsLocalDaemon.stdout).data;
        assert.equal(callerVsLocalData.archiveMode, "local_only");
        assert.equal(
          callerVsLocalData.archiveNotice?.code,
          "ARCHIVE_DESTINATION_CONFLICT",
        );
        assert.equal(callerVsLocalData.archiveNotice?.queued, false);
        await runSourceCliCommand({
          args: ["close", callerVsLocalData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Ephemeral-env daemon vs omitted or mismatched caller env, and persisted single-hub precedence.
        const ephStateDir = path.join(envCtx.rootDir, "eph-archive-state");
        const ephSockDir = mkdtempSync(path.join(tmpdir(), "ea-"));
        const ephSocketPath = path.join(ephSockDir, "d.sock");
        const ephBaseEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: ephStateDir,
          STAR_SOCKET_PATH: ephSocketPath,
        };
        const ephHubEnv = {
          ...ephBaseEnv,
          STAR_HUB_INGEST_URL: "http://127.0.0.1:4420",
          STAR_HUB_INGEST_TOKEN: "tok_eph_4420",
        };
        try {
          const ephDaemonStart = await runSourceCliCommand({
            args: ["daemon", "start"],
            cwd: envCtx.repoDir,
            env: ephHubEnv,
          });
          assert.equal(ephDaemonStart.exitCode, 0, ephDaemonStart.stderr);
          assert.equal(
            parseJsonStdout<{
              readonly config: {
                readonly effectiveSource: string;
                readonly archiveHubUrl?: string;
              };
            }>(ephDaemonStart.stdout).data.config.effectiveSource,
            "ephemeral_env",
          );

          // Caller omits env against ephemeral-env daemon -> degrades to local_only with archiveNotice.
          const omittedEnvConflict = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });
          assert.equal(
            omittedEnvConflict.exitCode,
            0,
            omittedEnvConflict.stderr,
          );
          assert.match(
            omittedEnvConflict.stdout,
            /ArchiveNotice: \[ARCHIVE_DESTINATION_CONFLICT\] queued=false/u,
          );

          // Caller sets mismatched Hub URL against ephemeral-env daemon -> degrades to local_only with archiveNotice.
          const mismatchedHubConflict = await runSourceCliCommand({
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
              ...ephBaseEnv,
              STAR_HUB_INGEST_URL: "http://127.0.0.1:4499",
              STAR_HUB_INGEST_TOKEN: "tok_eph_4420",
            },
          });
          assert.equal(
            mismatchedHubConflict.exitCode,
            0,
            mismatchedHubConflict.stderr,
          );
          const mismatchedData = parseJsonStdout<{
            readonly sessionId: string;
            readonly archiveMode: string;
            readonly archiveNotice?: {
              readonly code: string;
              readonly queued: boolean;
              readonly callerHubUrl?: string;
              readonly nodeHubUrl?: string;
            };
          }>(mismatchedHubConflict.stdout).data;
          assert.equal(mismatchedData.archiveMode, "local_only");
          assert.equal(
            mismatchedData.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(mismatchedData.archiveNotice?.queued, false);
          assert.equal(
            mismatchedData.archiveNotice?.callerHubUrl,
            "http://127.0.0.1:4499",
          );
          assert.equal(
            mismatchedData.archiveNotice?.nodeHubUrl,
            "http://127.0.0.1:4420",
          );
          await runSourceCliCommand({
            args: ["close", mismatchedData.sessionId],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });

          // Persisted single hub takes precedence over daemon env vars and overrides ephemeral_env.
          const setupPersisted = await runSourceCliCommand({
            args: [
              "setup",
              "--hub-url",
              "http://127.0.0.1:4425",
              "--token-stdin",
            ],
            cwd: envCtx.repoDir,
            env: ephHubEnv,
            stdin: "tok_persisted_4425\n",
          });
          assert.equal(setupPersisted.exitCode, 0, setupPersisted.stderr);
          const setupPersistedData = parseJsonStdout<{
            readonly effectiveSource: string;
            readonly archiveHubUrl?: string;
            readonly paused: boolean;
          }>(setupPersisted.stdout).data;
          assert.equal(setupPersistedData.effectiveSource, "persisted");
          assert.equal(
            setupPersistedData.archiveHubUrl,
            "http://127.0.0.1:4425",
          );
          assert.equal(setupPersistedData.paused, false);

          const persistedCreate = await runSourceCliCommand({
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
            env: ephBaseEnv,
          });
          assert.equal(persistedCreate.exitCode, 0, persistedCreate.stderr);
          const persistedCreateData = parseJsonStdout<{
            readonly sessionId: string;
            readonly archiveMode: string;
            readonly archiveHubUrl?: string;
            readonly archiveNotice?: unknown;
          }>(persistedCreate.stdout).data;
          assert.equal(persistedCreateData.archiveMode, "hub");
          assert.equal(
            persistedCreateData.archiveHubUrl,
            "http://127.0.0.1:4425",
          );
          assert.equal(persistedCreateData.archiveNotice, undefined);

          // Caller env targeting the old ephemeral Hub conflicts with persisted Hub -> degrades to local_only.
          const callerVsPersisted = await runSourceCliCommand({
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
            env: ephHubEnv,
          });
          assert.equal(callerVsPersisted.exitCode, 0, callerVsPersisted.stderr);
          const callerVsPersistedData = parseJsonStdout<{
            readonly sessionId: string;
            readonly archiveMode: string;
            readonly archiveNotice?: {
              readonly code: string;
              readonly queued: boolean;
            };
          }>(callerVsPersisted.stdout).data;
          assert.equal(callerVsPersistedData.archiveMode, "local_only");
          assert.equal(
            callerVsPersistedData.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(callerVsPersistedData.archiveNotice?.queued, false);

          await runSourceCliCommand({
            args: ["close", persistedCreateData.sessionId],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });
          await runSourceCliCommand({
            args: ["close", callerVsPersistedData.sessionId],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });

          // `setup --no-hub` pauses reporting immediately.
          const setupNoHubPrune = await runSourceCliCommand({
            args: ["setup", "--no-hub"],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });
          assert.equal(setupNoHubPrune.exitCode, 0, setupNoHubPrune.stderr);
          const setupNoHubData = parseJsonStdout<{
            readonly archiveMode: string;
            readonly paused: boolean;
          }>(setupNoHubPrune.stdout).data;
          assert.equal(setupNoHubData.archiveMode, "local_only");
          assert.equal(setupNoHubData.paused, true);

          await runSourceCliCommand({
            args: ["daemon", "stop"],
            cwd: envCtx.repoDir,
            env: ephBaseEnv,
          });
        } finally {
          rmSync(ephSockDir, { recursive: true, force: true });
        }
      });
    },
  );

  void it(
    "enforces mutually exclusive --prompt / --prompt-stdin contract on invoke and send in help, schema, and usage validation without touching stdin or daemon",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        for (const cmd of ["invoke", "send"] as const) {
          const helpRes = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(helpRes.exitCode, 0, helpRes.stderr);
          assert.match(helpRes.stdout, /--prompt-stdin/u);
          assert.match(helpRes.stdout, /--prompt, -p/u);
          assert.match(
            helpRes.stdout,
            /Constraints[\s\S]*Specify exactly 1 of --prompt, --prompt-stdin\./u,
          );
          assert.doesNotMatch(helpRes.stdout, /--prompt-file/u);

          const summaryRes = await runSourceCliCommand({
            args: [cmd, "--schema"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(summaryRes.exitCode, 0, summaryRes.stderr);
          const summaryDoc = JSON.parse(summaryRes.stdout) as {
            readonly schemaVersion: string;
            readonly fields: readonly {
              readonly key: string;
              readonly longOption?: string;
              readonly shortAlias?: string;
            }[];
            readonly usageConstraints: readonly {
              readonly kind: string;
              readonly fields?: readonly string[];
              readonly min?: number;
              readonly max?: number;
            }[];
          };
          assert.equal(summaryDoc.schemaVersion, "7");
          assert.ok(
            summaryDoc.fields.some(
              (f) =>
                f.key === "promptStdin" && f.longOption === "--prompt-stdin",
            ),
          );
          assert.ok(
            summaryDoc.fields.some(
              (f) =>
                f.key === "prompt" &&
                f.longOption === "--prompt" &&
                f.shortAlias === "-p",
            ),
          );
          assert.ok(
            summaryDoc.usageConstraints.some(
              (c) =>
                c.kind === "count" &&
                c.min === 1 &&
                c.max === 1 &&
                Array.isArray(c.fields) &&
                c.fields.length === 2 &&
                c.fields.includes("prompt") &&
                c.fields.includes("promptStdin"),
            ),
          );

          const inputSchemaRes = await runSourceCliCommand({
            args: [cmd, "--schema=input"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(inputSchemaRes.exitCode, 0, inputSchemaRes.stderr);
          const inputDoc = JSON.parse(inputSchemaRes.stdout) as {
            readonly schemaVersion: string;
            readonly usageConstraints: readonly {
              readonly kind: string;
              readonly fields?: readonly string[];
              readonly min?: number;
              readonly max?: number;
            }[];
            readonly input: {
              readonly inputSchema: {
                readonly required?: readonly string[];
                readonly allOf?: readonly unknown[];
                readonly properties: {
                  readonly promptStdin?: { readonly default?: unknown };
                };
              };
            };
          };
          assert.equal(inputDoc.schemaVersion, "7");
          assert.equal(
            inputDoc.input.inputSchema.properties.promptStdin?.default,
            false,
          );
          assert.equal(
            inputDoc.input.inputSchema.required?.includes("prompt") ?? false,
            false,
          );
          assert.equal(
            inputDoc.input.inputSchema.required?.includes("promptStdin") ??
              false,
            false,
          );
          assert.ok(
            Array.isArray(inputDoc.input.inputSchema.allOf) &&
              inputDoc.input.inputSchema.allOf.length >= 1,
          );
          assert.ok(
            inputDoc.usageConstraints.some(
              (c) =>
                c.kind === "count" &&
                c.min === 1 &&
                c.max === 1 &&
                Array.isArray(c.fields) &&
                c.fields.includes("prompt") &&
                c.fields.includes("promptStdin"),
            ),
          );
        }

        const coldStateDir = path.join(envCtx.rootDir, "prompt-usage-cold");
        const coldSockDir = mkdtempSync(path.join(tmpdir(), "puc-"));
        const coldEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: coldStateDir,
          STAR_SOCKET_PATH: path.join(coldSockDir, "d.sock"),
        };
        try {
          const invalidCases: readonly (readonly string[])[] = [
            // Neither --prompt nor --prompt-stdin
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
            ],
            ["send", "ses_dummy"],
            // Both --prompt/-p and --prompt-stdin
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "inline",
              "--prompt-stdin",
            ],
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt",
              "inline",
              "--prompt-stdin",
              "--output",
              "text",
            ],
            ["send", "ses_dummy", "-p", "inline", "--prompt-stdin"],
            [
              "send",
              "ses_dummy",
              "--prompt",
              "inline",
              "--prompt-stdin",
              "--output",
              "text",
            ],
            // No prompt file option
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-file",
              "prompt.txt",
            ],
            ["send", "ses_dummy", "--prompt-file", "prompt.txt"],
          ];

          for (const args of invalidCases) {
            let stdinReadAttempted = false;
            const spyStdin: AsyncIterable<string> = {
              [Symbol.asyncIterator]() {
                stdinReadAttempted = true;
                return {
                  async next() {
                    return { value: undefined, done: true };
                  },
                };
              },
            };
            const res = await runSourceCliCommand({
              args,
              cwd: envCtx.repoDir,
              env: coldEnv,
              stdin: spyStdin,
            });
            assert.equal(
              res.exitCode,
              2,
              `Expected exit 2 for ${JSON.stringify(args)}, got ${String(res.exitCode)} stderr=${res.stderr}`,
            );
            assert.equal(res.stdout, "");
            assert.equal(
              stdinReadAttempted,
              false,
              `Usage error must not read stdin for ${JSON.stringify(args)}`,
            );
            const errDoc = JSON.parse(res.stderr) as {
              readonly schemaVersion: string;
              readonly kind: string;
            };
            assert.equal(errDoc.schemaVersion, "3");
            assert.equal(errDoc.kind, "usageFailure");
          }
          assert.equal(existsSync(coldStateDir), false);
        } finally {
          rmSync(coldSockDir, { recursive: true, force: true });
        }
      });
    },
  );
});
