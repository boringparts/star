import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { z } from "zod";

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

void describe("S2 real star CLI + daemon driving real opencode v2.4.5", () => {
  void it(
    "passes the 01 reusable minimal adapter behavior suite against real opencode serve",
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
              if (ctx.request.messages.at(-1)?.role === "tool") {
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
                        content: "opencode-s2-wrote-file\n",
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
                  expectedContent: "opencode-s2-wrote-file\n",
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

            // 1. `star models --refresh --json` displays both providers cleanly without leaking keys.
            const modelsCli = await runSourceCliCommand({
              args: ["models", "--refresh", "--json"],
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
                "--json",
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
                "--json",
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
                "--json",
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
              (r) => r.hasTools,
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
                args: ["status", sid, "--json"],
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
                args: ["logs", sid, "--json"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(logsCli.exitCode, 0, logsCli.stderr);

              const closeCli = await runSourceCliCommand({
                args: ["close", sid, "--json"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(closeCli.exitCode, 0, closeCli.stderr);
            }

            const doctorCli = await runSourceCliCommand({
              args: ["doctor", "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(doctorCli.exitCode, 0, doctorCli.stderr);
            const doctorData = parseStructuredData(
              doctorCli.stdout,
              z.object({
                diagnostics: z.object({
                  workerPool: z.object({
                    hits: z.number(),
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
            assert.ok(doctorData.diagnostics.workerPool.hits >= 1);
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
