import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  daemonErrorBodySchema,
  LOCAL_IPC_PROTOCOL_VERSION,
  milestoneEventSchema,
  milestonesListResponseSchema,
} from "@star/protocol";
import { hc } from "hono/client";

import { createMcodeAdapter } from "../../src/adapters/acp-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import { createDaemonApp, type DaemonApi } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { createIpcFetch } from "../../src/rpc/ipc-fetch.ts";
import { parseSseStream } from "../../src/rpc/sse.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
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
            harness: "mcode",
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
            harness: "mcode",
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
            harness: "mcode",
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
              matchPrompt: "slow-stream-task",
              delayMs: 450,
              resultText: "Slow task finished safely",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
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
    "passes the reusable minimal adapter behavior contract suite on ACP mcode fixture",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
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
            harness: "mcode",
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
    "passes the shared S1/S2 adapter contract suite on ACP mcode fixture",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sessionsFile = path.join(envCtx.rootDir, "acp-sessions.json");
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          sessionsFile,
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
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_contract_1",
                  name: "exec_command",
                  kind: "execute",
                  status: "started",
                  rawInput: { command: "write file" },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_contract_1",
                  status: "completed",
                  rawOutput: { exitCode: 0 },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_contract_1",
                  content: { type: "text", text: "Shell write completed" },
                },
              ],
              usage: {
                inputTokens: 100,
                cachedInputTokens: 20,
                cacheWriteInputTokens: 5,
                outputTokens: 15,
                reasoningOutputTokens: 3,
                totalTokens: 120,
              },
              emitResultAsDelta: false,
              resultText: "Shell write completed",
            },
            {
              matchPrompt: "contract-will-retry",
              updates: [
                {
                  sessionUpdate: "error",
                  messageId: "err_retry_1",
                  willRetry: true,
                  message: "Transient error; retrying...",
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_retry_1",
                  content: {
                    type: "text",
                    text: "Recovered after transient retry",
                  },
                },
              ],
              emitResultAsDelta: false,
              resultText: "Recovered after transient retry",
            },
            {
              matchPrompt: "contract-hang-interrupt",
              updates: [
                {
                  sessionUpdate: "agent_thought_chunk",
                  messageId: "rs_before_int",
                  content: {
                    type: "text",
                    text: "Preparing interruptible command",
                  },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_commentary_int",
                  content: { type: "text", text: "Launching long command..." },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "call_hang_int",
                  name: "exec_command",
                  kind: "execute",
                  status: "started",
                  rawInput: { command: "sleep 15" },
                },
              ],
              hangUntilInterrupt: true,
              interruptDelayMs: 50,
            },
            {
              matchPrompt: "contract-cold-resume",
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_resume_1",
                  content: { type: "text", text: "Resumed session cleanly" },
                },
              ],
              usage: {
                inputTokens: 40,
                cachedInputTokens: 5,
                cacheWriteInputTokens: 1,
                outputTokens: 10,
                reasoningOutputTokens: 2,
                totalTokens: 52,
              },
              emitResultAsDelta: false,
              resultText: "Resumed session cleanly",
            },
          ],
        });

        await runSharedAdapterContractSuite({
          harness: "mcode",
          model: "acme/shared-model",
          cwd: envCtx.repoDir,
          createAdapterInstance: async () => {
            const pool = new StdioWorkerPool();
            const adapter = createMcodeAdapter({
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
            STAR_HUB_URL: "http://127.0.0.1:49999",
            STAR_HUB_INGEST_TOKEN: "daemon-only-ingest-token",
            STAR_HUB_READ_TOKEN: "daemon-only-read-token",
          },
        },
        async (envCtx) => {
          const envDumpPath = `${envCtx.rootDir}/env-dump.json`;
          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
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
          assert.equal(childEnv.STAR_HUB_INGEST_TOKEN, undefined);
          assert.equal(childEnv.STAR_HUB_READ_TOKEN, undefined);
          assert.equal(childEnv.STAR_HUB_URL, undefined);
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
            harness: "mcode",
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
        const expectedStateHash = resolveStarPaths(
          envCtx.env,
          envCtx.env.HOME ?? envCtx.rootDir,
        ).stateDirRealpathHash;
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
                protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
                pid: process.pid,
                nodeId: envCtx.env.STAR_NODE_NAME ?? "test-node",
                daemonInstanceId: "dmn_busy",
                stateDirRealpathHash: expectedStateHash,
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
              matchPrompt: "survive-daemon-crash",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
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
              matchPrompt: "exit-on-daemon-crash",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: false,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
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

  void it(
    "auto-reverifies unknown turns on startup and targeted queries/rejections without misclassifying active daemon turns or duplicating gaps",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const orphanGate = path.join(envCtx.rootDir, "orphan-finish.gate");
        const activeGate = path.join(envCtx.rootDir, "active-finish.gate");
        const orphanStartedFile = path.join(envCtx.rootDir, "orphan.started");
        const activeStartedFile = path.join(envCtx.rootDir, "active.started");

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
              matchPrompt: "survive-then-exit",
              turnStartedFile: orphanStartedFile,
              waitForFileBeforeTurnComplete: orphanGate,
              keepAliveOnStdinEof: true,
              exitOnTurnFinishWhenStdinClosed: true,
              resultText: "orphan-finished",
            },
            {
              matchPrompt: "active-on-daemon2",
              turnStartedFile: activeStartedFile,
              waitForFileBeforeTurnComplete: activeGate,
              resultText: "ACTIVE_OK",
            },
            {
              matchPrompt: "followup-after-lost",
              resultText: "FOLLOWUP_OK",
            },
          ],
        });

        // Turn 1 (mcode): survives daemon 1 SIGKILL -> becomes unknown on daemon 2 startup.
        const client1 = await envCtx.getDaemonClient();
        const createdRes = await client1.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(createdRes.status, 201);
        const createdSession = (await createdRes.json()).session;
        const wtPath = createdSession.workspace.worktreePath!;
        assert.equal(existsSync(wtPath), true);

        const send1Res = await client1.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId: createdSession.sessionId },
          json: { prompt: "survive-then-exit" },
        });
        assert.equal(send1Res.status, 201);
        const send1 = await send1Res.json();

        const orphanPid = await waitForManagedWorkerPid(() =>
          envCtx.readDiagnostics(),
        );
        while (!existsSync(orphanStartedFile)) {
          await new Promise((r) => setTimeout(r, 20));
        }

        // Crash daemon 1 forcefully while mcode worker survives.
        await envCtx.killDaemonForcefully();
        assert.equal(isPidAlive(orphanPid), true);

        try {
          const client2 = await envCtx.getDaemonClient();

          // Start an unrelated active turn on daemon 2 to ensure targeted re-verification NEVER touches active daemon turns.
          const activeInvRes = await client2.v1.sessions.invoke.$post({
            json: {
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "active-on-daemon2",
            },
          });
          assert.equal(activeInvRes.status, 201);
          const activeInv = await activeInvRes.json();
          while (!existsSync(activeStartedFile)) {
            await new Promise((r) => setTimeout(r, 20));
          }

          // While orphan worker is alive: status, list, wait, send, close, gc keep unknown and explain why.
          const statusWhileAlive = await client2.v1.sessions[":sessionId"].$get(
            {
              param: { sessionId: createdSession.sessionId },
            },
          );
          assert.equal(statusWhileAlive.status, 200);
          const detailAlive = await statusWhileAlive.json();
          assert.equal(detailAlive.session.summaryStatus, "unknown");
          assert.equal(detailAlive.latestTurn?.status, "unknown");
          assert.ok(
            detailAlive.unknownDetail !== undefined &&
              detailAlive.unknownDetail.length > 0,
            "Expected status response to explain why turn remains unknown",
          );
          assert.equal(
            detailAlive.transcriptEntries.filter((e) => e.kind === "gap")
              .length,
            1,
          );

          // Repeated wait + list + send + close while alive must NOT duplicate gaps or affect active daemon 2 turn.
          const waitAliveRes = await client2.v1.turns.wait.$post({
            json: {
              targets: [send1.turn.turnId],
              mode: "all",
              timeoutMs: 5000,
            },
          });
          assert.equal(waitAliveRes.status, 200);
          const waitAlive = await waitAliveRes.json();
          assert.equal(waitAlive.satisfied, false);
          assert.deepStrictEqual(waitAlive.unknownTurnIds, [send1.turn.turnId]);
          assert.ok(
            waitAlive.unknownReasons?.[send1.turn.turnId] !== undefined,
            "Expected wait response to report reason for unknown turn",
          );

          const sendBlockedRes = await client2.v1.sessions[
            ":sessionId"
          ].turns.$post({
            param: { sessionId: createdSession.sessionId },
            json: { prompt: "followup-after-lost" },
          });
          assert.equal(sendBlockedRes.status, 409);

          const closeBlockedRes = await client2.v1.sessions[
            ":sessionId"
          ].close.$post({
            param: { sessionId: createdSession.sessionId },
            json: {},
          });
          assert.equal(closeBlockedRes.status, 409);

          // Interrupt on unknown does NOT send a stop signal (worker stays alive!).
          const intUnknownRes = await client2.v1.turns[
            ":turnId"
          ].interrupt.$post({
            param: { turnId: send1.turn.turnId },
          });
          assert.equal(intUnknownRes.status, 200);
          assert.equal((await intUnknownRes.json()).status, "unknown");
          assert.equal(isPidAlive(orphanPid), true);

          // Active daemon 2 turn must STILL be running (never misclassified as unknown/lost)!
          const activeStatusRes = await client2.v1.turns[":turnId"].$get({
            param: { turnId: activeInv.turn.turnId },
          });
          assert.equal(activeStatusRes.status, 200);
          assert.equal((await activeStatusRes.json()).turn.status, "running");

          // Daemon 2 crashes and daemon 3 starts while orphan is STILL alive -> startup checks existing unknown without duplicating gaps!
          writeFileSync(activeGate, "finish-active\n", "utf8");
          const waitActiveRes = await client2.v1.turns.wait.$post({
            json: {
              targets: [activeInv.turn.turnId],
              mode: "all",
              timeoutMs: 5000,
            },
          });
          assert.equal(waitActiveRes.status, 200);
          if (waitActiveRes.status !== 200) {
            throw new Error("Expected 200 from waitActiveRes");
          }
          assert.equal(
            (await waitActiveRes.json()).turns[0]?.status,
            "completed",
          );

          await envCtx.killDaemonForcefully();
          const client3 = await envCtx.getDaemonClient();
          const afterDaemon3Res = await client3.v1.sessions[":sessionId"].$get({
            param: { sessionId: createdSession.sessionId },
          });
          assert.equal(afterDaemon3Res.status, 200);
          if (afterDaemon3Res.status !== 200) {
            throw new Error("Expected 200 from afterDaemon3Res");
          }
          const afterDaemon3Detail = await afterDaemon3Res.json();
          assert.equal(afterDaemon3Detail.latestTurn?.status, "unknown");
          assert.equal(
            afterDaemon3Detail.transcriptEntries.filter((e) => e.kind === "gap")
              .length,
            1,
          );

          // Now orphan worker finishes on its own and exits cleanly (NO daemon restart!).
          writeFileSync(orphanGate, "finish-orphan\n", "utf8");
          await waitForPidExit(orphanPid, 5000);
          assert.equal(isPidAlive(orphanPid), false);

          // Querying status on running daemon 3 auto-reverifies and converges unknown -> lost without restart!
          const statusConvergedRes = await client3.v1.sessions[
            ":sessionId"
          ].$get({
            param: { sessionId: createdSession.sessionId },
          });
          assert.equal(statusConvergedRes.status, 200);
          const convergedDetail = await statusConvergedRes.json();
          assert.equal(convergedDetail.session.summaryStatus, "lost");
          assert.equal(convergedDetail.latestTurn?.status, "lost");
          assert.equal(
            convergedDetail.transcriptEntries.filter((e) => e.kind === "gap")
              .length,
            1,
          );

          // Wait now returns satisfied=true for converged lost turn, and normal close reclaims clean worktree!
          const waitConvergedRes = await client3.v1.turns.wait.$post({
            json: {
              targets: [send1.turn.turnId],
              mode: "all",
              timeoutMs: 5000,
            },
          });
          assert.equal(waitConvergedRes.status, 200);
          if (waitConvergedRes.status !== 200) {
            throw new Error("Expected 200 from waitConvergedRes");
          }
          const waitConverged = await waitConvergedRes.json();
          assert.equal(waitConverged.satisfied, true);
          assert.deepStrictEqual(waitConverged.unknownTurnIds, []);
          assert.equal(waitConverged.turns[0]?.status, "lost");

          const closeConverged = await client3.v1.sessions[
            ":sessionId"
          ].close.$post({
            param: { sessionId: createdSession.sessionId },
            json: {},
          });
          assert.equal(closeConverged.status, 200);
          const closeBody = await closeConverged.json();
          assert.equal(closeBody.session.lifecycle, "closed");
          assert.equal(closeBody.worktreeRetained, false);
          assert.equal(existsSync(wtPath), false);

          // Close the active inherit session cleanly too.
          await client3.v1.sessions[":sessionId"].close.$post({
            param: { sessionId: activeInv.session.sessionId },
            json: {},
          });
        } finally {
          killProcessOrGroup(orphanPid);
          await waitForPidExit(orphanPid, 2000);
        }
      });

      // Scenario B: Codex worker survives crash -> stays unknown without calling thread/read while alive,
      // finishes rollout & exits -> runtime recovery settles as `completed`, and SIGKILLed rollout (completedAt: null) converges to `lost`!
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const codexGate = path.join(envCtx.rootDir, "codex-finish.gate");
        const codexStarted = path.join(envCtx.rootDir, "codex.started");
        const threadReadLog = path.join(envCtx.rootDir, "thread-read.log");
        const rolloutsDir = path.join(envCtx.rootDir, "codex-rollouts");
        mkdirSync(rolloutsDir, { recursive: true });
        const mockCodexBin = path.join(envCtx.binDir, "codex");

        writeFileSync(
          mockCodexBin,
          `#!${process.execPath} --disable-warning=ExperimentalWarning
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const rolloutsDir = ${JSON.stringify(rolloutsDir)};
const threadReadLog = ${JSON.stringify(threadReadLog)};
mkdirSync(rolloutsDir, { recursive: true });
let thrSeq = 0;
let trnSeq = 0;
let activeTurnRunning = false;
let keepAliveTimer;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
function loadThread(tid) {
  const p = path.join(rolloutsDir, tid + ".json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : undefined;
}
function saveThread(tid, thread) {
  writeFileSync(path.join(rolloutsDir, tid + ".json"), JSON.stringify(thread), "utf8");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  if (activeTurnRunning) {
    if (!keepAliveTimer) keepAliveTimer = setInterval(() => {}, 10_000);
    return;
  }
  process.exit(0);
});
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: rolloutsDir });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
    return;
  }
  if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "mock" } });
    return;
  }
  if (msg.method === "model/list") {
    reply(msg.id, {
      data: [{
        id: "m1",
        model: "mock-codex",
        displayName: "Mock Codex",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
    return;
  }
  if (msg.method === "thread/start") {
    thrSeq += 1;
    const tid = "thr_surv_" + String(process.pid) + "_" + String(thrSeq);
    saveThread(tid, { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock", turns: [] });
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: null,
      approvalPolicy: "never",
      sandbox: { type: "dangerFullAccess" },
    });
    return;
  }
  if (msg.method === "thread/read") {
    appendFileSync(threadReadLog, msg.params.threadId + "\\n", "utf8");
    const thread = loadThread(msg.params.threadId);
    if (!thread) {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "not found" } }) + "\\n");
      return;
    }
    reply(msg.id, { thread });
    return;
  }
  if (msg.method === "turn/start") {
    activeTurnRunning = true;
    trnSeq += 1;
    const tid = msg.params.threadId;
    const turnId = "trn_surv_" + String(process.pid) + "_" + String(trnSeq);
    const promptText = msg.params.input?.[0]?.text ?? "";
    const thread = loadThread(tid);
    thread.turns.push({
      id: turnId,
      // Real codex 0.177.0 reconstructs unfinished rollouts as interrupted with completedAt: null.
      status: promptText === "sigkill-unclosed-rollout" ? "interrupted" : "inProgress",
      completedAt: null,
      durationMs: null,
      items: [{ id: "u1", type: "userMessage", content: [{ type: "text", text: promptText }] }],
    });
    saveThread(tid, thread);
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
    void (async () => {
      writeFileSync(${JSON.stringify(codexStarted)}, String(process.pid), "utf8");
      if (promptText === "sigkill-unclosed-rollout") {
        // Stay alive until externally SIGKILLed without ever writing completedAt.
        return;
      }
      // Simulate real background execution that already wrote completed status while a worker/tool still holds execution open,
      // OR wait for gate before exiting cleanly.
      while (!existsSync(${JSON.stringify(codexGate)})) {
        await new Promise((r) => setTimeout(r, 15));
      }
      const updated = loadThread(tid);
      const tObj = updated.turns.find((x) => x.id === turnId);
      tObj.status = "completed";
      tObj.completedAt = Math.floor(Date.now() / 1000);
      tObj.durationMs = 25;
      tObj.items.push({ id: "a1", type: "agentMessage", phase: "final_answer", text: "CODEX_RECOVERED_AFTER_CRASH" });
      saveThread(tid, updated);
      if (keepAliveTimer) clearInterval(keepAliveTimer);
      process.exit(0);
    })();
  }
});
`,
          "utf8",
        );
        chmodSync(mockCodexBin, 0o755);

        const client1 = await envCtx.getDaemonClient();
        const invRes = await client1.v1.sessions.invoke.$post({
          json: {
            harness: "codex",
            model: "mock-codex",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "survive-codex-crash",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        while (!existsSync(codexStarted)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const codexPid = Number.parseInt(
          readFileSync(codexStarted, "utf8").trim(),
          10,
        );
        assert.ok(isPidAlive(codexPid));

        await envCtx.killDaemonForcefully();
        assert.equal(isPidAlive(codexPid), true);

        try {
          const client2 = await envCtx.getDaemonClient();
          const detail1Res = await client2.v1.turns[":turnId"].$get({
            param: { turnId: accepted.turn.turnId },
          });
          assert.equal(detail1Res.status, 200);
          if (detail1Res.status !== 200) {
            throw new Error("Expected 200 from detail1Res");
          }
          const detail1 = await detail1Res.json();
          assert.equal(detail1.turn.status, "unknown");
          assert.equal(
            existsSync(threadReadLog),
            false,
            "Must NOT spawn temporary codex app-server for thread/read while worker is still alive",
          );

          // Let Codex worker finish rollout and exit on its own.
          writeFileSync(codexGate, "go\n", "utf8");
          await waitForPidExit(codexPid, 5000);

          // Next status query recovers reliable `completed` outcome from Codex rollout!
          const detail2Res = await client2.v1.turns[":turnId"].$get({
            param: { turnId: accepted.turn.turnId },
          });
          assert.equal(detail2Res.status, 200);
          if (detail2Res.status !== 200) {
            throw new Error("Expected 200 from detail2Res");
          }
          const detail2 = await detail2Res.json();
          assert.equal(detail2.turn.status, "completed");
          assert.equal(detail2.turn.resultText, "CODEX_RECOVERED_AFTER_CRASH");
          assert.equal(detail2.session.summaryStatus, "idle");
          assert.equal(detail2.session.nativeContextRecoverable, true);
          assert.equal(existsSync(threadReadLog), true);

          await client2.v1.sessions[":sessionId"].close.$post({
            param: { sessionId: accepted.session.sessionId },
            json: {},
          });
        } finally {
          killProcessOrGroup(codexPid);
          await waitForPidExit(codexPid, 2000);
        }

        // Scenario C: Codex worker crashes via SIGKILL leaving `{ status: "interrupted", completedAt: null }` on disk ->
        // startup/runtime recovery MUST converge to `lost` (not `interrupted`)!
        rmSync(codexStarted, { force: true });
        rmSync(threadReadLog, { force: true });
        const clientSigkill1 = await envCtx.getDaemonClient();
        const invKillRes = await clientSigkill1.v1.sessions.invoke.$post({
          json: {
            harness: "codex",
            model: "mock-codex",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "sigkill-unclosed-rollout",
          },
        });
        assert.equal(invKillRes.status, 201);
        const acceptedKill = await invKillRes.json();

        while (!existsSync(codexStarted)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const killCodexPid = Number.parseInt(
          readFileSync(codexStarted, "utf8").trim(),
          10,
        );
        assert.ok(isPidAlive(killCodexPid));

        await envCtx.killDaemonForcefully();
        // While codex is STILL alive with status="interrupted", completedAt: null -> daemon2 keeps unknown & skips thread/read!
        const clientSigkill2 = await envCtx.getDaemonClient();
        const whileAliveRes = await clientSigkill2.v1.turns[":turnId"].$get({
          param: { turnId: acceptedKill.turn.turnId },
        });
        assert.equal(whileAliveRes.status, 200);
        if (whileAliveRes.status !== 200) {
          throw new Error("Expected 200 from whileAliveRes");
        }
        assert.equal((await whileAliveRes.json()).turn.status, "unknown");
        assert.equal(existsSync(threadReadLog), false);

        // Now SIGKILL codex mid-turn -> next status check reads thread/read (completedAt: null -> undefined) and converges to `lost`!
        killProcessOrGroup(killCodexPid);
        await waitForPidExit(killCodexPid, 5000);

        const afterKillRes = await clientSigkill2.v1.turns[":turnId"].$get({
          param: { turnId: acceptedKill.turn.turnId },
        });
        assert.equal(afterKillRes.status, 200);
        if (afterKillRes.status !== 200) {
          throw new Error("Expected 200 from afterKillRes");
        }
        const afterKillDetail = await afterKillRes.json();
        assert.equal(afterKillDetail.turn.status, "lost");
        assert.equal(afterKillDetail.turn.error?.code, "process_crashed");
        assert.equal(afterKillDetail.session.summaryStatus, "lost");
        assert.equal(existsSync(threadReadLog), true);

        await clientSigkill2.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: acceptedKill.session.sessionId },
          json: {},
        });
      });
    },
  );

  void it(
    "validates /v1/sessions queries, paginates consistently, and serves lightweight status endpoints without prefetching transcripts",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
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
              matchPrompt: "t1-success",
              resultText: "FIRST_TURN_HISTORICAL_RESULT",
            },
            {
              matchPrompt: "t2-fail",
              failTurn: {
                rpcCode: -32603,
                message: "simulated second turn failure",
              },
            },
          ],
        });

        const client = await envCtx.getDaemonClient();

        // 1. Direct invalid HTTP queries on /v1/sessions must reject cleanly (400 / 422), never fall back or return 200 [].
        const noScopeRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: "/v1/sessions",
        });
        assert.equal(noScopeRes.status, 400);

        const conflictScopeRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions?allRepos=true&cwd=${encodeURIComponent(envCtx.repoDir)}`,
        });
        assert.equal(conflictScopeRes.status, 400);

        const missingDir = path.join(envCtx.rootDir, "does-not-exist");
        const invalidCwdRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions?cwd=${encodeURIComponent(missingDir)}`,
        });
        assert.equal(invalidCwdRes.status, 422);
        assert.equal(
          (JSON.parse(invalidCwdRes.body) as { readonly code: string }).code,
          "INVALID_CWD",
        );

        const badLimitRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: "/v1/sessions?allRepos=true&limit=1001",
        });
        assert.equal(badLimitRes.status, 400);

        const badCursorRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: "/v1/sessions?allRepos=true&cursor=not-a-valid-cursor",
        });
        assert.equal(badCursorRes.status, 400);

        // 2. Create session S1 (0 turns -> created) and S2 (turn1 completed -> idle -> turn2 failed -> closed).
        const s1Res = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(s1Res.status, 201);
        const s1 = (await s1Res.json()).session;
        assert.equal(s1.summaryStatus, "created");

        const s2Res = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(s2Res.status, 201);
        const s2 = (await s2Res.json()).session;

        const t1Send = await client.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId: s2.sessionId },
          json: { prompt: "t1-success" },
        });
        assert.equal(t1Send.status, 201);
        const t1 = (await t1Send.json()).turn;
        await client.v1.turns.wait.$post({
          json: { targets: [t1.turnId], mode: "all", timeoutMs: 5000 },
        });

        const t2Send = await client.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId: s2.sessionId },
          json: { prompt: "t2-fail" },
        });
        assert.equal(t2Send.status, 201);
        const t2 = (await t2Send.json()).turn;
        await client.v1.turns.wait.$post({
          json: { targets: [t2.turnId], mode: "all", timeoutMs: 5000 },
        });

        const closeS2 = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: s2.sessionId },
          json: {},
        });
        assert.equal(closeS2.status, 200);

        // 3. Filter and paginate /v1/sessions.
        const createdFilter = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions?cwd=${encodeURIComponent(envCtx.repoDir)}&status=created`,
        });
        assert.equal(createdFilter.status, 200);
        const createdItems = (
          JSON.parse(createdFilter.body) as {
            readonly items: readonly { readonly sessionId: string }[];
          }
        ).items;
        assert.deepStrictEqual(
          createdItems.map((x) => x.sessionId),
          [s1.sessionId],
        );

        const page1Res = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: "/v1/sessions?allRepos=true&includeClosed=true&limit=1",
        });
        assert.equal(page1Res.status, 200);
        const page1 = JSON.parse(page1Res.body) as {
          readonly items: readonly { readonly sessionId: string }[];
          readonly nextCursor?: string;
        };
        assert.equal(page1.items.length, 1);
        assert.ok(page1.nextCursor !== undefined);

        const page2Res = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions?allRepos=true&includeClosed=true&limit=1&cursor=${encodeURIComponent(page1.nextCursor)}`,
        });
        assert.equal(page2Res.status, 200);
        const page2 = JSON.parse(page2Res.body) as {
          readonly items: readonly { readonly sessionId: string }[];
          readonly nextCursor?: string;
        };
        assert.equal(page2.items.length, 1);
        assert.equal(page2.nextCursor, undefined);
        assert.deepStrictEqual(
          new Set([page1.items[0]?.sessionId, page2.items[0]?.sessionId]),
          new Set([s1.sessionId, s2.sessionId]),
        );

        // 4. Lightweight status endpoints omit transcriptEntries/turns arrays and preserve historical turn results after close.
        const s1StatusRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions/${s1.sessionId}/status`,
        });
        assert.equal(s1StatusRes.status, 200);
        const s1Status = JSON.parse(s1StatusRes.body) as Record<
          string,
          unknown
        >;
        assert.equal(s1Status.kind, "session");
        assert.equal(s1Status.workspaceScope, "session");
        assert.equal("transcriptEntries" in s1Status, false);
        assert.equal("turns" in s1Status, false);
        assert.equal(
          (s1Status.session as { readonly summaryStatus: string })
            .summaryStatus,
          "created",
        );

        const t1StatusRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/turns/${t1.turnId}/status`,
        });
        assert.equal(t1StatusRes.status, 200);
        const t1Status = JSON.parse(t1StatusRes.body) as {
          readonly kind: string;
          readonly workspaceScope: string;
          readonly session: { readonly summaryStatus: string };
          readonly turn: {
            readonly status: string;
            readonly resultText?: string;
          };
          readonly archiveSync?: { readonly scope: string };
        };
        assert.equal(t1Status.kind, "turn");
        assert.equal(t1Status.workspaceScope, "session");
        assert.equal(t1Status.session.summaryStatus, "closed");
        assert.equal(t1Status.turn.status, "completed");
        assert.equal(t1Status.turn.resultText, "FIRST_TURN_HISTORICAL_RESULT");
        assert.equal(t1Status.archiveSync?.scope, "session");
        assert.equal("transcriptEntries" in t1Status, false);
        assert.equal("toolCalls" in t1Status, false);

        const missingStatusRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: "/v1/sessions/ses_missing_999/status",
        });
        assert.equal(missingStatusRes.status, 404);
      });
    },
  );

  void it(
    "protects dispatch-uncertain turns end-to-end across CLI invoke/wait/status/send/close/kill/gc/logs and legacy missing worker_pid",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
          const releaseGatePath = path.join(envCtx.rootDir, "cli-release.gate");
          const promptLogPath = path.join(envCtx.rootDir, "cli-turn-start.log");
          const mockCodexBin = path.join(envCtx.binDir, "codex");

          writeFileSync(
            mockCodexBin,
            `#!${process.execPath} --disable-warning=ExperimentalWarning
import { appendFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const releaseGatePath = ${JSON.stringify(releaseGatePath)};
const promptLogPath = ${JSON.stringify(promptLogPath)};
if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}
let thr = 0;
let trn = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
  }
  if (msg.method === "initialized") return;
  if (msg.method === "account/read") return reply(msg.id, { account: null, requiresOpenaiAuth: false });
  if (msg.method === "config/read") return reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
  if (msg.method === "model/list") {
    return reply(msg.id, {
      data: [{
        id: "m1",
        model: "mock-model",
        displayName: "Mock Model",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
  }
  if (msg.method === "thread/start") {
    thr += 1;
    return reply(msg.id, {
      thread: { id: "thr_cli_" + process.pid + "_" + thr, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  }
  if (msg.method === "turn/start") {
    trn += 1;
    const turnId = "trn_cli_" + process.pid + "_" + trn;
    const tid = msg.params.threadId;
    const cwd = msg.params.cwd;
    const text = msg.params.input?.[0]?.text ?? "";
    appendFileSync(promptLogPath, text + "\\n", "utf8");
    if (text === "kill-unknown" || text === "legacy-missing-pid") {
      // Trigger immediate adapter_stream_disconnected (unknown) without waiting 15s while keeping worker alive.
      process.stdout.write("<<<CORRUPT_CLI_LINE>>>\\n");
      return;
    }
    const file = path.join(cwd, "cli-progress.txt");
    let count = 0;
    const iv = setInterval(() => {
      count += 1;
      appendFileSync(file, text + "-" + count + "\\n", "utf8");
      if (text === "delay-cli-ack" && existsSync(releaseGatePath)) {
        clearInterval(iv);
        reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
        notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_cli", type: "agentMessage", text: "CLI late ACK completed", phase: "final_answer" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
      }
    }, 100);
  }
});
`,
            "utf8",
          );
          chmodSync(mockCodexBin, 0o755);

          const cliPrefix = [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            path.join(packageRoot, "src", "cli.ts"),
          ];
          const runCli = async (args: readonly string[]) =>
            spawnCliProcess({
              executable: process.execPath,
              prefix: cliPrefix,
              args: [...args, "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });

          // 1. CLI invoke --detach starts turn; omit turn/start ACK so it enters unknown.
          const invRes = await runCli([
            "invoke",
            "--harness",
            "codex",
            "--model",
            "mock-model",
            "--workspace",
            "worktree",
            "-p",
            "delay-cli-ack",
            "--detach",
          ]);
          assert.equal(invRes.exitCode, 0, invRes.stderr);
          const invData = JSON.parse(invRes.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly workspace: { readonly worktreePath: string };
            };
          };
          const sessionId = invData.data.sessionId;
          const turnId = invData.data.turnId;
          const wtPath = invData.data.workspace.worktreePath;

          // CLI wait returns promptly with exitCode=1, satisfied=false, unknownTurnIds=[turnId].
          const waitUnk = await runCli(["wait", turnId]);
          assert.equal(waitUnk.exitCode, 1);
          const waitUnkPayload = JSON.parse(waitUnk.stderr) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly unknownTurnIds: readonly string[];
              readonly turns: readonly { readonly status: string }[];
            };
          };
          assert.equal(waitUnkPayload.data.satisfied, false);
          assert.deepStrictEqual(waitUnkPayload.data.unknownTurnIds, [turnId]);
          assert.equal(waitUnkPayload.data.turns[0]?.status, "unknown");

          // CLI status reports unknown, and workspace file keeps updating while protected.
          const statusUnk = await runCli(["status", sessionId]);
          assert.equal(statusUnk.exitCode, 0, statusUnk.stderr);
          const statusUnkData = JSON.parse(statusUnk.stdout) as {
            readonly data: {
              readonly unknownReason?: string;
              readonly latestTurn?: { readonly status: string };
            };
          };
          assert.equal(statusUnkData.data.latestTurn?.status, "unknown");
          assert.equal(
            statusUnkData.data.unknownReason,
            "dispatch_ack_timeout",
          );

          const progressFile = path.join(wtPath, "cli-progress.txt");
          while (!existsSync(progressFile)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const s1 = readFileSync(progressFile, "utf8");
          let s2 = s1;
          const writeDl = Date.now() + 1000;
          while (s2 === s1 && Date.now() < writeDl) {
            await new Promise((r) => setTimeout(r, 25));
            s2 = readFileSync(progressFile, "utf8");
          }
          assert.notEqual(s2, s1);

          // Follow-up send, normal close, and gc must refuse/retain while unknown.
          const sendBlocked = await runCli([
            "send",
            sessionId,
            "-p",
            "blocked-cli",
          ]);
          assert.notEqual(sendBlocked.exitCode, 0);
          const closeBlocked = await runCli(["close", sessionId]);
          assert.notEqual(closeBlocked.exitCode, 0);
          const gcHold = await runCli(["gc"]);
          assert.equal(gcHold.exitCode, 0, gcHold.stderr);
          assert.equal(existsSync(wtPath), true);

          // Release late ACK + completion -> settles ONCE cleanly without re-dispatch.
          writeFileSync(releaseGatePath, "go\n", "utf8");
          const settleDl = Date.now() + 3000;
          while (Date.now() < settleDl) {
            const st = await runCli(["status", turnId]);
            if (st.exitCode === 0) {
              const parsed = JSON.parse(st.stdout) as {
                readonly data: { readonly turn?: { readonly status: string } };
              };
              if (parsed.data.turn?.status === "completed") break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          const waitDone = await runCli(["wait", turnId]);
          assert.equal(waitDone.exitCode, 0, waitDone.stderr);
          const waitDonePayload = JSON.parse(waitDone.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly unknownTurnIds: readonly string[];
              readonly turns: readonly {
                readonly status: string;
                readonly resultText?: string;
                readonly hasTranscriptGap?: boolean;
              }[];
            };
          };
          assert.equal(waitDonePayload.data.satisfied, true);
          assert.deepStrictEqual(waitDonePayload.data.unknownTurnIds, []);
          assert.equal(
            waitDonePayload.data.turns[0]?.resultText,
            "CLI late ACK completed",
          );
          assert.equal(waitDonePayload.data.turns[0]?.hasTranscriptGap, true);

          const logsRes = await runCli(["logs", sessionId, "--tail", "50"]);
          assert.equal(logsRes.exitCode, 0, logsRes.stderr);
          const completedLogs = logsRes.stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly kind: string;
                  readonly data?: {
                    readonly kind?: string;
                    readonly turnId?: string;
                    readonly turnStatus?: string;
                    readonly completeness?: string;
                  };
                },
            )
            .filter(
              (rec) =>
                rec.kind === "record" &&
                rec.data?.turnId === turnId &&
                rec.data?.kind === "turn.status_changed" &&
                rec.data?.turnStatus === "completed",
            );
          assert.equal(completedLogs.length, 1);
          assert.equal(completedLogs[0]?.data?.completeness, "missing_gap");
          assert.equal(
            readFileSync(promptLogPath, "utf8")
              .trim()
              .split("\n")
              .filter((p) => p === "delay-cli-ack").length,
            1,
          );

          const closeClean = await runCli([
            "close",
            sessionId,
            "--keep-worktree",
          ]);
          assert.equal(closeClean.exitCode, 0, closeClean.stderr);

          // 2. Unknown turn terminated explicitly via `star kill` -> `aborted`.
          const invKill = await runCli([
            "invoke",
            "--harness",
            "codex",
            "--model",
            "mock-model",
            "--workspace",
            "worktree",
            "-p",
            "kill-unknown",
            "--detach",
          ]);
          assert.equal(invKill.exitCode, 0, invKill.stderr);
          const killInvData = JSON.parse(invKill.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          };
          const waitKillUnk = await runCli(["wait", killInvData.data.turnId]);
          assert.equal(waitKillUnk.exitCode, 1);
          const killed = await runCli(["kill", killInvData.data.sessionId]);
          assert.equal(killed.exitCode, 0, killed.stderr);
          const killedPayload = JSON.parse(killed.stdout) as {
            readonly data: {
              readonly session: { readonly lifecycle: string };
            };
          };
          assert.equal(killedPayload.data.session.lifecycle, "aborted");

          // 3. Historical turn row missing worker_pid must stay `unknown` on restart and refuse fabricated stopped conclusions.
          const legInv = await runCli([
            "invoke",
            "--harness",
            "codex",
            "--model",
            "mock-model",
            "--workspace",
            "inherit",
            "-p",
            "legacy-missing-pid",
            "--detach",
          ]);
          assert.equal(legInv.exitCode, 0, legInv.stderr);
          const legInvData = JSON.parse(legInv.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          };
          const waitLegUnk = await runCli(["wait", legInvData.data.turnId]);
          assert.equal(waitLegUnk.exitCode, 1);

          await envCtx.stopDaemonGracefully();
          const db = new DatabaseSync(
            path.join(envCtx.stateDir, "star.sqlite"),
          );
          let stalePid: number | undefined;
          let stalePgid: number | undefined;
          try {
            const row = db
              .prepare(
                "SELECT worker_pid, worker_pgid FROM turns WHERE turn_id = ?",
              )
              .get(legInvData.data.turnId) as
              | {
                  readonly worker_pid?: number | null;
                  readonly worker_pgid?: number | null;
                }
              | undefined;
            stalePid =
              typeof row?.worker_pid === "number" ? row.worker_pid : undefined;
            stalePgid =
              typeof row?.worker_pgid === "number"
                ? row.worker_pgid
                : undefined;
            db.prepare(
              `UPDATE turns SET
                worker_pid = NULL,
                worker_pgid = NULL,
                worker_started_at = NULL,
                worker_start_ticks = NULL,
                status = 'unknown',
                dispatch_state = 'uncertain'
               WHERE turn_id = ?`,
            ).run(legInvData.data.turnId);
          } finally {
            db.close();
          }
          if (
            stalePgid !== undefined &&
            stalePgid > 1 &&
            stalePgid !== process.pid
          ) {
            try {
              process.kill(-stalePgid, "SIGKILL");
            } catch {
              // Ignore exited process group.
            }
          }
          if (
            stalePid !== undefined &&
            stalePid > 1 &&
            stalePid !== process.pid
          ) {
            await waitForPidExit(stalePid, 2000);
          }

          const legacyStatus = await runCli([
            "status",
            legInvData.data.sessionId,
          ]);
          assert.equal(legacyStatus.exitCode, 0, legacyStatus.stderr);
          const legacyData = JSON.parse(legacyStatus.stdout) as {
            readonly data: {
              readonly latestTurn?: { readonly status: string };
            };
          };
          assert.equal(legacyData.data.latestTurn?.status, "unknown");

          const legacyForceClose = await runCli([
            "close",
            legInvData.data.sessionId,
            "--force",
          ]);
          assert.notEqual(
            legacyForceClose.exitCode,
            0,
            "Must refuse forced close when missing worker_pid prevents confirming stop",
          );
        },
      );
    },
  );

  void it(
    "filters milestones by turnId before tail, auto-ends turn-scoped SSE, validates bounds, and emits daemon_stopping control frame on SIGTERM",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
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
              matchPrompt: "turn-one-slow",
              delayMs: 250,
              resultText: "TURN_ONE_DONE",
            },
            {
              matchPrompt: "turn-two-fast",
              resultText: "TURN_TWO_DONE",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();

        // Create two sessions to test cross-session turn mismatch.
        const sOtherRes = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(sOtherRes.status, 201);
        const sOther = (await sOtherRes.json()).session;

        // Start turn 1 on target session and subscribe to turn 1 via /v1/turns/:turnId/milestones?follow=true.
        const inv1Res = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-one-slow",
          },
        });
        assert.equal(inv1Res.status, 201);
        const inv1 = await inv1Res.json();

        const turnSseRes = await client.v1.turns[":turnId"].milestones.$get({
          param: { turnId: inv1.turn.turnId },
          query: { follow: "true" },
        });
        assert.equal(turnSseRes.status, 200);
        assert.ok(turnSseRes.body !== null);

        const turn1StreamEvents: {
          readonly sequence: number;
          readonly turnId?: string;
          readonly kind: string;
          readonly turnStatus?: string;
        }[] = [];
        for await (const frame of parseSseStream(turnSseRes.body)) {
          assert.equal(frame.event, "milestone");
          turn1StreamEvents.push(
            JSON.parse(frame.data) as {
              readonly sequence: number;
              readonly turnId?: string;
              readonly kind: string;
              readonly turnStatus?: string;
            },
          );
        }
        assert.ok(turn1StreamEvents.length >= 2);
        assert.equal(
          turn1StreamEvents.every((e) => e.turnId === inv1.turn.turnId),
          true,
        );
        assert.equal(turn1StreamEvents.at(-1)?.kind, "turn.status_changed");
        assert.equal(turn1StreamEvents.at(-1)?.turnStatus, "completed");

        // Send turn 2 on the still-open session.
        const send2Res = await client.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId: inv1.session.sessionId },
          json: { prompt: "turn-two-fast" },
        });
        assert.equal(send2Res.status, 201);
        const turn2 = (await send2Res.json()).turn;
        await client.v1.turns.wait.$post({
          json: { targets: [turn2.turnId], mode: "all", timeoutMs: 5000 },
        });

        // Querying T1 with tail=1 after T2 completed must return only T1's final milestone.
        const t1Tail1 = await client.v1.sessions[":sessionId"].milestones.$get({
          param: { sessionId: inv1.session.sessionId },
          query: { turnId: inv1.turn.turnId, tail: "1", follow: "false" },
        });
        assert.equal(t1Tail1.status, 200);
        const t1Tail1Body = milestonesListResponseSchema.parse(
          await t1Tail1.json(),
        );
        assert.equal(t1Tail1Body.items.length, 1);
        assert.equal(t1Tail1Body.items[0]?.turnId, inv1.turn.turnId);
        assert.equal(t1Tail1Body.items[0]?.kind, "turn.status_changed");

        // Cross-session turnId mismatch must return 409 TURN_SESSION_MISMATCH.
        const mismatchRes = await rawUnixHttpRequest({
          socketPath: envCtx.socketPath,
          method: "GET",
          path: `/v1/sessions/${sOther.sessionId}/milestones?turnId=${inv1.turn.turnId}`,
        });
        assert.equal(mismatchRes.status, 409);
        assert.equal(
          (JSON.parse(mismatchRes.body) as { readonly code: string }).code,
          "TURN_SESSION_MISMATCH",
        );

        // Oversized tail and invalid afterSeq must return 400 VALIDATION_ERROR.
        for (const badQuery of [
          "tail=1000000000000000000000",
          "tail=0",
          "tail=1000001",
          "afterSeq=-1",
          "afterSeq=1000000000000000000000",
        ]) {
          const badRes = await rawUnixHttpRequest({
            socketPath: envCtx.socketPath,
            method: "GET",
            path: `/v1/sessions/${inv1.session.sessionId}/milestones?${badQuery}`,
          });
          assert.equal(
            badRes.status,
            400,
            `Expected 400 for query ${badQuery}, got ${String(badRes.status)}`,
          );
        }

        // Open a session-level live follow on the now-idle open session, then SIGTERM the daemon.
        const diag = await envCtx.readDiagnostics();
        assert.ok(diag !== undefined);

        const openFollowRes = await client.v1.sessions[
          ":sessionId"
        ].milestones.$get({
          param: { sessionId: inv1.session.sessionId },
          query: { follow: "true", tail: "2" },
        });
        assert.equal(openFollowRes.status, 200);
        assert.ok(openFollowRes.body !== null);

        const receivedFrames: {
          readonly event: string | undefined;
          readonly data: Record<string, unknown>;
        }[] = [];

        const readerPromise = (async () => {
          for await (const frame of parseSseStream(openFollowRes.body!)) {
            receivedFrames.push({
              event: frame.event,
              data: JSON.parse(frame.data) as Record<string, unknown>,
            });
          }
        })();

        // Wait until subscriber is registered before sending SIGTERM.
        const subWaitDeadline = Date.now() + 3000;
        while (Date.now() < subWaitDeadline) {
          const d = await envCtx.readDiagnostics();
          if ((d?.activeLogSubscribers ?? 0) >= 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        const sigtermAt = Date.now();
        process.kill(diag.pid, "SIGTERM");
        await readerPromise;

        // Daemon must exit promptly (not hung by open SSE stream).
        const exitDeadline = Date.now() + 3000;
        let alive = true;
        while (Date.now() < exitDeadline) {
          try {
            process.kill(diag.pid, 0);
            await new Promise((r) => setTimeout(r, 20));
          } catch {
            alive = false;
            break;
          }
        }
        assert.equal(alive, false, "Idle daemon must exit promptly on SIGTERM");
        assert.ok(Date.now() - sigtermAt < 3000);

        const controlFrame = receivedFrames.at(-1);
        assert.equal(controlFrame?.event, "control");
        assert.equal(controlFrame?.data.type, "daemon_stopping");
        assert.equal(controlFrame?.data.sessionId, inv1.session.sessionId);
        const milestoneFrames = receivedFrames.filter(
          (f) => f.event === "milestone",
        );
        assert.equal(milestoneFrames.length, 2);
        assert.equal(
          controlFrame?.data.lastSeq,
          milestoneFrames.at(-1)?.data.sequence,
        );
      });
    },
  );

  void it(
    "omits redundant daemon_stopping frames on already-ended streams and emits a single sanitized JSON SSE error frame on stream failures",
    { timeout: 30_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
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
          turns: [{ matchPrompt: "ended-turn", resultText: "ENDED_TURN_OK" }],
        });

        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        const storage = new StarStorage({
          dbPath,
          stateDir: envCtx.stateDir,
          nodeId: "node-sse-check",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: envCtx.env,
          dbInitMs: 1,
        });
        const app = createDaemonApp(coordinator);

        try {
          const invOutcome = await coordinator.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "ended-turn",
          });
          assert.equal(invOutcome.ok, true);
          if (!invOutcome.ok) {
            return;
          }
          const sessionId = invOutcome.body.session.sessionId;
          const turnId = invOutcome.body.turn.turnId;

          await coordinator.waitForTurns({
            targets: [turnId],
            mode: "all",
            timeoutMs: 5000,
          });
          const closeOutcome = await coordinator.closeSession(sessionId, {});
          assert.equal(closeOutcome.ok, true);

          // Create an additional open session whose milestone row will be corrupted for raw wire error check.
          const badSessionOutcome = await coordinator.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          });
          assert.equal(badSessionOutcome.ok, true);
          if (!badSessionOutcome.ok) {
            return;
          }
          const badSessionId = badSessionOutcome.body.session.sessionId;

          const db = new DatabaseSync(dbPath, { timeout: 5000 });
          try {
            db.prepare(
              "UPDATE milestones SET kind = ? WHERE session_id = ?",
            ).run("corrupted_wire_kind", badSessionId);
          } finally {
            db.close();
          }

          // Mark daemon shutting down AFTER turn/session already naturally reached terminal state.
          coordinator.markShuttingDown();

          const readFrames = async (urlPath: string) => {
            const res = await app.request(urlPath);
            assert.equal(res.status, 200);
            assert.ok(res.body !== null);
            const frames: {
              readonly event: string | undefined;
              readonly data: string;
            }[] = [];
            for await (const frame of parseSseStream(res.body)) {
              frames.push({ event: frame.event, data: frame.data });
            }
            return frames;
          };

          const turnFrames = await readFrames(
            `/v1/turns/${turnId}/milestones?follow=true`,
          );
          assert.equal(
            turnFrames.some((f) => f.event === "control"),
            false,
            `Unexpected control frame on already-terminal turn stream: ${JSON.stringify(turnFrames)}`,
          );
          const lastTurnEvent = milestoneEventSchema.parse(
            JSON.parse(turnFrames.at(-1)!.data),
          );
          assert.equal(lastTurnEvent.kind, "turn.status_changed");
          assert.equal(lastTurnEvent.turnStatus, "completed");

          const sessionFrames = await readFrames(
            `/v1/sessions/${sessionId}/milestones?follow=true`,
          );
          assert.equal(
            sessionFrames.some((f) => f.event === "control"),
            false,
            `Unexpected control frame on already-closed session stream: ${JSON.stringify(sessionFrames)}`,
          );
          const lastSessionEvent = milestoneEventSchema.parse(
            JSON.parse(sessionFrames.at(-1)!.data),
          );
          assert.equal(lastSessionEvent.kind, "session.closed");

          // Raw wire check for server error during SSE follow=true: exactly 1 sanitized JSON `event: error` frame.
          const errFrames = await readFrames(
            `/v1/sessions/${badSessionId}/milestones?follow=true`,
          );
          assert.equal(errFrames.length, 1);
          assert.equal(errFrames[0]?.event, "error");
          const errBody = daemonErrorBodySchema.parse(
            JSON.parse(errFrames[0].data),
          );
          assert.equal(errBody.code, "MILESTONE_STREAM_ERROR");
          assert.equal(errBody.message.includes("corrupted_wire_kind"), false);
          assert.equal(errBody.message.includes("sqlite.ts"), false);
        } finally {
          await coordinator.shutdown();
        }
      });
    },
  );
});
