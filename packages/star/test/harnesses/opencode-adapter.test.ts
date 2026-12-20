import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

import { OpenCodeAdapter } from "../../src/adapters/opencode-adapter.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import { runSharedAdapterContractSuite } from "../support/adapter-behavior-suite.ts";
import { startFakeChatCompletionsServer } from "../support/fake-chat-completions-server.ts";
import {
  buildOpenCodeConfigContent,
  withIsolatedOpenCodeTestEnv,
} from "../support/opencode-test-env.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

void describe(`OpenCodeAdapter driving real opencode v${pinnedHarnessVersions.opencode.version}`, () => {
  void it(
    "passes shared adapter contract suite and exits cleanly on stdin close",
    { timeout: 60_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      try {
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "star-one",
              name: "Star One",
              baseUrl: `${fakeServer.urlForPrefix("/one")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Shared One",
                  reasoning: true,
                  toolCall: true,
                  variants: ["high", "low"],
                  cost: { input: 2, output: 6, cache: { read: 0.2, write: 0 } },
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "memory" },
          async (envCtx) => {
            let sawRetryOnce = false;
            let capturedServerPid: number | undefined;
            let capturedTermination:
              | ReturnType<OpenCodeAdapter["getLastLeaseTermination"]>
              | undefined;

            fakeServer.setHandler((ctx) => {
              if (ctx.request.messages.at(-1)?.role === "tool") {
                return {
                  text: "Contract tool completed cleanly",
                  usage: {
                    prompt_tokens: 24,
                    cached_tokens: 4,
                    completion_tokens: 10,
                    reasoning_tokens: 2,
                    total_tokens: 34,
                  },
                };
              }
              if (ctx.latestUserText === "contract-shell-write") {
                return {
                  reasoningDeltas: ["Preparing file write"],
                  toolCalls: [
                    {
                      id: `call_write_${String(ctx.seq)}`,
                      name: "write",
                      arguments: {
                        path: "shared-contract/file.txt",
                        content: "shared-contract\n",
                      },
                    },
                  ],
                  usage: {
                    prompt_tokens: 20,
                    completion_tokens: 12,
                    total_tokens: 32,
                  },
                };
              }
              if (ctx.latestUserText === "contract-will-retry") {
                if (!sawRetryOnce) {
                  sawRetryOnce = true;
                  return {
                    httpError: {
                      status: 429,
                      headers: { "retry-after-ms": "40" },
                      body: {
                        error: {
                          message: "Transient rate limit",
                          type: "rate_limit_error",
                        },
                      },
                    },
                  };
                }
                return {
                  text: "Retry recovered cleanly",
                  usage: {
                    prompt_tokens: 18,
                    completion_tokens: 7,
                    total_tokens: 25,
                  },
                };
              }
              if (ctx.latestUserText === "contract-hang-interrupt") {
                return {
                  reasoningDeltas: ["Reasoning before interrupt"],
                  textDeltas: ["Partial commentary before interrupt"],
                  toolCalls: [
                    {
                      id: `call_hang_${String(ctx.seq)}`,
                      name: "shell",
                      arguments: { command: "sleep 30" },
                    },
                  ],
                  usage: {
                    prompt_tokens: 15,
                    completion_tokens: 8,
                    total_tokens: 23,
                  },
                };
              }
              return {
                text: "Cold resume handled cleanly",
                usage: {
                  prompt_tokens: 30,
                  cached_tokens: 6,
                  completion_tokens: 11,
                  reasoning_tokens: 3,
                  total_tokens: 41,
                },
              };
            });

            await runSharedAdapterContractSuite({
              harness: "opencode",
              model: "star-one/same/id",
              cwd: envCtx.repoDir,
              createAdapterInstance: async () => {
                const adapter = new OpenCodeAdapter({
                  daemonEnv: envCtx.env,
                });
                return {
                  adapter,
                  shutdown: async () => {
                    const stats = adapter.getWorkerPoolStats();
                    if (stats.managedProcesses[0]?.pid !== undefined) {
                      capturedServerPid = stats.managedProcesses[0].pid;
                    }
                    await adapter.shutdown();
                    capturedTermination = adapter.getLastLeaseTermination();
                  },
                };
              },
              skipColdResume: true,
              shellWriteCheck: {
                prompt: "contract-shell-write",
                relativePath: "shared-contract/file.txt",
                expectedContent: "shared-contract\n",
              },
              willRetryPrompt: "contract-will-retry",
              interruptPrompt: "contract-hang-interrupt",
              resumePrompt: "contract-cold-resume",
              onInterruptWorkerAttached: (worker) => {
                if (worker.pid !== undefined) {
                  capturedServerPid = worker.pid;
                }
              },
              didObserveInterruptTerminalCompletion: (events) =>
                events.some(
                  (ev) =>
                    ev.kind === "tool_call" &&
                    ev.status === "interrupted" &&
                    ev.completeness === "partial_interrupted",
                ),
            });

            if (capturedServerPid !== undefined) {
              assert.equal(
                isPidAlive(capturedServerPid),
                false,
                `Expected opencode serve PID ${String(capturedServerPid)} to exit cleanly on stdin close`,
              );
            }
            assert.ok(capturedTermination !== undefined);
            assert.equal(capturedTermination.code, 0);
            assert.equal(capturedTermination.signal, null);
            assert.equal(
              capturedTermination.forcedKill,
              false,
              "Expected resident opencode serve to exit cleanly via stdin EOF without SIGKILL fallback",
            );
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    "isolates dual providers sharing same/id across concurrent workspaces and blocks variant borrowing",
    { timeout: 60_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      try {
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "star-one",
              name: "Star One",
              baseUrl: `${fakeServer.urlForPrefix("/one")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star One Model",
                  reasoning: true,
                  toolCall: true,
                  variants: ["high"],
                },
              ],
            },
            {
              id: "star-two",
              name: "Star Two",
              baseUrl: `${fakeServer.urlForPrefix("/two")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star Two Model",
                  reasoning: false,
                  toolCall: true,
                  variants: [],
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "memory", extraRepoCount: 1 },
          async (envCtx) => {
            const repoA = envCtx.repoDir;
            const repoB = envCtx.extraRepoDirs[0]!;

            fakeServer.setHandler((ctx) => ({
              text: `${ctx.request.providerPrefix}:${ctx.latestUserText}`,
              usage: {
                prompt_tokens: 16,
                completion_tokens: 8,
                total_tokens: 24,
              },
            }));

            const adapter = new OpenCodeAdapter({ daemonEnv: envCtx.env });
            let memoryServerPid: number | undefined;
            try {
              const probeA = await adapter.probe(repoA);
              assert.equal(probeA.health.status, "ready");
              const m1 = probeA.models.find(
                (m) => m.model === "star-one/same/id",
              );
              const m2 = probeA.models.find(
                (m) => m.model === "star-two/same/id",
              );
              assert.ok(m1 !== undefined && m2 !== undefined);
              assert.deepStrictEqual(m1.supportedEfforts, ["high"]);
              assert.deepStrictEqual(m2.supportedEfforts, []);

              // Must NEVER borrow `high` from star-one onto star-two!
              const borrowed = await adapter.runTurn(
                {
                  sessionId: "sess_borrow_variant",
                  turnId: "turn_borrow_variant",
                  target: {
                    harness: "opencode",
                    model: "star-two/same/id",
                    effort: "high",
                  },
                  prompt: "should-reject",
                  cwd: repoB,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(borrowed.status, "failed");
              assert.equal(
                fakeServer.recordedRequests.filter((r) => r.hasTools).length,
                0,
              );

              // Concurrently run first turn on star-one (repoA, effort=high) and star-two (repoB, omitted effort).
              const eventsOne1: HarnessStreamEvent[] = [];
              const eventsTwo1: HarnessStreamEvent[] = [];
              const [outOne1, outTwo1] = await Promise.all([
                adapter.runTurn(
                  {
                    sessionId: "sess_one",
                    turnId: "turn_one_1",
                    target: {
                      harness: "opencode",
                      model: "star-one/same/id",
                      effort: "high",
                    },
                    prompt: "alpha-one",
                    cwd: repoA,
                    tracingEnabled: true,
                  },
                  (ev) => eventsOne1.push(ev),
                  (worker) => {
                    if (worker.pid !== undefined) {
                      memoryServerPid = worker.pid;
                    }
                  },
                ),
                adapter.runTurn(
                  {
                    sessionId: "sess_two",
                    turnId: "turn_two_1",
                    target: { harness: "opencode", model: "star-two/same/id" },
                    prompt: "beta-two",
                    cwd: repoB,
                    tracingEnabled: true,
                  },
                  (ev) => eventsTwo1.push(ev),
                ),
              ]);

              assert.equal(outOne1.status, "completed");
              assert.equal(outTwo1.status, "completed");
              assert.equal(outOne1.observedTarget?.provider, "star-one");
              assert.equal(outOne1.observedTarget?.model, "star-one/same/id");
              assert.equal(outTwo1.observedTarget?.provider, "star-two");
              assert.equal(outTwo1.observedTarget?.model, "star-two/same/id");
              assert.ok(outOne1.observedTarget?.nativeSessionId !== undefined);
              assert.ok(outTwo1.observedTarget?.nativeSessionId !== undefined);

              // Continuation turns on both concurrent sessions must keep routing to their respective prefixes!
              const [outOne2, outTwo2] = await Promise.all([
                adapter.runTurn(
                  {
                    sessionId: "sess_one",
                    turnId: "turn_one_2",
                    nativeSessionId: outOne1.observedTarget.nativeSessionId,
                    target: {
                      harness: "opencode",
                      model: "star-one/same/id",
                      effort: "high",
                    },
                    prompt: "alpha-two",
                    cwd: repoA,
                    tracingEnabled: false,
                  },
                  () => {},
                ),
                adapter.runTurn(
                  {
                    sessionId: "sess_two",
                    turnId: "turn_two_2",
                    nativeSessionId: outTwo1.observedTarget.nativeSessionId,
                    target: { harness: "opencode", model: "star-two/same/id" },
                    prompt: "beta-two-follow",
                    cwd: repoB,
                    tracingEnabled: false,
                  },
                  () => {},
                ),
              ]);

              assert.equal(outOne2.status, "completed");
              assert.equal(outTwo2.status, "completed");
              assert.equal(outOne2.observedTarget?.provider, "star-one");
              assert.equal(outTwo2.observedTarget?.provider, "star-two");

              const agentRequests = fakeServer.recordedRequests.filter(
                (r) => r.hasTools,
              );
              const oneReqs = agentRequests.filter(
                (r) => r.providerPrefix === "/one",
              );
              const twoReqs = agentRequests.filter(
                (r) => r.providerPrefix === "/two",
              );
              assert.equal(oneReqs.length, 2);
              assert.equal(twoReqs.length, 2);
              assert.ok(oneReqs.every((r) => r.model === "same/id"));
              assert.ok(twoReqs.every((r) => r.model === "same/id"));
              assert.ok(
                twoReqs.every((r) => r.reasoningEffort === undefined),
                "star-two must never receive star-one reasoning_effort",
              );

              const oneUsage = eventsOne1.find(
                (
                  e,
                ): e is Extract<
                  HarnessStreamEvent,
                  { readonly kind: "usage" }
                > => e.kind === "usage",
              );
              assert.equal(oneUsage?.provider, "star-one");
              assert.equal(oneUsage?.model, "star-one/same/id");
              assert.equal(oneUsage?.tokens?.inputTokens, 16);
              assert.equal(oneUsage?.tokens?.outputTokens, 8);
              assert.equal(oneUsage?.cost?.source, "harness_reported_unknown");
            } finally {
              await adapter.shutdown();
              const memoryTerm = adapter.getLastLeaseTermination();
              assert.equal(memoryTerm?.code, 0);
              assert.equal(memoryTerm?.signal, null);
              assert.equal(memoryTerm?.forcedKill, false);
              if (memoryServerPid !== undefined) {
                assert.equal(
                  isPidAlive(memoryServerPid),
                  false,
                  "Expected :memory: opencode serve PID to exit cleanly on stdin close",
                );
              }
            }
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    "cascades interrupt across background child jobs and supports follow-up resume cleanly",
    { timeout: 60_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      try {
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "star-one",
              name: "Star One",
              baseUrl: `${fakeServer.urlForPrefix("/one")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star One Model",
                  reasoning: false,
                  toolCall: true,
                  variants: ["high"],
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "file" },
          async (envCtx) => {
            fakeServer.setHandler((ctx) => {
              if (ctx.request.messages.at(-1)?.role === "tool") {
                return {
                  hangUntilAborted: true,
                  textDeltas: ["Waiting after launching subagent"],
                };
              }
              if (ctx.latestUserText === "launch-child") {
                return {
                  toolCalls: [
                    {
                      id: `call_sub_${String(ctx.seq)}`,
                      name: "subagent",
                      arguments: {
                        agent: "general",
                        description: "slow background task",
                        prompt: "SLEEP_CHILD",
                      },
                    },
                  ],
                };
              }
              if (ctx.latestUserText.includes("SLEEP_CHILD")) {
                return { hangUntilAborted: true };
              }
              return { text: "Recovered after cascade interrupt" };
            });

            const adapter = new OpenCodeAdapter({ daemonEnv: envCtx.env });
            try {
              let toolStartedResolve: (() => void) | undefined;
              const toolStarted = new Promise<void>((resolve) => {
                toolStartedResolve = resolve;
              });
              let observedNativeId: string | undefined;

              const turn1Promise = adapter.runTurn(
                {
                  sessionId: "sess_cascade",
                  turnId: "turn_cascade_1",
                  target: { harness: "opencode", model: "star-one/same/id" },
                  prompt: "launch-child",
                  cwd: envCtx.repoDir,
                  tracingEnabled: true,
                },
                (ev) => {
                  if (
                    ev.kind === "observed_target" &&
                    ev.observedTarget.nativeSessionId !== undefined
                  ) {
                    observedNativeId = ev.observedTarget.nativeSessionId;
                  }
                  if (ev.kind === "tool_call" && ev.status === "started") {
                    toolStartedResolve?.();
                  }
                },
              );

              await toolStarted;
              // Allow OpenCode to register the spawned subagent background job before interrupting.
              await new Promise((resolve) => setTimeout(resolve, 250));
              await adapter.interruptTurn("turn_cascade_1");
              const outcome1 = await turn1Promise;
              assert.equal(outcome1.status, "interrupted");
              assert.ok(observedNativeId !== undefined);

              // Follow-up turn on the interrupted session completes without stray child wakeups.
              const followOutcome = await adapter.runTurn(
                {
                  sessionId: "sess_cascade",
                  turnId: "turn_cascade_2",
                  nativeSessionId: observedNativeId,
                  target: { harness: "opencode", model: "star-one/same/id" },
                  prompt: "after-interrupt-check",
                  cwd: envCtx.repoDir,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(followOutcome.status, "completed");
              assert.equal(
                followOutcome.resultText,
                "Recovered after cascade interrupt",
              );
            } finally {
              await adapter.shutdown();
            }
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    "recovers cold session across process restarts using persistent SQLite OPENCODE_DB",
    { timeout: 60_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      try {
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "star-one",
              name: "Star One",
              baseUrl: `${fakeServer.urlForPrefix("/one")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star One Model",
                  reasoning: false,
                  toolCall: true,
                  variants: ["high"],
                },
              ],
            },
            {
              id: "star-two",
              name: "Star Two",
              baseUrl: `${fakeServer.urlForPrefix("/two")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star Two Model",
                  reasoning: false,
                  toolCall: true,
                  variants: [],
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "file" },
          async (envCtx) => {
            fakeServer.setHandler((ctx) => {
              const allMessagesText = JSON.stringify(ctx.request.messages);
              if (ctx.latestUserText === "remember canary") {
                return { text: "Stored canary: STAR_COLD_OPENCODE_991" };
              }
              return {
                text: allMessagesText.includes("STAR_COLD_OPENCODE_991")
                  ? "Confirmed: STAR_COLD_OPENCODE_991"
                  : "MISSING_CONTEXT",
              };
            });

            let nativeSessionId: string | undefined;
            const adapter1 = new OpenCodeAdapter({ daemonEnv: envCtx.env });
            try {
              const out1 = await adapter1.runTurn(
                {
                  sessionId: "sess_cold_file",
                  turnId: "turn_cold_1",
                  target: { harness: "opencode", model: "star-one/same/id" },
                  prompt: "remember canary",
                  cwd: envCtx.repoDir,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(out1.status, "completed");
              assert.equal(out1.observedTarget?.provider, "star-one");
              nativeSessionId = out1.observedTarget?.nativeSessionId;
              assert.ok(nativeSessionId !== undefined);
            } finally {
              await adapter1.shutdown();
              const fileTerm1 = adapter1.getLastLeaseTermination();
              assert.equal(fileTerm1?.code, 0);
              assert.equal(fileTerm1?.signal, null);
              assert.equal(fileTerm1?.forcedKill, false);
            }

            // Brand new OpenCodeAdapter & child `opencode serve` process booting strictly from persistent SQLite DB.
            fakeServer.clearRequests();
            const adapter2 = new OpenCodeAdapter({ daemonEnv: envCtx.env });
            try {
              const out2 = await adapter2.runTurn(
                {
                  sessionId: "sess_cold_file",
                  turnId: "turn_cold_2",
                  nativeSessionId,
                  target: { harness: "opencode", model: "star-one/same/id" },
                  prompt: "recall canary",
                  cwd: envCtx.repoDir,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(out2.status, "completed");
              assert.equal(out2.observedTarget?.provider, "star-one");
              assert.equal(out2.observedTarget?.model, "star-one/same/id");
              assert.equal(
                out2.resultText,
                "Confirmed: STAR_COLD_OPENCODE_991",
              );

              const resumeReqs = fakeServer.recordedRequests.filter(
                (r) => r.hasTools,
              );
              assert.equal(resumeReqs.length, 1);
              assert.equal(resumeReqs[0]?.providerPrefix, "/one");
              assert.equal(resumeReqs[0]?.model, "same/id");
            } finally {
              await adapter2.shutdown();
            }
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    "fails cold resume for a nonexistent nativeSessionId without contacting the Fake LLM",
    { timeout: 60_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      try {
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "star-one",
              name: "Star One",
              baseUrl: `${fakeServer.urlForPrefix("/one")}/v1`,
              models: [
                {
                  id: "same/id",
                  name: "Star One Model",
                  reasoning: false,
                  toolCall: true,
                  variants: [],
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "file" },
          async (envCtx) => {
            fakeServer.clearRequests();
            const adapter = new OpenCodeAdapter({ daemonEnv: envCtx.env });
            try {
              const missingResume = await adapter.runTurn(
                {
                  sessionId: "ses_oc_missing_resume",
                  turnId: "trn_oc_missing_resume",
                  nativeSessionId: "ses_does_not_exist_999",
                  target: { harness: "opencode", model: "star-one/same/id" },
                  prompt: "must-not-reach-llm",
                  cwd: envCtx.repoDir,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(missingResume.status, "failed");
              assert.equal(missingResume.error?.code, "not_found");
              assert.equal(missingResume.nativeContextRecoverable, false);
              assert.equal(fakeServer.recordedRequests.length, 0);
            } finally {
              await adapter.shutdown();
            }
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );
});
