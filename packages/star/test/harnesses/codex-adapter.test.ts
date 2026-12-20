import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import type {
  HarnessStreamEvent,
  HarnessWorkerHandle,
} from "../../src/adapters/types.ts";
import { runSharedAdapterContractSuite } from "../support/adapter-behavior-suite.ts";
import {
  buildFakeCodexConfigOverrides,
  codexIsolationDisableFlags,
  withIsolatedCodexTestEnv,
  withPackageTempDir,
  writeSyntheticCodexAuthFile,
} from "../support/codex-test-env.ts";
import { startFakeResponsesServer } from "../support/fake-responses-server.ts";

void describe("CodexAdapter probe, lifecycle, tools, interrupt, resume, usage, and rateLimits", () => {
  void it("probes not_found, spawn_failed, auth_failed, and dynamic model/list catalog cleanly", async (t) => {
    // 1. not_found when PATH lacks codex
    const notFoundAdapter = new CodexAdapter({
      daemonEnv: { ...process.env, PATH: "/tmp/star-nonexistent-codex-bin" },
      pool: new StdioWorkerPool(),
      disableFeatures: codexIsolationDisableFlags,
    });
    const notFoundOutcome = await notFoundAdapter.probe(process.cwd());
    assert.equal(notFoundOutcome.health.status, "not_found");
    assert.deepStrictEqual(notFoundOutcome.models, []);

    // 2. spawn_failed when codex binary exits immediately
    await withPackageTempDir("codex-bad-bin-", async (binDir) => {
      const badBin = path.join(binDir, "codex");
      writeFileSync(badBin, "#!/bin/sh\nexit 127\n", "utf8");
      chmodSync(badBin, 0o755);

      const spawnFailAdapter = new CodexAdapter({
        daemonEnv: { ...process.env, PATH: binDir },
        pool: new StdioWorkerPool(),
        disableFeatures: codexIsolationDisableFlags,
      });
      const spawnFailOutcome = await spawnFailAdapter.probe(process.cwd());
      assert.equal(spawnFailOutcome.health.status, "spawn_failed");
      assert.deepStrictEqual(spawnFailOutcome.models, []);
    });

    // 3. auth_failed when CODEX_HOME is empty and requiresOpenaiAuth is true (no fake provider)
    await withIsolatedCodexTestEnv(t, {}, async (envCtx) => {
      const authFailAdapter = new CodexAdapter({
        daemonEnv: {
          PATH: envCtx.env.PATH,
          HOME: envCtx.env.HOME,
          CODEX_HOME: envCtx.codexHome,
        },
        pool: new StdioWorkerPool(),
        disableFeatures: codexIsolationDisableFlags,
      });
      const authFailOutcome = await authFailAdapter.probe(envCtx.repoDir);
      assert.equal(authFailOutcome.health.status, "auth_failed");
      assert.equal(authFailOutcome.health.version, envCtx.codexVersion);
      assert.deepStrictEqual(authFailOutcome.models, []);
    });

    // 4. ready with local fake provider (requires_openai_auth=false): enumerates models dynamically
    const fakeServer = await startFakeResponsesServer();
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
          }),
        },
        async (envCtx) => {
          const readyAdapter = new CodexAdapter({
            daemonEnv: envCtx.env,
            pool: new StdioWorkerPool(),
          });
          const readyOutcome = await readyAdapter.probe(envCtx.repoDir);
          assert.equal(readyOutcome.health.status, "ready");
          assert.equal(readyOutcome.health.version, envCtx.codexVersion);
          assert.ok(readyOutcome.models.length > 0);
          assert.ok(
            readyOutcome.models.every(
              (m) =>
                m.harness === "codex" &&
                m.model.length > 0 &&
                Array.isArray(m.supportedEfforts),
            ),
          );
          const withEfforts = readyOutcome.models.find(
            (m) => m.supportedEfforts.length > 0,
          );
          assert.ok(withEfforts !== undefined);
        },
      );
    } finally {
      await fakeServer.close();
    }
  });

  void it("reads account/rateLimits/read dynamically across changing primary windowDurationMins", async (t) => {
    const fakeServer = await startFakeResponsesServer({
      whamUsage: {
        planType: "plus",
        allowed: true,
        limitReached: false,
        primary: {
          usedPercent: 22,
          windowDurationMins: 300,
          resetsAtSec: 1_797_200_000,
        },
        secondary: {
          usedPercent: 9,
          windowDurationMins: 10080,
          resetsAtSec: 1_797_600_000,
        },
      },
    });
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
            chatgptBaseUrl: fakeServer.chatgptBaseUrl,
          }),
        },
        async (envCtx) => {
          writeSyntheticCodexAuthFile(envCtx.codexHome, "plus");
          const adapter = new CodexAdapter({
            daemonEnv: envCtx.env,
            pool: new StdioWorkerPool(),
          });

          const first = await adapter.probeQuota();
          assert.ok(first !== undefined);
          assert.equal(first.harness, "codex");
          const p5h = first.windows.find((w) => w.windowDurationMins === 300);
          const p7d = first.windows.find((w) => w.windowDurationMins === 10080);
          assert.equal(p5h?.usedPercent, 22);
          assert.equal(p5h?.scope, "account");
          assert.equal(
            p5h?.resetsAt,
            new Date(1_797_200_000 * 1000).toISOString(),
          );
          assert.equal(p7d?.usedPercent, 9);

          // Now change primary window to 10080 mins (7 days) with secondary=null (like ChatGPT Pro)
          fakeServer.setWhamUsage({
            planType: "pro",
            allowed: true,
            limitReached: false,
            primary: {
              usedPercent: 48,
              windowDurationMins: 10080,
              resetsAtSec: 1_797_800_000,
            },
            secondary: null,
          });
          const second = await adapter.probeQuota();
          assert.ok(second !== undefined);
          assert.equal(second.windows.length, 1);
          assert.equal(second.windows[0]?.windowDurationMins, 10080);
          assert.equal(second.windows[0]?.usedPercent, 48);
          assert.equal(
            second.windows[0]?.resetsAt,
            new Date(1_797_800_000 * 1000).toISOString(),
          );
        },
      );
    } finally {
      await fakeServer.close();
    }
  });

  void it("streams thread/start observed_target, omits vs forwards effort, distinguishes thought_summary vs thought, and reuses worker pool", async (t) => {
    const fakeServer = await startFakeResponsesServer();
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
          }),
        },
        async (envCtx) => {
          const pool = new StdioWorkerPool();
          try {
            const adapter = new CodexAdapter({
              daemonEnv: envCtx.env,
              pool,
            });
            const probed = await adapter.probe(envCtx.repoDir);
            assert.equal(probed.health.status, "ready");
            const chosenModel =
              probed.models.find((m) => m.supportedEfforts.length >= 2) ??
              probed.models[0];
            assert.ok(chosenModel !== undefined);
            const explicitEffort =
              chosenModel.supportedEfforts.find(
                (e) => e !== chosenModel.defaultEffort,
              ) ?? chosenModel.supportedEfforts[0];
            assert.ok(explicitEffort !== undefined);

            fakeServer.setQueue([
              {
                items: [
                  {
                    kind: "reasoning",
                    id: "rs_1",
                    summaryDeltas: ["Inspecting ", "workspace"],
                    summary: ["Inspecting workspace"],
                    textDeltas: ["raw ", "chain"],
                    content: ["raw chain"],
                  },
                  {
                    kind: "message",
                    id: "msg_commentary_1",
                    phase: "commentary",
                    textDeltas: ["Working on ", "task..."],
                    text: "Working on task...",
                  },
                  {
                    kind: "message",
                    id: "msg_final_1",
                    phase: "final_answer",
                    textDeltas: ["All ", "done."],
                    text: "All done.",
                  },
                ],
              },
              {
                items: [
                  {
                    kind: "message",
                    id: "msg_final_2",
                    phase: "final_answer",
                    text: "Follow-up complete.",
                  },
                ],
              },
            ]);

            const turn1Events: HarnessStreamEvent[] = [];
            let observedDuringTurn = false;
            const outcome1 = await adapter.runTurn(
              {
                sessionId: "sess_effort_probe",
                turnId: "turn_effort_probe_1",
                target: {
                  harness: "codex",
                  model: chosenModel.model,
                },
                prompt: "Analyze repo cleanly.",
                cwd: envCtx.repoDir,
                tracingEnabled: true,
              },
              (event) => {
                turn1Events.push(event);
                if (event.kind === "observed_target") {
                  observedDuringTurn = true;
                  assert.equal(
                    event.observedTarget.effort,
                    undefined,
                    "Omitted effort must not synthesize or echo an effort when Codex reports reasoningEffort=null",
                  );
                }
              },
            );

            assert.equal(observedDuringTurn, true);
            assert.equal(
              outcome1.status,
              "completed",
              `Expected completed, got ${JSON.stringify({ outcome1, events: turn1Events })}`,
            );
            assert.equal(outcome1.resultText, "All done.");
            assert.equal(outcome1.nativeContextRecoverable, true);
            assert.equal(
              outcome1.observedTarget?.harnessVersion,
              envCtx.codexVersion,
            );
            assert.equal(outcome1.observedTarget?.model, chosenModel.model);
            assert.equal(outcome1.observedTarget?.effort, undefined);
            assert.ok(outcome1.observedTarget?.nativeSessionId !== undefined);
            const nativeThreadId = outcome1.observedTarget.nativeSessionId;

            assert.equal(fakeServer.recordedRequests.length, 1);
            assert.equal(
              fakeServer.recordedRequests[0]?.model,
              chosenModel.model,
            );
            const transcriptItems = turn1Events.filter(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "transcript_item" }
              > => ev.kind === "transcript_item",
            );

            assert.ok(
              transcriptItems.every(
                (item) => item.harnessVersion === envCtx.codexVersion,
              ),
            );
            assert.ok(
              transcriptItems.some(
                (item) =>
                  item.itemKind === "thought_summary" &&
                  item.role === "final" &&
                  item.contentText === "Inspecting workspace",
              ),
            );
            assert.ok(
              transcriptItems.some(
                (item) =>
                  item.itemKind === "thought" &&
                  item.role === "final" &&
                  item.contentText === "raw chain",
              ),
            );
            assert.ok(
              transcriptItems.some(
                (item) =>
                  item.itemKind === "assistant_message" &&
                  item.role === "final" &&
                  item.contentText === "Working on task..." &&
                  item.extraFields?.phase === "commentary",
              ),
            );
            assert.ok(
              transcriptItems.some(
                (item) =>
                  item.itemKind === "assistant_message" &&
                  item.role === "final" &&
                  item.contentText === "All done." &&
                  item.extraFields?.phase === "final_answer",
              ),
            );

            // Turn 2 on same pooled worker with explicit effort: observedTarget.effort is updated via thread/settings/updated
            const turn2Observed: (string | undefined)[] = [];
            const outcome2 = await adapter.runTurn(
              {
                sessionId: "sess_effort_probe",
                turnId: "turn_effort_probe_2",
                nativeSessionId: nativeThreadId,
                target: {
                  harness: "codex",
                  model: chosenModel.model,
                  effort: explicitEffort,
                },
                prompt: "Follow up.",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              (ev) => {
                if (ev.kind === "observed_target") {
                  turn2Observed.push(ev.observedTarget.effort);
                }
              },
            );
            assert.equal(outcome2.status, "completed");
            assert.equal(outcome2.resultText, "Follow-up complete.");
            assert.equal(outcome2.observedTarget?.effort, explicitEffort);
            assert.ok(
              turn2Observed.includes(explicitEffort),
              `Expected thread/settings/updated to emit observed_target effort=${explicitEffort}, got ${JSON.stringify(turn2Observed)}`,
            );
            assert.equal(pool.stats.hits, 1);
            assert.equal(fakeServer.recordedRequests.length, 2);
            assert.equal(
              fakeServer.recordedRequests[1]?.reasoningEffort,
              explicitEffort,
            );

            // Failed turn with omitted effort must not synthesize or echo an effort
            fakeServer.setQueue([
              {
                httpError: {
                  status: 400,
                  body: { error: { message: "Simulated upstream 400" } },
                },
              },
            ]);
            const failedTurnEvents: (string | undefined)[] = [];
            const failedOutcome = await adapter.runTurn(
              {
                sessionId: "sess_effort_fail",
                turnId: "turn_effort_fail",
                target: {
                  harness: "codex",
                  model: chosenModel.model,
                },
                prompt: "Should fail cleanly",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              (ev) => {
                if (ev.kind === "observed_target") {
                  failedTurnEvents.push(ev.observedTarget.effort);
                }
              },
            );
            assert.equal(failedOutcome.status, "failed");
            assert.equal(failedOutcome.observedTarget?.effort, undefined);
            assert.ok(failedTurnEvents.every((effort) => effort === undefined));
          } finally {
            await pool.shutdownAll();
          }
        },
      );
    } finally {
      await fakeServer.close();
    }
  });

  void it("handles real exec_command small & >1MB truncated outputs, multi-request 5-dim usage, willRetry non-redispatch, and rateLimits updates", async (t) => {
    const fakeServer = await startFakeResponsesServer();
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
          }),
        },
        async (envCtx) => {
          writeFileSync(
            path.join(envCtx.repoDir, "small.txt"),
            "SMALL_OK_MARKER\nline_two\n",
            "utf8",
          );
          writeFileSync(
            path.join(envCtx.repoDir, "big.txt"),
            `${"Z".repeat(1_300_000)}\nTAIL_END\n`,
            "utf8",
          );

          const pool = new StdioWorkerPool();
          try {
            const adapter = new CodexAdapter({
              daemonEnv: envCtx.env,
              pool,
            });
            const probed = await adapter.probe(envCtx.repoDir);
            const chosenModel = probed.models[0];
            assert.ok(chosenModel !== undefined);

            let capturedSmallModelSummary: string | undefined;
            let capturedBigModelSummary: string | undefined;
            let phase = 0;

            fakeServer.setHandler((ctx) => {
              phase += 1;
              if (phase === 1) {
                // Request 1 of Turn 1: transient stream error with willRetry
                return {
                  streamFailedAfterCreated: {
                    code: "transient_stream_error",
                    message: "Transient SSE disconnect; retry once",
                  },
                };
              }
              if (phase === 2) {
                // Codex internally retries! Issue small exec_command tool call.
                return {
                  headers: {
                    "x-codex-primary-used-percent": "37",
                    "x-codex-primary-window-minutes": "720",
                    "x-codex-primary-reset-at": "1797300000",
                  },
                  items: [
                    {
                      kind: "function_call",
                      id: "fc_small",
                      callId: "call_small_1",
                      name: "exec_command",
                      arguments: { cmd: "cat small.txt" },
                    },
                  ],
                  usage: {
                    input_tokens: 100,
                    cached_tokens: 20,
                    cache_write_tokens: 10,
                    output_tokens: 15,
                    reasoning_tokens: 5,
                    total_tokens: 125,
                  },
                };
              }
              if (phase === 3) {
                capturedSmallModelSummary = ctx.latestFunctionCallOutput;
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_t1",
                      phase: "final_answer",
                      text: "Small file verified.",
                    },
                  ],
                  usage: {
                    input_tokens: 150,
                    cached_tokens: 40,
                    cache_write_tokens: 0,
                    output_tokens: 25,
                    reasoning_tokens: 8,
                    total_tokens: 175,
                  },
                };
              }
              if (phase === 4) {
                return {
                  items: [
                    {
                      kind: "function_call",
                      id: "fc_big",
                      callId: "call_big_1",
                      name: "exec_command",
                      arguments: { cmd: "cat big.txt" },
                    },
                  ],
                  usage: {
                    input_tokens: 200,
                    cached_tokens: 50,
                    cache_write_tokens: 5,
                    output_tokens: 20,
                    reasoning_tokens: 4,
                    total_tokens: 225,
                  },
                };
              }
              capturedBigModelSummary = ctx.latestFunctionCallOutput;
              return {
                items: [
                  {
                    kind: "message",
                    id: "msg_t2",
                    phase: "final_answer",
                    text: "Big file inspected.",
                  },
                ],
                usage: {
                  input_tokens: 300,
                  cached_tokens: 80,
                  cache_write_tokens: 0,
                  output_tokens: 30,
                  reasoning_tokens: 6,
                  total_tokens: 330,
                },
              };
            });

            // Turn 1: willRetry + small exec_command + multi-request usage + rateLimits update
            const turn1Events: HarnessStreamEvent[] = [];
            const outcome1 = await adapter.runTurn(
              {
                sessionId: "sess_tools_usage",
                turnId: "turn_tools_usage_1",
                target: { harness: "codex", model: chosenModel.model },
                prompt: "Read small.txt.",
                cwd: envCtx.repoDir,
                tracingEnabled: true,
              },
              (ev) => turn1Events.push(ev),
            );
            assert.equal(
              outcome1.status,
              "completed",
              `Expected completed, got ${JSON.stringify({ outcome1, events: turn1Events })}`,
            );
            assert.equal(outcome1.resultText, "Small file verified.");
            assert.equal(phase, 3); // 1 fail + 1 retry + 1 tool result response

            const retryTranscript = turn1Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "transcript_item" }
              > =>
                ev.kind === "transcript_item" &&
                ev.nativeType === "error" &&
                ev.extraFields?.willRetry === true,
            );
            assert.ok(retryTranscript !== undefined);

            const smallToolDone = turn1Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "tool_call" }
              > => ev.kind === "tool_call" && ev.status === "completed",
            );
            assert.ok(smallToolDone !== undefined);
            assert.equal(smallToolDone.completeness, "complete");
            assert.equal(smallToolDone.nativeType, "commandExecution");
            assert.equal(smallToolDone.nativeItemId, "call_small_1");
            assert.ok(smallToolDone.outputText?.includes("SMALL_OK_MARKER"));
            assert.equal(smallToolDone.omittedBytes, undefined);
            const smallOut = z
              .object({ aggregatedOutput: z.string().optional() })
              .parse(smallToolDone.outputPayload);
            assert.ok(smallOut.aggregatedOutput?.includes("SMALL_OK_MARKER"));
            assert.ok(capturedSmallModelSummary?.includes("SMALL_OK_MARKER"));

            const turn1Usage = turn1Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "usage" }
              > => ev.kind === "usage",
            );
            assert.ok(turn1Usage !== undefined);
            assert.equal(turn1Usage.harnessVersion, envCtx.codexVersion);
            assert.equal(turn1Usage.cost, undefined);
            assert.deepStrictEqual(turn1Usage.tokens, {
              inputTokens: 250,
              cachedInputTokens: 60,
              cacheWriteInputTokens: 10,
              outputTokens: 40,
              reasoningOutputTokens: 13,
              totalTokens: 300,
            });

            const quotaEv = turn1Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "quota_snapshot" }
              > => ev.kind === "quota_snapshot",
            );
            assert.ok(quotaEv !== undefined);
            assert.equal(quotaEv.snapshot.windows[0]?.windowDurationMins, 720);
            assert.equal(quotaEv.snapshot.windows[0]?.usedPercent, 37);

            // Turn 2: >1MB exec_command truncation + accurate Turn 2 delta (NOT cumulative thread total)
            const turn2Events: HarnessStreamEvent[] = [];
            const outcome2 = await adapter.runTurn(
              {
                sessionId: "sess_tools_usage",
                turnId: "turn_tools_usage_2",
                nativeSessionId: outcome1.observedTarget?.nativeSessionId,
                target: { harness: "codex", model: chosenModel.model },
                prompt: "Read big.txt.",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              (ev) => turn2Events.push(ev),
            );
            assert.equal(outcome2.status, "completed");
            assert.equal(outcome2.resultText, "Big file inspected.");

            const bigToolDone = turn2Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "tool_call" }
              > => ev.kind === "tool_call" && ev.status === "completed",
            );
            assert.ok(bigToolDone !== undefined);
            assert.equal(bigToolDone.completeness, "truncated_by_harness");
            assert.equal(bigToolDone.nativeType, "commandExecution");
            assert.equal(bigToolDone.nativeItemId, "call_big_1");
            assert.equal(typeof bigToolDone.outputText, "string");
            assert.ok(
              bigToolDone.omittedBytes !== undefined &&
                bigToolDone.omittedBytes > 0,
            );
            const bigOut = z
              .object({ aggregatedOutput: z.string().optional() })
              .parse(bigToolDone.outputPayload);
            assert.ok(bigOut.aggregatedOutput !== undefined);
            assert.ok(capturedBigModelSummary !== undefined);
            assert.ok(
              bigOut.aggregatedOutput.length > capturedBigModelSummary.length,
              "Tool event aggregatedOutput must not be replaced by smaller model summary",
            );

            const turn2Usage = turn2Events.find(
              (
                ev,
              ): ev is Extract<
                HarnessStreamEvent,
                { readonly kind: "usage" }
              > => ev.kind === "usage",
            );
            assert.ok(turn2Usage !== undefined);
            assert.deepStrictEqual(turn2Usage.tokens, {
              inputTokens: 500,
              cachedInputTokens: 130,
              cacheWriteInputTokens: 5,
              outputTokens: 50,
              reasoningOutputTokens: 10,
              totalTokens: 555,
            });
          } finally {
            await pool.shutdownAll();
          }
        },
      );
    } finally {
      await fakeServer.close();
    }
  });

  void it("supports turn/interrupt non-terminal receipt, early interrupt race, cold thread/resume, and shared adapter contract", async (t) => {
    const fakeServer = await startFakeResponsesServer();
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
          }),
        },
        async (envCtx) => {
          const probePool = new StdioWorkerPool();
          const probeAdapter = new CodexAdapter({
            daemonEnv: envCtx.env,
            pool: probePool,
          });
          const probed = await probeAdapter.probe(envCtx.repoDir);
          const chosenModel = probed.models[0];
          assert.ok(chosenModel !== undefined);
          await probePool.shutdownAll();

          // A. Shared adapter contract on real Codex (shell write, willRetry, interrupt, cold thread/resume, 5-dim tokens)
          let retryPhase = 0;
          fakeServer.setHandler((ctx) => {
            const lastItem = ctx.request.input.at(-1);
            if (
              typeof lastItem === "object" &&
              lastItem !== null &&
              "type" in lastItem &&
              lastItem.type === "function_call_output"
            ) {
              return {
                items: [
                  {
                    kind: "message",
                    id: `msg_tool_done_${String(ctx.seq)}`,
                    phase: "final_answer",
                    text: "Tool finished cleanly.",
                  },
                ],
                usage: {
                  input_tokens: 60,
                  cached_tokens: 10,
                  cache_write_tokens: 2,
                  output_tokens: 12,
                  reasoning_tokens: 2,
                  total_tokens: 74,
                },
              };
            }
            if (ctx.latestUserText === "contract-shell-write") {
              return {
                items: [
                  {
                    kind: "function_call",
                    id: "fc_write_contract",
                    callId: "call_write_contract",
                    name: "exec_command",
                    arguments: {
                      cmd: "mkdir -p shared-contract && printf 'shared-contract\\n' > shared-contract/file.txt",
                    },
                  },
                ],
                usage: {
                  input_tokens: 50,
                  cached_tokens: 10,
                  cache_write_tokens: 3,
                  output_tokens: 8,
                  reasoning_tokens: 1,
                  total_tokens: 61,
                },
              };
            }
            if (ctx.latestUserText === "contract-will-retry") {
              retryPhase += 1;
              if (retryPhase === 1) {
                return {
                  streamFailedAfterCreated: {
                    code: "transient_stream_error",
                    message: "Transient SSE drop before retry",
                  },
                };
              }
              return {
                items: [
                  {
                    kind: "message",
                    id: "msg_retry_ok",
                    phase: "final_answer",
                    text: "Recovered without re-dispatch.",
                  },
                ],
              };
            }
            if (ctx.latestUserText === "contract-hang-interrupt") {
              return {
                items: [
                  {
                    kind: "reasoning",
                    id: "rs_before_interrupt",
                    summary: ["Preparing interruptible command"],
                    content: [],
                  },
                  {
                    kind: "message",
                    id: "msg_commentary_before_int",
                    phase: "commentary",
                    text: "Launching long shell command...",
                  },
                  {
                    kind: "function_call",
                    id: "fc_hang_cmd",
                    callId: "call_hang_cmd",
                    name: "exec_command",
                    arguments: { cmd: "sleep 15" },
                  },
                ],
              };
            }
            // Cold resume turn: verify Codex sent Turn 1 prompt/response inside history
            const serializedInput = JSON.stringify(ctx.request.input);
            assert.ok(
              serializedInput.includes("contract-shell-write"),
              "Expected cold thread/resume to retain Turn 1 conversation history",
            );
            return {
              items: [
                {
                  kind: "message",
                  id: "msg_cold_resume_ok",
                  phase: "final_answer",
                  text: "Cold resume incremental answer.",
                },
              ],
              usage: {
                input_tokens: 33,
                cached_tokens: 7,
                cache_write_tokens: 1,
                output_tokens: 9,
                reasoning_tokens: 2,
                total_tokens: 44,
              },
            };
          });

          let rawInterruptCompletedTurn:
            | {
                readonly status?: unknown;
                readonly itemsView?: unknown;
                readonly items?: unknown;
              }
            | undefined;
          let offInterruptWire: (() => void) | undefined;
          let activePool: StdioWorkerPool | undefined;

          await runSharedAdapterContractSuite({
            harness: "codex",
            model: chosenModel.model,
            cwd: envCtx.repoDir,
            createAdapterInstance: async () => {
              const pool = new StdioWorkerPool();
              activePool = pool;
              const adapter = new CodexAdapter({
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
              expectedContent: "shared-contract\n",
            },
            willRetryPrompt: "contract-will-retry",
            interruptPrompt: "contract-hang-interrupt",
            resumePrompt: "contract-cold-resume",
            onInterruptWorkerAttached: () => {
              offInterruptWire?.();
              const rawWorker = activePool?.findWorkerForActiveTurn(
                "turn_contract_interrupt",
              );
              assert.ok(rawWorker !== undefined);
              offInterruptWire = rawWorker.client.onNotification((notif) => {
                if (notif.method !== "turn/completed") {
                  return;
                }
                const parsed = z
                  .object({
                    turn: z
                      .object({
                        status: z.unknown().optional(),
                        itemsView: z.unknown().optional(),
                        items: z.unknown().optional(),
                      })
                      .optional(),
                  })
                  .safeParse(notif.params);
                if (
                  parsed.success &&
                  parsed.data.turn?.status === "interrupted"
                ) {
                  rawInterruptCompletedTurn = parsed.data.turn;
                }
              });
            },
            didObserveInterruptTerminalCompletion: () =>
              rawInterruptCompletedTurn !== undefined,
            assertInterruptWorked: (_outcome, events) => {
              offInterruptWire?.();
              offInterruptWire = undefined;
              assert.ok(
                rawInterruptCompletedTurn !== undefined,
                "Expected raw turn/completed frame for interrupted turn",
              );
              assert.equal(rawInterruptCompletedTurn.itemsView, "notLoaded");
              assert.deepStrictEqual(rawInterruptCompletedTurn.items, []);
              assert.ok(
                events.some(
                  (ev) =>
                    ev.kind === "transcript_item" &&
                    ev.itemKind === "thought_summary" &&
                    ev.nativeItemId === "rs_before_interrupt",
                ),
              );
              assert.ok(
                events.some(
                  (ev) =>
                    ev.kind === "transcript_item" &&
                    ev.itemKind === "assistant_message" &&
                    ev.nativeItemId === "msg_commentary_before_int",
                ),
              );
              assert.ok(
                events.some(
                  (ev) =>
                    ev.kind === "tool_call" &&
                    ev.toolCallId === "call_hang_cmd" &&
                    ev.nativeType === "commandExecution" &&
                    ev.nativeItemId === "call_hang_cmd" &&
                    ev.status === "interrupted" &&
                    ev.completeness === "partial_interrupted",
                ),
              );
            },
            assertResumeWorked: (outcome, events) => {
              assert.equal(
                outcome.resultText,
                "Cold resume incremental answer.",
              );
              const usageEv = events.find(
                (
                  ev,
                ): ev is Extract<
                  HarnessStreamEvent,
                  { readonly kind: "usage" }
                > => ev.kind === "usage",
              );
              // Crucial: must be Turn 2's incremental 33/7/1/9/2/44 — NOT Turn 1 replay or cumulative total!
              assert.deepStrictEqual(usageEv?.tokens, {
                inputTokens: 33,
                cachedInputTokens: 7,
                cacheWriteInputTokens: 1,
                outputTokens: 9,
                reasoningOutputTokens: 2,
                totalTokens: 44,
              });
            },
          });

          // B. Early interrupt race right on onWorkerAttached + dangling exec_command closure
          const earlyPool = new StdioWorkerPool();
          try {
            const earlyAdapter = new CodexAdapter({
              daemonEnv: envCtx.env,
              pool: earlyPool,
            });
            fakeServer.setQueue([{ hangUntilAborted: true }]);

            let attachedWorker: HarnessWorkerHandle | undefined;
            const earlyEvents: HarnessStreamEvent[] = [];
            const earlyOutcome = await earlyAdapter.runTurn(
              {
                sessionId: "sess_early_int",
                turnId: "turn_early_int",
                target: { harness: "codex", model: chosenModel.model },
                prompt: "hang-early",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              (ev) => earlyEvents.push(ev),
              (worker) => {
                attachedWorker = worker;
                void earlyAdapter.interruptTurn("turn_early_int");
              },
            );
            assert.ok(attachedWorker !== undefined);
            assert.equal(earlyOutcome.status, "interrupted");
          } finally {
            await earlyPool.shutdownAll();
          }

          // C. Real Codex concurrent multi-session turns sharing worker pool retain full turn continuity without writer-lock failures
          const concurrentPool = new StdioWorkerPool();
          try {
            const concurrentAdapter = new CodexAdapter({
              daemonEnv: envCtx.env,
              pool: concurrentPool,
            });
            fakeServer.setHandler((ctx) => {
              if (ctx.latestUserText === "conc-b-slow") {
                return {
                  delayMs: 600,
                  items: [
                    {
                      kind: "message",
                      id: `m_b_${String(ctx.seq)}`,
                      phase: "final_answer",
                      text: "Session B slow finished",
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "conc-a-t1") {
                return {
                  items: [
                    {
                      kind: "message",
                      id: "m_a_t1",
                      phase: "final_answer",
                      text: "SESSION_A_TURN1_SECRET",
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "conc-a-t2") {
                return {
                  items: [
                    {
                      kind: "message",
                      id: "m_a_t2",
                      phase: "final_answer",
                      text: "SESSION_A_TURN2_SECRET",
                    },
                  ],
                };
              }
              const serialized = JSON.stringify(ctx.request.input);
              return {
                items: [
                  {
                    kind: "message",
                    id: "m_a_t3",
                    phase: "final_answer",
                    text: `has_t1=${String(serialized.includes("SESSION_A_TURN1_SECRET"))} has_t2=${String(serialized.includes("SESSION_A_TURN2_SECRET"))}`,
                  },
                ],
              };
            });

            const sesATurn1 = await concurrentAdapter.runTurn(
              {
                sessionId: "ses_conc_a",
                turnId: "trn_conc_a_1",
                target: { harness: "codex", model: chosenModel.model },
                prompt: "conc-a-t1",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              () => {},
            );
            assert.equal(sesATurn1.status, "completed");
            const sesANativeId = sesATurn1.observedTarget?.nativeSessionId;
            assert.ok(sesANativeId !== undefined);

            const sesBPromise = concurrentAdapter.runTurn(
              {
                sessionId: "ses_conc_b",
                turnId: "trn_conc_b_1",
                target: { harness: "codex", model: chosenModel.model },
                prompt: "conc-b-slow",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              () => {},
            );
            await new Promise((r) => setTimeout(r, 100));

            const sesATurn2 = await concurrentAdapter.runTurn(
              {
                sessionId: "ses_conc_a",
                turnId: "trn_conc_a_2",
                nativeSessionId: sesANativeId,
                target: { harness: "codex", model: chosenModel.model },
                prompt: "conc-a-t2",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              () => {},
            );
            assert.equal(
              sesATurn2.status,
              "completed",
              `Expected concurrent Session A turn 2 to succeed, got ${JSON.stringify(sesATurn2)}`,
            );
            const sesBOut = await sesBPromise;
            assert.equal(sesBOut.status, "completed");

            const sesATurn3 = await concurrentAdapter.runTurn(
              {
                sessionId: "ses_conc_a",
                turnId: "trn_conc_a_3",
                nativeSessionId: sesANativeId,
                target: { harness: "codex", model: chosenModel.model },
                prompt: "conc-a-t3",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              () => {},
            );
            assert.equal(sesATurn3.status, "completed");
            assert.equal(sesATurn3.resultText, "has_t1=true has_t2=true");
          } finally {
            await concurrentPool.shutdownAll();
          }
        },
      );
    } finally {
      await fakeServer.close();
    }
  });

  void it("fails cold thread/resume for a nonexistent nativeSessionId without contacting the Fake LLM", async (t) => {
    const fakeServer = await startFakeResponsesServer();
    try {
      await withIsolatedCodexTestEnv(
        t,
        {
          configOverrides: buildFakeCodexConfigOverrides({
            responsesBaseUrl: fakeServer.responsesBaseUrl,
          }),
        },
        async (envCtx) => {
          const pool = new StdioWorkerPool();
          const adapter = new CodexAdapter({
            daemonEnv: envCtx.env,
            pool,
          });
          try {
            const probed = await adapter.probe(envCtx.repoDir);
            assert.equal(probed.health.status, "ready");
            const chosenModel = probed.models[0];
            assert.ok(chosenModel !== undefined);

            fakeServer.clearRequests();
            const missingResume = await adapter.runTurn(
              {
                sessionId: "ses_codex_missing_resume",
                turnId: "trn_codex_missing_resume",
                nativeSessionId: "00000000-0000-4000-8000-000000000000",
                target: { harness: "codex", model: chosenModel.model },
                prompt: "must-not-reach-llm",
                cwd: envCtx.repoDir,
                tracingEnabled: false,
              },
              () => {},
            );
            assert.equal(missingResume.status, "failed");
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
  });
});
