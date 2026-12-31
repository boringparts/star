import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { expectedHarnessVersion } from "@star/tooling-config/verification-env";
import { z } from "zod";

import { createMcodeAdapter } from "../../src/adapters/acp-adapter.ts";
import { acpSessionCreateOrLoadResultSchema } from "../../src/adapters/acp-protocol.ts";
import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  JsonRpcStdioClient,
  StdioWorkerPool,
} from "../../src/adapters/jsonrpc-stdio.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import {
  mcodeReply,
  withIsolatedMcodeTestEnv,
} from "../support/acp-test-env.ts";
import { runSharedAdapterContractSuite } from "../support/adapter-behavior-suite.ts";

void describe(`Real mcode ${expectedHarnessVersion("mcode")} ACP adapter against local Fake OpenAI Completions server`, () => {
  void it(
    "passes shared adapter contract suite (tool write, HTTP 503 retry, streaming cancel, cold resume)",
    { timeout: 120_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (ctx) => {
        let returned503 = false;
        ctx.server.setHandler((request) => {
          if (
            !returned503 &&
            request.latestUserText.includes("contract-will-retry") &&
            request.latestToolResult === undefined
          ) {
            returned503 = true;
            return {
              httpError: {
                status: 503,
                body: { error: { message: "Transient 503 retry test" } },
              },
            };
          }
          return mcodeReply(request);
        });
        await runSharedAdapterContractSuite({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          cwd: ctx.repoDir,
          allowPartialUsage: true,
          skipRetryNotificationCheck: true,
          createAdapterInstance: async () => {
            const pool = new StdioWorkerPool();
            const adapter = createMcodeAdapter({
              pool,
              daemonEnv: ctx.env,
            });
            return {
              adapter,
              shutdown: async () => {
                await adapter.shutdown();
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
          assertInterruptWorked: (outcome, events) => {
            assert.equal(outcome.status, "interrupted");
            assert.equal(
              events.some(
                (ev) =>
                  ev.kind === "transcript_item" &&
                  ev.itemKind === "assistant_message" &&
                  ev.contentText?.includes("partial-before-cancel"),
              ),
              true,
            );
          },
          assertResumeWorked: (outcome) => {
            assert.equal(outcome.status, "completed");
            const resumedReq = ctx.server.recordedRequests.findLast(
              (r) =>
                r.isTask && r.latestUserText.includes("contract-cold-resume"),
            );
            assert.ok(resumedReq !== undefined);
          },
        });
        const attempts = ctx.server.recordedRequests.filter(
          (request) =>
            request.isTask &&
            request.stream &&
            request.latestUserText.includes("contract-will-retry"),
        );
        assert.deepEqual(
          attempts.map((request) => request.responseStatus),
          [503, 200],
        );
        assert.ok(
          attempts[0]?.messages.some((message) => message.role === "tool"),
        );
        assert.deepEqual(attempts[1]?.messages, attempts[0]?.messages);
      });
    },
  );

  void it(
    "discovers dynamic configOptions without effort guessing, links run_code -> tools.read parent/child, and omits missing usage fields",
    { timeout: 45_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (ctx) => {
        writeFileSync(
          path.join(ctx.repoDir, "sample.txt"),
          "ALPHA_SAMPLE_LINE\nBETA_SAMPLE_LINE\n",
          "utf8",
        );

        const pool = new StdioWorkerPool();
        const adapter = createMcodeAdapter({
          pool,
          daemonEnv: ctx.env,
        });

        try {
          const reqCountBeforeProbe = ctx.server.recordedRequests.length;
          const probe = await adapter.probe(ctx.repoDir);
          assert.equal(probe.health.status, "ready");
          assert.equal(probe.health.version, ctx.mcodeVersion);
          assert.equal(ctx.server.recordedRequests.length, reqCountBeforeProbe);

          const localModel = probe.models.find(
            (m) => m.model === "custom_provider:star-local/star-local",
          );
          assert.ok(localModel !== undefined);
          assert.equal(localModel.provider, "custom_provider:star-local");
          assert.deepEqual(localModel.supportedEfforts, []);
          assert.equal(localModel.defaultEffort, undefined);

          const m4Model = probe.models.find(
            (m) => m.model === "minimax/MiniMax-M4",
          );
          assert.ok(m4Model !== undefined);
          assert.equal(m4Model.supportedEfforts.length > 0, true);

          // Explicit unsupported effort on a model with no thinkingEffort is rejected cleanly with 0 LLM requests.
          const reqCountBeforeBadEffort = ctx.server.recordedRequests.length;
          const badEffort = await adapter.runTurn(
            {
              sessionId: "s_mcode_bad_effort",
              turnId: "t_mcode_bad_effort",
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
                effort: "high",
              },
              prompt: "should-not-run",
              cwd: ctx.repoDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(badEffort.status, "failed");
          assert.equal(
            ctx.server.recordedRequests.length,
            reqCountBeforeBadEffort,
          );

          // Omitted effort runs normally, invokes run_code -> tools.read, links parent/child toolCallId, omits missing usage dims.
          const events: HarnessStreamEvent[] = [];
          const outcome = await adapter.runTurn(
            {
              sessionId: "s_mcode_read",
              turnId: "t_mcode_read",
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
              },
              prompt: "read-sample",
              cwd: ctx.repoDir,
              tracingEnabled: true,
            },
            (ev) => events.push(ev),
          );

          assert.equal(outcome.status, "completed");
          assert.equal(
            outcome.observedTarget?.harnessVersion,
            ctx.mcodeVersion,
          );
          assert.equal(
            outcome.observedTarget?.provider,
            "custom_provider:star-local",
          );
          assert.equal(
            outcome.observedTarget?.model,
            "custom_provider:star-local/star-local",
          );
          assert.equal(outcome.observedTarget?.effort, undefined);
          assert.ok(outcome.resultText?.includes("ALPHA_SAMPLE_LINE"));

          const toolEvents = events.filter(
            (ev): ev is Extract<HarnessStreamEvent, { kind: "tool_call" }> =>
              ev.kind === "tool_call",
          );
          const parentDone = toolEvents.findLast(
            (ev) => ev.toolName === "run_code" && ev.status === "completed",
          );
          assert.ok(parentDone !== undefined);
          assert.ok(parentDone.inputPayload !== undefined);
          assert.ok(parentDone.outputPayload !== undefined);

          const childDone = toolEvents.findLast(
            (ev) => ev.toolName === "read" && ev.status === "completed",
          );
          assert.ok(childDone !== undefined);
          assert.equal(childDone.parentToolCallId, parentDone.toolCallId);
          assert.ok(childDone.outputText?.includes("ALPHA_SAMPLE_LINE"));

          const usage = events.find(
            (ev): ev is Extract<HarnessStreamEvent, { kind: "usage" }> =>
              ev.kind === "usage",
          );
          assert.ok(usage?.tokens !== undefined);
          assert.deepEqual(usage.tokens, {
            inputTokens: 54,
            outputTokens: 23,
            totalTokens: 77,
          });
          // mcode versions disagree on whether absent cache and reasoning counts make usage incomplete.
          const native = z
            .object({ turnMeta: z.object({ usageIncomplete: z.boolean() }) })
            .parse(usage.nativeUsage);
          assert.equal(
            usage.usageIncomplete,
            native.turnMeta.usageIncomplete ? true : undefined,
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "marks real pre-allocated empty session -32002 unrecoverable, isolates real session/load replay, restores prior turn context on cold resume, and recovers HTTP 400 retry + session/cancel across restart",
    { timeout: 120_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (ctx) => {
        // 1. Pre-allocate a real mcode session via session/new WITHOUT sending session/prompt,
        //    close/terminate process, then verify cold session/resume returns real -32002 and nativeContextRecoverable=false.
        const preallocClient = new JsonRpcStdioClient({
          command: ctx.mcodePath,
          args: ["acp"],
          cwd: ctx.repoDir,
          env: buildManagedHarnessEnv(ctx.env),
        });
        let preallocatedSessionId = "";
        try {
          await preallocClient.request(
            "initialize",
            {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: "star-prealloc", version: "1.0.0" },
            },
            15_000,
          );
          const createdRaw = await preallocClient.request(
            "session/new",
            { cwd: ctx.repoDir, mcpServers: [] },
            15_000,
          );
          const created = acpSessionCreateOrLoadResultSchema.parse(createdRaw);
          assert.ok(created.sessionId !== undefined);
          preallocatedSessionId = created.sessionId;
        } finally {
          await preallocClient.terminate();
        }

        const adapterA = createMcodeAdapter({
          pool: new StdioWorkerPool(),
          daemonEnv: ctx.env,
        });
        try {
          const emptyResume = await adapterA.runTurn(
            {
              sessionId: "s_empty_resume",
              turnId: "t_empty_resume",
              nativeSessionId: preallocatedSessionId,
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
              },
              prompt: "should-fail-32002",
              cwd: ctx.repoDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(emptyResume.status, "failed");
          assert.equal(emptyResume.error?.code, "not_found");
          assert.equal(emptyResume.error?.detail, "rpcCode=-32002");
          assert.equal(emptyResume.nativeContextRecoverable, false);

          // 2. Completed Turn 1 -> shut down process -> Turn 2 resumes via session/resume with prior context intact.
          const turn1 = await adapterA.runTurn(
            {
              sessionId: "s_persist",
              turnId: "t_persist_1",
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
              },
              prompt: "remember marker:FIRST_TURN_CONTEXT",
              cwd: ctx.repoDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(turn1.status, "completed");
          assert.equal(turn1.resultText, "REPLY:FIRST_TURN_CONTEXT");
          const persistedNativeId = turn1.observedTarget?.nativeSessionId;
          assert.ok(persistedNativeId !== undefined);

          // Shut down worker #1 completely before resuming in worker #2.
          await adapterA.shutdown();

          const adapterB = createMcodeAdapter({
            pool: new StdioWorkerPool(),
            daemonEnv: ctx.env,
          });
          try {
            const turn2Events: HarnessStreamEvent[] = [];
            const turn2 = await adapterB.runTurn(
              {
                sessionId: "s_persist",
                turnId: "t_persist_2",
                nativeSessionId: persistedNativeId,
                target: {
                  harness: "mcode",
                  model: "custom_provider:star-local/star-local",
                },
                prompt: "marker:SECOND_TURN_RESUMED",
                cwd: ctx.repoDir,
                tracingEnabled: false,
              },
              (ev) => turn2Events.push(ev),
            );
            assert.equal(turn2.status, "completed");
            assert.equal(turn2.resultText, "REPLY:SECOND_TURN_RESUMED");
            assert.equal(
              turn2Events.some(
                (ev) =>
                  ev.kind === "transcript_item" &&
                  ev.contentText?.includes("REPLY:FIRST_TURN_CONTEXT"),
              ),
              false,
              "Resumed turn transcript must not replay Turn 1 assistant output",
            );

            const resumedHttpReq = ctx.server.recordedRequests.findLast(
              (r) =>
                r.isTask &&
                r.latestUserText.includes("marker:SECOND_TURN_RESUMED"),
            );
            assert.ok(resumedHttpReq !== undefined);
            assert.equal(
              JSON.stringify(resumedHttpReq.messages).includes(
                "REPLY:FIRST_TURN_CONTEXT",
              ),
              true,
              "Cold session/resume must carry Turn 1 assistant message back to the LLM",
            );

            // 2b. Verify real mcode `session/load` pushes Turn 1 history replay chunks AND AcpAdapter isolates them from Turn 2b transcript.
            const loadProbeClient = new JsonRpcStdioClient({
              command: ctx.mcodePath,
              args: ["acp"],
              cwd: ctx.repoDir,
              env: buildManagedHarnessEnv(ctx.env),
            });
            const loadReplayNotifications: unknown[] = [];
            loadProbeClient.onNotification((notif) => {
              if (notif.method === "session/update") {
                loadReplayNotifications.push(notif.params);
              }
            });
            try {
              await loadProbeClient.request(
                "initialize",
                {
                  protocolVersion: 1,
                  clientCapabilities: {},
                  clientInfo: { name: "star-load-probe", version: "1.0.0" },
                },
                15_000,
              );
              await loadProbeClient.request(
                "session/load",
                {
                  sessionId: persistedNativeId,
                  cwd: ctx.repoDir,
                  mcpServers: [],
                },
                15_000,
              );
            } finally {
              await loadProbeClient.terminate();
            }
            const serializedLoadReplay = JSON.stringify(
              loadReplayNotifications,
            );
            assert.equal(
              serializedLoadReplay.includes("REPLY:FIRST_TURN_CONTEXT"),
              true,
              `Expected real mcode ${ctx.mcodeVersion} session/load to emit Turn 1 assistant replay notification`,
            );

            const adapterLoad = createMcodeAdapter({
              pool: new StdioWorkerPool(),
              daemonEnv: ctx.env,
              sessionRestoreMethod: "load",
            });
            try {
              const loadTurnEvents: HarnessStreamEvent[] = [];
              const turnLoad = await adapterLoad.runTurn(
                {
                  sessionId: "s_persist_load",
                  turnId: "t_persist_load",
                  nativeSessionId: persistedNativeId,
                  target: {
                    harness: "mcode",
                    model: "custom_provider:star-local/star-local",
                  },
                  prompt: "marker:LOAD_REPLAY_ISOLATED",
                  cwd: ctx.repoDir,
                  tracingEnabled: false,
                },
                (ev) => loadTurnEvents.push(ev),
              );
              assert.equal(turnLoad.status, "completed");
              assert.equal(turnLoad.resultText, "REPLY:LOAD_REPLAY_ISOLATED");
              assert.equal(
                loadTurnEvents.some(
                  (ev) =>
                    ev.kind === "transcript_item" &&
                    (ev.contentText?.includes("FIRST_TURN_CONTEXT") ||
                      ev.contentText?.includes("REPLY:FIRST_TURN_CONTEXT")),
                ),
                false,
                "Real mcode session/load replay must never be recorded as new turn transcript items",
              );
            } finally {
              await adapterLoad.shutdown();
            }

            // 3. HTTP 400 retry loop interrupted once via session/cancel -> stopReason=cancelled & usageIncomplete=true -> resume again!
            let canceled = false;
            ctx.server.setHandler(() => {
              if (!canceled) {
                canceled = true;
                setTimeout(() => {
                  void adapterB.interruptTurn("t_http400_cancel");
                }, 120);
              }
              return {
                httpError: {
                  status: 400,
                  body: {
                    error: {
                      message:
                        "Simulated HTTP 400 tool schema validation error",
                      type: "invalid_request_error",
                    },
                  },
                },
              };
            });

            const cancelEvents: HarnessStreamEvent[] = [];
            const turn3 = await adapterB.runTurn(
              {
                sessionId: "s_persist",
                turnId: "t_http400_cancel",
                nativeSessionId: persistedNativeId,
                target: {
                  harness: "mcode",
                  model: "custom_provider:star-local/star-local",
                },
                prompt: "marker:HTTP_400_RETRY_TURN",
                cwd: ctx.repoDir,
                tracingEnabled: false,
              },
              (ev) => cancelEvents.push(ev),
            );
            assert.equal(turn3.status, "interrupted");
            assert.equal(turn3.nativeContextRecoverable, true);
            const cancelUsage = cancelEvents.find(
              (ev): ev is Extract<HarnessStreamEvent, { kind: "usage" }> =>
                ev.kind === "usage",
            );
            assert.ok(cancelUsage !== undefined);
            assert.equal(cancelUsage.usageIncomplete, true);

            await adapterB.shutdown();
            ctx.server.setHandler(mcodeReply);

            // Restart process and recover the SAME nativeSessionId after HTTP 400 + cancel.
            const adapterC = createMcodeAdapter({
              pool: new StdioWorkerPool(),
              daemonEnv: ctx.env,
            });
            try {
              const turn4 = await adapterC.runTurn(
                {
                  sessionId: "s_persist",
                  turnId: "t_after_400_cancel",
                  nativeSessionId: persistedNativeId,
                  target: {
                    harness: "mcode",
                    model: "custom_provider:star-local/star-local",
                  },
                  prompt: "marker:RECOVERED_AFTER_CANCEL",
                  cwd: ctx.repoDir,
                  tracingEnabled: false,
                },
                () => {},
              );
              assert.equal(turn4.status, "completed");
              assert.equal(turn4.resultText, "REPLY:RECOVERED_AFTER_CANCEL");
            } finally {
              await adapterC.shutdown();
            }
          } finally {
            await adapterB.shutdown();
          }
        } finally {
          await adapterA.shutdown();
        }
      });
    },
  );
});
