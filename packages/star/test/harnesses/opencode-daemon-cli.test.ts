import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { expectedHarnessVersion } from "@star/tooling-config/verification-env";
import { z } from "zod";

import { createStarClient } from "../../src/client/index.ts";
import { runMinimalAdapterBehaviorSuite } from "../support/adapter-behavior-suite.ts";
import { startFakeChatCompletionsServer } from "../support/fake-chat-completions-server.ts";
import {
  buildOpenCodeConfigContent,
  withIsolatedOpenCodeTestEnv,
} from "../support/opencode-test-env.ts";
import { runSourceCliCommand } from "../support/test-harness.ts";

function parseStructuredData<S extends z.ZodType>(
  stdout: string,
  dataSchema: S,
): z.output<S> {
  const envelope = z
    .object({
      data: z.unknown(),
    })
    .parse(JSON.parse(stdout));
  return dataSchema.parse(envelope.data);
}

void describe(`Real star CLI + daemon driving real opencode v${expectedHarnessVersion("opencode")}`, () => {
  for (const background of [true, false]) {
    void it(
      background
        ? "delivers the first reply while a background shell owns the session, then records its automatic follow-up"
        : "records a foreground shell and subsequent write in one turn",
      { timeout: 60_000 },
      async (t) => {
        const model = await startFakeChatCompletionsServer();
        t.after(() => model.close());
        const configContent = buildOpenCodeConfigContent({
          providers: [
            {
              id: "local",
              baseUrl: `${model.baseUrl}/v1`,
              models: [{ id: "shell" }],
            },
          ],
        });
        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent },
          async ({ env, repoDir }) => {
            const gate = path.join(repoDir, "release");
            const result = path.join(repoDir, "completed.txt");
            const write = {
              toolCalls: [
                {
                  id: "write_result",
                  name: "shell",
                  arguments: {
                    command: "printf 'ready\\n' >> completed.txt",
                    timeout: 5000,
                  },
                },
              ],
            };
            model.setQueue([
              {
                toolCalls: [
                  {
                    id: "wait",
                    name: "shell",
                    arguments: {
                      command: background
                        ? "i=0; while [ ! -f release ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done; test -f release && echo ready"
                        : "echo ready",
                      timeout: 1000,
                    },
                  },
                ],
              },
              ...(background ? [{ text: "waiting" }] : []),
              write,
              { text: "done" },
            ]);
            const client = createStarClient({ env, cwd: repoDir });
            const { turn: first } = await client.invokeAndWait({
              harness: "opencode",
              model: "local/shell",
              workspace: "inherit",
              prompt: "Check readiness then write the result",
              timeoutMs: 20_000,
            });
            const { sessionId } = first;
            try {
              assert.equal(first.status, "completed", first.error?.message);
              assert.equal(first.replyDeliveryStatus, "delivered");
              assert.ok(first.endedAt);
              assert.equal(first.resultText, background ? "waiting" : "done");
              let writer = first.turnId;
              if (background) {
                assert.equal(existsSync(result), false);
                const busy = await client.getSessionStatus({ sessionId });
                assert.equal(busy.session.summaryStatus, "running");
                assert.equal(busy.session.turnCount, 2);
                assert.equal(busy.toolCallsCount, 1);
                const next = busy.latestTurn;
                assert.equal(next?.backgroundOfTurnId, first.turnId);
                assert.equal(next.status, "running");
                assert.equal(next.promptText, undefined);
                await assert.rejects(
                  client.sendTurn({ sessionId, prompt: "overlap" }),
                  { code: "ACTIVE_TURN_RUNNING" },
                );
                await assert.rejects(client.closeSession({ sessionId }), {
                  code: "ACTIVE_TURN_RUNNING",
                });
                writer = next.turnId;
                writeFileSync(gate, "go");
                const wait = await client.waitForTurns({
                  ids: [writer],
                  timeoutMs: 20_000,
                });
                assert.equal(wait.turns[0]?.status, "completed");
                assert.equal(wait.turns[0].replyDeliveryStatus, "delivered");
                assert.equal(wait.turns[0].resultText, "done");
                const { turn } = await client.getTurnStatus({
                  turnId: first.turnId,
                });
                assert.equal(turn.resultText, first.resultText);
                assert.equal(turn.endedAt, first.endedAt);
              }
              const idle = await client.getSessionStatus({ sessionId });
              assert.equal(idle.session.summaryStatus, "idle");
              assert.equal(idle.session.turnCount, background ? 2 : 1);
              assert.equal(readFileSync(result, "utf8"), "ready\n");
              const { items } = await client.listToolCalls({ sessionId });
              assert.equal(items.length, 2);
              assert.equal(items[0]?.turnId, first.turnId);
              assert.equal(items[0].toolName, "shell");
              const last = await client.getToolCall({
                sessionId,
                toolCallId: items[1]!.toolCallId,
              });
              assert.equal(last.turnId, writer);
              assert.equal(last.toolCall.status, "completed");
              assert.match(last.input.contentText ?? "", /completed\.txt/u);
              const transcript = await client.listTranscript({ sessionId });
              assert.equal(
                transcript.items.filter((entry) => entry.kind === "user_prompt")
                  .length,
                1,
              );
              await client.closeSession({ sessionId });
            } catch (error) {
              writeFileSync(gate, "go");
              await client
                .closeSession({ sessionId, force: true })
                .catch(() => {});
              throw error;
            }
          },
        );
      },
    );
  }

  void it(
    "passes the reusable minimal adapter behavior suite against real opencode serve",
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
                  name: "Star One Same ID",
                  reasoning: true,
                  toolCall: true,
                  variants: ["high", "low"],
                },
              ],
            },
          ],
        });

        await withIsolatedOpenCodeTestEnv(
          t,
          { configContent, dbMode: "memory" },
          async (envCtx) => {
            fakeServer.setHandler((ctx) => {
              if (ctx.latestToolResult !== undefined) {
                return { text: "Wrote generated/opencode-output.txt" };
              }
              if (ctx.latestUserText === "write-opencode-file") {
                return {
                  toolCalls: [
                    {
                      id: `call_oc_write_${String(ctx.seq)}`,
                      name: "write",
                      arguments: {
                        path: "generated/opencode-output.txt",
                        content: "opencode-wrote-file\n",
                      },
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "hang-opencode") {
                return { hangUntilAborted: true };
              }
              return { text: "OpenCode suite ok" };
            });

            const client = await envCtx.getDaemonClient();
            await runMinimalAdapterBehaviorSuite({
              client,
              cwd: envCtx.repoDir,
              target: {
                harness: "opencode",
                model: "star-one/same/id",
                effort: "high",
                unsupportedEffort: "invalid-effort-999",
                workspaceWriteFile: {
                  prompt: "write-opencode-file",
                  relativePath: "generated/opencode-output.txt",
                  expectedContent: "opencode-wrote-file\n",
                },
                hangPrompt: "hang-opencode",
                simplePrompt: "ping-opencode",
              },
            });
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    "displays multi-provider same/id models and routes CLI invoke/status/logs/close/doctor without leaks",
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
              apiKey: "SECRET_ONE_API_KEY",
              headers: { "x-secret-one": "HEADER_SECRET_ONE" },
              models: [
                {
                  id: "same/id",
                  name: "Shared One",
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
              apiKey: "SECRET_TWO_API_KEY",
              headers: { "x-secret-two": "HEADER_SECRET_TWO" },
              models: [
                {
                  id: "same/id",
                  name: "Shared Two",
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
          { configContent, dbMode: "memory" },
          async (envCtx) => {
            fakeServer.setHandler((ctx) => ({
              text: `Reply from ${ctx.request.providerPrefix} for ${ctx.latestUserText}`,
              usage: {
                prompt_tokens: 14,
                completion_tokens: 6,
                total_tokens: 20,
              },
            }));

            // 1. `star models --refresh` displays both providers cleanly without leaking keys.
            const modelsCli = await runSourceCliCommand({
              args: ["models", "--refresh"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(modelsCli.exitCode, 0, modelsCli.stderr);
            assert.equal(modelsCli.stdout.includes("SECRET_"), false);
            assert.equal(modelsCli.stdout.includes("HEADER_SECRET_"), false);

            const catalog = parseStructuredData(
              modelsCli.stdout,
              z.object({
                harnesses: z.array(
                  z.object({ harness: z.string(), status: z.string() }),
                ),
                models: z.array(
                  z.object({
                    harness: z.string(),
                    model: z.string(),
                    provider: z.string().optional(),
                    supportedEfforts: z.array(z.string()),
                    enabled: z.boolean(),
                  }),
                ),
              }),
            );
            assert.equal(
              catalog.harnesses.find((h) => h.harness === "opencode")?.status,
              "ready",
            );
            const mOne = catalog.models.find(
              (m) => m.harness === "opencode" && m.model === "star-one/same/id",
            );
            const mTwo = catalog.models.find(
              (m) => m.harness === "opencode" && m.model === "star-two/same/id",
            );
            assert.ok(mOne !== undefined && mTwo !== undefined);
            assert.equal(mOne.provider, "star-one");
            assert.deepStrictEqual(mOne.supportedEfforts, ["high"]);
            assert.equal(mTwo.provider, "star-two");
            assert.deepStrictEqual(mTwo.supportedEfforts, []);

            // 2. Rejects borrowing `high` effort onto `star-two/same/id`.
            const rejectedCli = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "opencode",
                "--model",
                "star-two/same/id",
                "--effort",
                "high",
                "--workspace",
                "inherit",
                "--prompt",
                "bad-effort",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.notEqual(rejectedCli.exitCode, 0);

            // 3. Dispatches both providers via CLI `invoke`, inspects `status` and `logs`, then closes cleanly.
            const inv1 = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "opencode",
                "--model",
                "star-one/same/id",
                "--effort",
                "high",
                "--workspace",
                "inherit",
                "--prompt",
                "cli-one",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(inv1.exitCode, 0, inv1.stderr);
            const inv1Data = parseStructuredData(
              inv1.stdout,
              z.object({
                sessionId: z.string(),
                turnId: z.string(),
                status: z.string(),
                effortSelection: z.string(),
                resultText: z.string().optional(),
              }),
            );
            assert.equal(inv1Data.status, "completed");
            assert.equal(inv1Data.effortSelection, "explicit");

            const inv2 = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "opencode",
                "--model",
                "star-two/same/id",
                "--workspace",
                "inherit",
                "--prompt",
                "cli-two",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(inv2.exitCode, 0, inv2.stderr);
            const inv2Data = parseStructuredData(
              inv2.stdout,
              z.object({
                sessionId: z.string(),
                turnId: z.string(),
                status: z.string(),
                effortSelection: z.string(),
                resultText: z.string().optional(),
              }),
            );
            assert.equal(inv2Data.status, "completed");
            assert.equal(inv2Data.effortSelection, "harness_default");

            const agentReqs = fakeServer.recordedRequests.filter(
              (r) => r.isTask,
            );
            assert.equal(
              agentReqs.filter((r) => r.providerPrefix === "/one").length,
              1,
            );
            assert.equal(
              agentReqs.filter((r) => r.providerPrefix === "/two").length,
              1,
            );

            for (const [sid, expectedProvider] of [
              [inv1Data.sessionId, "star-one"],
              [inv2Data.sessionId, "star-two"],
            ] as const) {
              const statusCli = await runSourceCliCommand({
                args: ["status", sid],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(statusCli.exitCode, 0, statusCli.stderr);
              const statusData = parseStructuredData(
                statusCli.stdout,
                z.object({
                  session: z.object({
                    observedTarget: z
                      .object({
                        provider: z.string().optional(),
                        model: z.string().optional(),
                      })
                      .optional(),
                  }),
                }),
              );
              assert.equal(
                statusData.session.observedTarget?.provider,
                expectedProvider,
              );
              assert.equal(
                statusData.session.observedTarget?.model,
                `${expectedProvider}/same/id`,
              );

              const logsCli = await runSourceCliCommand({
                args: ["logs", sid],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(logsCli.exitCode, 0, logsCli.stderr);

              const closeCli = await runSourceCliCommand({
                args: ["close", sid],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(closeCli.exitCode, 0, closeCli.stderr);
            }

            const doctorCli = await runSourceCliCommand({
              args: ["doctor"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(doctorCli.exitCode, 0, doctorCli.stderr);
            const doctorData = parseStructuredData(
              doctorCli.stdout,
              z.object({
                diagnostics: z.object({
                  workerPool: z.object({
                    misses: z.number(),
                    managedProcesses: z.array(z.unknown()),
                  }),
                  harnesses: z.array(
                    z.object({
                      harness: z.string(),
                      status: z.string(),
                      version: z.string().optional(),
                    }),
                  ),
                }),
              }),
            );
            assert.ok(doctorData.diagnostics.workerPool.misses >= 2);
            assert.deepStrictEqual(
              doctorData.diagnostics.workerPool.managedProcesses,
              [],
            );
            const ocHealth = doctorData.diagnostics.harnesses.find(
              (h) => h.harness === "opencode",
            );
            assert.equal(ocHealth?.status, "ready");
            assert.equal(ocHealth?.version, envCtx.opencodeVersion);
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );
});
