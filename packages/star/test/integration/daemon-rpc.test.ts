import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, it } from "node:test";

import { hc } from "hono/client";

import { FakeHarnessAdapter } from "../../src/adapters/fake-harness.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import type { DaemonApi } from "../../src/daemon/app.ts";
import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { createIpcFetch } from "../../src/rpc/ipc-fetch.ts";
import { parseSseStream } from "../../src/rpc/sse.ts";
import {
  runMinimalAdapterBehaviorSuite,
  runSharedAdapterContractSuite,
} from "../support/adapter-behavior-suite.ts";
import {
  packageRoot,
  spawnCliProcess,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function waitForManagedWorkerPid(
  readDiagnostics: () => Promise<
    | {
        readonly workerPool: {
          readonly managedProcesses: readonly { readonly pid: number }[];
        };
      }
    | undefined
  >,
): Promise<number> {
  for (let i = 0; i < 40; i += 1) {
    const diag = await readDiagnostics();
    const proc = diag?.workerPool.managedProcesses[0];
    if (proc !== undefined) {
      return proc.pid;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("Expected managed worker process to appear in /diagnostics");
}

function killProcessOrGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already dead.
    }
  }
}

function rawUnixHttpRequest(options: {
  readonly socketPath: string;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        headers: { host: "star.local", ...options.headers },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: data });
        });
      },
    );
    req.once("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// Compile-time Hono RPC negative & positive checks (executed during `tsc --noEmit`).
export async function verifyDaemonRpcCompileContracts(
  socketPath: string,
): Promise<void> {
  const client = hc<DaemonApi>("http://star.local", {
    fetch: createIpcFetch(socketPath),
  });

  // Positive check with response status narrowing.
  const okRes = await client.v1.models.$get({
    query: { cwd: "/tmp", refresh: "true" },
  });
  if (okRes.status === 200) {
    const catalog = await okRes.json();
    const harnessesCheck: readonly unknown[] = catalog.harnesses;
    assert.ok(Array.isArray(harnessesCheck));
    // @ts-expect-error nonExistentField does not exist on RawCatalog
    const badField: unknown = catalog.nonExistentField;
    assert.equal(badField, undefined);
  }

  // @ts-expect-error missing required path parameter `sessionId`
  await client.v1.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error misspelled query parameter `unknownField`
  await client.v1.models.$get({ query: { cwd: "/tmp", unknownField: "1" } });

  await client.v1.sessions.invoke.$post({
    json: {
      harness: "codex",
      model: "gpt-5",
      // @ts-expect-error wrong body field type (`workspace` must be "worktree" | "inherit")
      workspace: "invalid-mode",
      cwd: "/tmp",
      prompt: "hi",
    },
  });

  // @ts-expect-error invoke does not expose $get
  await client.v1.sessions.invoke.$get();

  await client.v1.sessions[":sessionId"].close.$post({
    param: { sessionId: "ses_1" },
    // @ts-expect-error unknown property is rejected by strict close request contract
    json: { unknownFlag: true },
  });

  await client.v1.sessions[":sessionId"].turns.$post({
    param: { sessionId: "ses_1" },
    json: {
      prompt: "hi",
      // @ts-expect-error send forbids target overrides such as model or harness
      model: "other-model",
    },
  });
}

void describe("S1 daemon IPC, Hono RPC, concurrency, and adapter suite", () => {
  void it(
    "rejects invalid raw HTTP requests with zero writes and runs concurrent auto-start & crash recovery",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
              matchPrompt: "hang-crash-test",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        // Concurrent auto-start: both callers connect to the exact same daemon PID.
        const [c1, c2] = await Promise.all([
          ensureDaemonClient({ env: envCtx.env }),
          ensureDaemonClient({ env: envCtx.env }),
        ]);
        const [h1, h2] = await Promise.all([
          c1.client.healthz.$get(),
          c2.client.healthz.$get(),
        ]);
        assert.equal(h1.status, 200);
        assert.equal(h2.status, 200);
        const b1 = await h1.json();
        const b2 = await h2.json();
        assert.equal(b1.pid, b2.pid);

        // Raw HTTP invalid requests must be rejected without mutating SQLite.
        const badContentType = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "POST",
          path: "/v1/sessions/invoke",
          headers: { "content-type": "text/plain" },
          body: JSON.stringify({
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "bad",
          }),
        });
        assert.equal(badContentType.status, 400);

        const badPayload = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "POST",
          path: "/v1/sessions/invoke",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ harness: "", model: "" }),
        });
        assert.equal(badPayload.status, 400);

        const managedBypass = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "POST",
          path: "/v1/sessions/invoke",
          headers: {
            "content-type": "application/json",
            "x-star-managed-caller": "1",
          },
          body: JSON.stringify({
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "blocked",
          }),
        });
        assert.equal(managedBypass.status, 403);

        const listAfterInvalid = await c1.client.v1.sessions.$get({
          query: { allRepos: "true", includeClosed: "true" },
        });
        assert.equal(listAfterInvalid.status, 200);
        assert.deepStrictEqual((await listAfterInvalid.json()).items, []);

        // Graceful shutdown removes socket, then auto-start recovers cleanly.
        await envCtx.stopDaemonGracefully();
        assert.equal(existsSync(envCtx.socketPath), false);

        const clientAfterGraceful = await envCtx.getDaemonClient();
        const invRes = await clientAfterGraceful.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "hang-crash-test",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        const orphanWorkerPid = await waitForManagedWorkerPid(() =>
          envCtx.readDiagnostics(),
        );

        // Forceful SIGKILL leaves stale socket on disk; next call removes stale socket & reconciles turn to unknown.
        await envCtx.killDaemonForcefully();
        assert.equal(existsSync(envCtx.socketPath), true);

        try {
          const clientAfterCrash = await envCtx.getDaemonClient();
          const statusRes = await clientAfterCrash.v1.sessions[
            ":sessionId"
          ].$get({
            param: { sessionId: accepted.session.sessionId },
          });
          assert.equal(statusRes.status, 200);
          const statusDetail = await statusRes.json();
          assert.equal(statusDetail.session.summaryStatus, "unknown");
          assert.equal(statusDetail.latestTurn?.status, "unknown");

          // Wait on unknown turn returns promptly with satisfied=false and unknownTurnIds populated.
          const waitUnknown = await clientAfterCrash.v1.turns.wait.$post({
            json: {
              targets: [accepted.turn.turnId],
              mode: "all",
              timeoutMs: 2000,
            },
          });
          assert.equal(waitUnknown.status, 200);
          const waitBody = await waitUnknown.json();
          assert.equal(waitBody.satisfied, false);
          assert.deepStrictEqual(waitBody.unknownTurnIds, [
            accepted.turn.turnId,
          ]);

          const closeRes = await clientAfterCrash.v1.sessions[
            ":sessionId"
          ].close.$post({
            param: { sessionId: accepted.session.sessionId },
            json: {},
          });
          assert.equal(closeRes.status, 409);

          const stillOpenRes = await clientAfterCrash.v1.sessions[
            ":sessionId"
          ].$get({
            param: { sessionId: accepted.session.sessionId },
          });
          assert.equal(stillOpenRes.status, 200);
          const stillOpen = await stillOpenRes.json();
          assert.equal(stillOpen.session.lifecycle, "open");
          assert.equal(stillOpen.session.summaryStatus, "unknown");

          const rawInvalidClose = await rawUnixHttpRequest({
            socketPath: envCtx.socketPath,
            method: "POST",
            path: `/v1/sessions/${accepted.session.sessionId}/close`,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ unknownFlag: true }),
          });
          assert.equal(rawInvalidClose.status, 400);
        } finally {
          killProcessOrGroup(orphanWorkerPid);
          await waitForPidExit(orphanWorkerPid);
        }
      });
    },
  );

  void it(
    "supports SSE log follow with concurrent status checks and releases subscriber without cancelling turn",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
              matchPrompt: "slow-stream-task",
              delayMs: 450,
              resultText: "Slow task finished safely",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "slow-stream-task",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        const sseAbort = new AbortController();
        const sseRes = await client.v1.sessions[":sessionId"].milestones.$get(
          {
            param: { sessionId: accepted.session.sessionId },
            query: { follow: "true", tail: "10" },
          },
          { init: { signal: sseAbort.signal } },
        );
        assert.equal(sseRes.status, 200);
        assert.ok(sseRes.body !== null);

        const seenSeqs: number[] = [];
        for await (const frame of parseSseStream(
          sseRes.body,
          sseAbort.signal,
        )) {
          const parsed = JSON.parse(frame.data) as {
            readonly sequence: number;
          };
          seenSeqs.push(parsed.sequence);
          if (seenSeqs.length >= 2) {
            // While SSE stream is open, concurrent status request must succeed immediately.
            const concurrentStatus = await client.v1.sessions[
              ":sessionId"
            ].$get({
              param: { sessionId: accepted.session.sessionId },
            });
            assert.equal(concurrentStatus.status, 200);
            sseAbort.abort();
            break;
          }
        }

        // Allow daemon socket abort handler to release the subscriber.
        await new Promise((resolve) => setTimeout(resolve, 60));
        const diagAfterAbort = await envCtx.readDiagnostics();
        assert.equal(diagAfterAbort?.activeLogSubscribers, 0);

        // Accepted turn must continue and complete despite SSE unsubscribe.
        const waitRes = await client.v1.turns.wait.$post({
          json: {
            targets: [accepted.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          },
        });
        assert.equal(waitRes.status, 200);
        const waited = await waitRes.json();
        assert.equal(waited.turns[0]?.status, "completed");
        assert.equal(waited.turns[0]?.resultText, "Slow task finished safely");

        const closeRes = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: accepted.session.sessionId },
          json: {},
        });
        assert.equal(closeRes.status, 200);
      });
    },
  );

  void it(
    "passes the reusable minimal adapter behavior contract suite on fake-harness",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
              matchPrompt: "write-sample-file",
              writeFile: {
                relativePath: "generated/output.txt",
                content: "verified-by-suite\n",
              },
              resultText: "Wrote generated/output.txt",
            },
            {
              matchPrompt: "hang-for-interrupt",
              hangUntilInterrupt: true,
              interruptDelayMs: 30,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        await runMinimalAdapterBehaviorSuite({
          client,
          cwd: envCtx.repoDir,
          target: {
            harness: "fake",
            model: "acme/shared-model",
            effort: "high",
            unsupportedEffort: "ultra-nonexistent",
            workspaceWriteFile: {
              relativePath: "generated/output.txt",
              expectedContent: "verified-by-suite\n",
              prompt: "write-sample-file",
            },
            hangPrompt: "hang-for-interrupt",
            simplePrompt: "simple",
          },
        });
      });
    },
  );

  void it(
    "passes the shared S1/S2 adapter contract suite on fake-harness",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const fakeBin = path.join(
          packageRoot,
          "test/support/fake-harness-bin.ts",
        );
        envCtx.writeFakeConfig({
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
              matchPrompt: "contract-shell-write",
              writeFile: {
                relativePath: "shared-contract/file.txt",
                content: "shared-s1-s2\n",
              },
              events: [
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_contract_1",
                    toolName: "exec_command",
                    status: "started",
                    completeness: "unknown",
                    inputPayload: { command: "write file" },
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_contract_1",
                    toolName: "exec_command",
                    status: "completed",
                    completeness: "complete",
                    outputPayload: { exitCode: 0 },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    role: "final",
                    nativeItemId: "msg_contract_1",
                    contentText: "Shell write completed",
                    completeness: "complete",
                  },
                },
                {
                  method: "turn/usage",
                  event: {
                    kind: "usage",
                    observedAt: new Date().toISOString(),
                    model: "acme/shared-model",
                    tokens: {
                      inputTokens: 100,
                      cachedInputTokens: 20,
                      cacheWriteInputTokens: 5,
                      outputTokens: 15,
                      reasoningOutputTokens: 3,
                      totalTokens: 120,
                    },
                  },
                },
              ],
              resultText: "Shell write completed",
            },
            {
              matchPrompt: "contract-will-retry",
              events: [
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "native_other",
                    role: "standalone",
                    nativeType: "error",
                    contentText: "Transient error; retrying...",
                    completeness: "complete",
                    extraFields: { willRetry: true },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    role: "final",
                    nativeItemId: "msg_retry_1",
                    contentText: "Recovered after transient retry",
                    completeness: "complete",
                  },
                },
              ],
              resultText: "Recovered after transient retry",
            },
            {
              matchPrompt: "contract-hang-interrupt",
              events: [
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "thought_summary",
                    role: "final",
                    nativeItemId: "rs_before_int",
                    contentText: "Preparing interruptible command",
                    completeness: "complete",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    role: "final",
                    nativeItemId: "msg_commentary_int",
                    contentText: "Launching long command...",
                    completeness: "complete",
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "call_hang_int",
                    nativeType: "exec_command",
                    nativeItemId: "call_hang_int",
                    toolName: "exec_command",
                    status: "started",
                    completeness: "unknown",
                    inputPayload: { command: "sleep 15" },
                  },
                },
              ],
              hangUntilInterrupt: true,
              interruptDelayMs: 50,
            },
            {
              matchPrompt: "contract-cold-resume",
              events: [
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    role: "final",
                    nativeItemId: "msg_resume_1",
                    contentText: "Resumed session cleanly",
                    completeness: "complete",
                  },
                },
                {
                  method: "turn/usage",
                  event: {
                    kind: "usage",
                    observedAt: new Date().toISOString(),
                    model: "acme/shared-model",
                    tokens: {
                      inputTokens: 40,
                      cachedInputTokens: 5,
                      cacheWriteInputTokens: 1,
                      outputTokens: 10,
                      reasoningOutputTokens: 2,
                      totalTokens: 52,
                    },
                  },
                },
              ],
              resultText: "Resumed session cleanly",
            },
          ],
        });

        await runSharedAdapterContractSuite({
          harness: "fake",
          model: "acme/shared-model",
          cwd: envCtx.repoDir,
          createAdapterInstance: async () => {
            const pool = new StdioWorkerPool();
            const adapter = new FakeHarnessAdapter({
              scriptOrCommand: fakeBin,
              daemonEnv: envCtx.env,
              pool,
            });
            return {
              adapter,
              shutdown: async () => {
                await pool.shutdownAll();
              },
            };
          },
          shellWriteCheck: {
            prompt: "contract-shell-write",
            relativePath: "shared-contract/file.txt",
            expectedContent: "shared-s1-s2\n",
          },
          willRetryPrompt: "contract-will-retry",
          interruptPrompt: "contract-hang-interrupt",
          resumePrompt: "contract-cold-resume",
        });
      });
    },
  );

  void it(
    "isolates daemon discovery from caller shell env and strips parent agent pollution",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            AGY_SUBAGENT_DEPTH: "2",
            ANTIGRAVITY_CONVERSATION_ID: "parent-conv",
            CODEX_THREAD_ID: "parent-thread",
            CLAUDECODE: "1",
            OPENCODE: "1",
            STAR_MANAGED: "1",
          },
        },
        async (envCtx) => {
          const envDumpPath = `${envCtx.rootDir}/env-dump.json`;
          envCtx.writeFakeConfig({
            harnessVersion: "fake-1.0.0",
            authenticated: true,
            recordEnvPath: envDumpPath,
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

          const client = await envCtx.getDaemonClient();
          const modelsRes = await client.v1.models.$get({
            query: { cwd: envCtx.repoDir, refresh: "true" },
          });
          assert.equal(modelsRes.status, 200);
          const childEnv = JSON.parse(
            readFileSync(envDumpPath, "utf8"),
          ) as Record<string, string | undefined>;
          assert.equal(childEnv.STAR_MANAGED, "1");
          assert.equal(childEnv.AGY_SUBAGENT_DEPTH, undefined);
          assert.equal(childEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
          assert.equal(childEnv.CODEX_THREAD_ID, undefined);
          assert.equal(childEnv.CLAUDECODE, undefined);
          assert.equal(childEnv.OPENCODE, undefined);
        },
      );
    },
  );

  void it(
    "connects two concurrent OS star child processes to the same daemon and protects active endpoint & inflight turns",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "race-inflight",
              hangUntilInterrupt: true,
              interruptDelayMs: 20,
            },
          ],
        });

        // 1. Two independent OS `star` child processes cold-start concurrently.
        const cliPrefix = [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          path.join(packageRoot, "src", "cli.ts"),
        ];
        const [p1, p2] = await Promise.all([
          spawnCliProcess({
            executable: process.execPath,
            prefix: cliPrefix,
            args: ["doctor", "--json"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          }),
          spawnCliProcess({
            executable: process.execPath,
            prefix: cliPrefix,
            args: ["doctor", "--json"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          }),
        ]);
        assert.equal(p1.exitCode, 0, p1.stderr);
        assert.equal(p2.exitCode, 0, p2.stderr);
        const d1 = JSON.parse(p1.stdout) as {
          readonly data: { readonly diagnostics: { readonly pid: number } };
        };
        const d2 = JSON.parse(p2.stdout) as {
          readonly data: { readonly diagnostics: { readonly pid: number } };
        };
        assert.equal(d1.data.diagnostics.pid, d2.data.diagnostics.pid);

        // 2. While a turn is actively running, spawning a second daemon entry must hit EADDRINUSE
        // and exit quietly WITHOUT opening SQLite, deleting socket, or corrupting the inflight turn.
        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "race-inflight",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        // Wait until worker is attached.
        await waitForManagedWorkerPid(() => envCtx.readDiagnostics());

        const socketInoBefore = statSync(envCtx.socketPath).ino;
        const racingDaemonExit = await new Promise<number>(
          (resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--conditions=source",
                path.join(packageRoot, "src", "daemon", "entry.ts"),
              ],
              {
                cwd: envCtx.repoDir,
                env: envCtx.env,
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            child.once("error", reject);
            child.once("close", (code) => resolve(code ?? 1));
          },
        );
        assert.equal(racingDaemonExit, 0);
        assert.equal(existsSync(envCtx.socketPath), true);
        assert.equal(statSync(envCtx.socketPath).ino, socketInoBefore);

        // Inflight turn must STILL be running (NOT flipped to `unknown` by the EADDRINUSE racer!).
        const duringRes = await client.v1.turns[":turnId"].$get({
          param: { turnId: accepted.turn.turnId },
        });
        assert.equal(duringRes.status, 200);
        const duringDetail = await duringRes.json();
        assert.equal(duringDetail.turn.status, "running");

        // Cleanly interrupt and close so worker pool empties.
        await client.v1.turns[":turnId"].interrupt.$post({
          param: { turnId: accepted.turn.turnId },
        });
        const waitEnd = await client.v1.turns.wait.$post({
          json: {
            targets: [accepted.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          },
        });
        assert.equal(waitEnd.status, 200);
        assert.equal((await waitEnd.json()).turns[0]?.status, "interrupted");
        const closeRes = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: accepted.session.sessionId },
          json: {},
        });
        assert.equal(closeRes.status, 200);
      });
    },
  );

  void it(
    "does not delete active socket or spawn duplicate daemon when health probe times out",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // Listen on the target Unix socket, stall the first two /healthz probes past 850ms (> lockedProbe 800ms),
        // and verify ensureDaemonClient retries safely without deleting the socket or spawning a daemon.
        let probeAttempts = 0;
        const activeSockets = new Set<net.Socket>();
        const fakeBusyServer = http.createServer((req, res) => {
          if (req.url === "/healthz") {
            probeAttempts += 1;
            if (probeAttempts <= 2) {
              // Hold connection open past timeout without replying.
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                status: "ok",
                pid: process.pid,
                nodeId: "busy",
              }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
        fakeBusyServer.on("connection", (sock) => {
          activeSockets.add(sock);
          sock.once("close", () => activeSockets.delete(sock));
        });
        await new Promise<void>((resolve) => {
          fakeBusyServer.listen(envCtx.socketPath, resolve);
        });

        const inoBefore = statSync(envCtx.socketPath).ino;
        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        try {
          const clientRes = await ensureDaemonClient({ env: envCtx.env });
          const health = await clientRes.client.healthz.$get();
          assert.equal(health.status, 200);
          const healthBody = await health.json();
          // Must have connected to our existing listener rather than spawning a second daemon!
          assert.equal(healthBody.pid, process.pid);
          assert.equal(statSync(envCtx.socketPath).ino, inoBefore);
          assert.equal(
            existsSync(dbPath),
            false,
            "Must not spawn a second daemon process when probe times out on an active socket",
          );

          // Now force persistent probe timeout/503 on an active socket: must reject diagnostically without touching socket or spawning daemon.
          probeAttempts = 0;
          const rejectDir = path.join(envCtx.rootDir, "reject-state");
          const rejectEnv = { ...envCtx.env, STAR_STATE_DIR: rejectDir };
          const persistentServer = fakeBusyServer;
          persistentServer.removeAllListeners("request");
          persistentServer.on("request", (_req, res) => {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ status: "busy" }));
          });
          await assert.rejects(
            () => ensureDaemonClient({ env: rejectEnv }),
            /refusing to remove|active.*endpoint|health/iu,
          );
          assert.equal(existsSync(envCtx.socketPath), true);
          assert.equal(statSync(envCtx.socketPath).ino, inoBefore);
          assert.equal(existsSync(path.join(rejectDir, "star.sqlite")), false);
        } finally {
          for (const sock of activeSockets) {
            sock.destroy();
          }
          await new Promise<void>((resolve) => {
            fakeBusyServer.close(() => resolve());
          });
        }
      });
    },
  );

  void it(
    "distinguishes unknown (live orphan worker) vs lost (exited worker) on daemon crash recovery",
    { timeout: 60_000 },
    async (t) => {
      // Scenario A: Worker survives daemon SIGKILL -> reconciled to `unknown`, close rejected (409), orphan explicitly reaped.
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "survive-daemon-crash",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "survive-daemon-crash",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        const orphanWorkerPid = await waitForManagedWorkerPid(() =>
          envCtx.readDiagnostics(),
        );
        assert.equal(isPidAlive(orphanWorkerPid), true);

        await envCtx.killDaemonForcefully();
        assert.equal(existsSync(envCtx.socketPath), true);
        // Confirm the worker from the crashed daemon actually stayed alive!
        assert.equal(isPidAlive(orphanWorkerPid), true);

        try {
          const recoveredClient = await envCtx.getDaemonClient();
          const detailRes = await recoveredClient.v1.sessions[
            ":sessionId"
          ].$get({
            param: { sessionId: accepted.session.sessionId },
          });
          assert.equal(detailRes.status, 200);
          const detail = await detailRes.json();
          assert.equal(detail.session.summaryStatus, "unknown");
          assert.equal(detail.latestTurn?.status, "unknown");
          assert.equal(detail.latestTurn?.hasTranscriptGap, true);
        } finally {
          killProcessOrGroup(orphanWorkerPid);
          await waitForPidExit(orphanWorkerPid);
          assert.equal(isPidAlive(orphanWorkerPid), false);
        }
      });

      // Scenario B: Worker exited before/when daemon crashed -> reconciled to `lost`, allows normal close.
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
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
          turns: [
            {
              matchPrompt: "exit-on-daemon-crash",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: false,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "exit-on-daemon-crash",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        const workerPid = await waitForManagedWorkerPid(() =>
          envCtx.readDiagnostics(),
        );

        await envCtx.killDaemonForcefully();
        await waitForPidExit(workerPid);
        assert.equal(isPidAlive(workerPid), false);

        const recoveredClient = await envCtx.getDaemonClient();
        const detailRes = await recoveredClient.v1.sessions[":sessionId"].$get({
          param: { sessionId: accepted.session.sessionId },
        });
        assert.equal(detailRes.status, 200);
        const detail = await detailRes.json();
        assert.equal(detail.session.summaryStatus, "lost");
        assert.equal(detail.latestTurn?.status, "lost");
        assert.equal(detail.latestTurn?.hasTranscriptGap, true);
        assert.ok(detail.transcriptGapsCount >= 1);

        const closeRes = await recoveredClient.v1.sessions[
          ":sessionId"
        ].close.$post({
          param: { sessionId: accepted.session.sessionId },
          json: {},
        });
        assert.equal(closeRes.status, 200);
        const closedBody = await closeRes.json();
        assert.equal(closedBody.session.lifecycle, "closed");
        assert.equal(closedBody.session.summaryStatus, "closed");
      });
    },
  );
});
