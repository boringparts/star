import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import { runMinimalAdapterBehaviorSuite } from "../support/adapter-behavior-suite.ts";
import {
  buildFakeCodexConfigOverrides,
  withIsolatedCodexTestEnv,
  writeSyntheticCodexAuthFile,
} from "../support/codex-test-env.ts";
import { startFakeResponsesServer } from "../support/fake-responses-server.ts";
import { runSourceCliCommand } from "../support/test-harness.ts";

function parseStructuredData<S extends z.ZodType>(
  stdout: string,
  dataSchema: S,
): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly kind: string;
  readonly data: z.output<S>;
} {
  const envelope = z
    .object({
      schemaVersion: z.string(),
      command: z.string(),
      kind: z.string(),
      data: z.unknown(),
    })
    .parse(JSON.parse(stdout));
  return {
    schemaVersion: envelope.schemaVersion,
    command: envelope.command,
    kind: envelope.kind,
    data: dataSchema.parse(envelope.data),
  };
}

function isFunctionCallOutputItem(item: unknown): boolean {
  return (
    typeof item === "object" &&
    item !== null &&
    "type" in item &&
    item.type === "function_call_output"
  );
}

void describe("S2 real star CLI + daemon driving real codex-cli 0.177.0", () => {
  void it(
    "passes the 01 reusable minimal adapter behavior suite against real codex app-server",
    { timeout: 30_000 },
    async (t) => {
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
            const client = await envCtx.getDaemonClient();
            const modelsRes = await client.v1.models.$get({
              query: { cwd: envCtx.repoDir, refresh: "true" },
            });
            assert.equal(modelsRes.status, 200);
            const catalog = await modelsRes.json();
            const codexModel =
              catalog.models.find(
                (m) => m.harness === "codex" && m.supportedEfforts.length >= 2,
              ) ?? catalog.models.find((m) => m.harness === "codex");
            assert.ok(codexModel !== undefined);
            const explicitEffort =
              codexModel.supportedEfforts.find(
                (e) => e !== codexModel.defaultEffort,
              ) ?? codexModel.supportedEfforts[0];
            assert.ok(explicitEffort !== undefined);

            fakeServer.setHandler((ctx) => {
              if (isFunctionCallOutputItem(ctx.request.input.at(-1))) {
                return {
                  items: [
                    {
                      kind: "message",
                      id: `msg_suite_done_${String(ctx.seq)}`,
                      phase: "final_answer",
                      text: "Wrote generated/codex-output.txt",
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "write-codex-file") {
                return {
                  items: [
                    {
                      kind: "function_call",
                      id: "fc_suite_write",
                      callId: "call_suite_write",
                      name: "exec_command",
                      arguments: {
                        cmd: "mkdir -p generated && printf 'codex-s2-suite\\n' > generated/codex-output.txt",
                      },
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "hang-codex-turn") {
                return { hangUntilAborted: true };
              }
              return {
                items: [
                  {
                    kind: "message",
                    id: `msg_suite_${String(ctx.seq)}`,
                    phase: "final_answer",
                    text: "Simple codex response.",
                  },
                ],
              };
            });

            await runMinimalAdapterBehaviorSuite({
              client,
              cwd: envCtx.repoDir,
              target: {
                harness: "codex",
                model: codexModel.model,
                effort: explicitEffort,
                unsupportedEffort: "ultra-nonexistent-effort",
                workspaceWriteFile: {
                  relativePath: "generated/codex-output.txt",
                  expectedContent: "codex-s2-suite\n",
                  prompt: "write-codex-file",
                },
                hangPrompt: "hang-codex-turn",
                simplePrompt: "simple-codex-check",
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
    "drives full star CLI workflow (models -> invoke -> tools/truncation -> ledger/quota -> resume -> AbortSignal interrupt -> close)",
    { timeout: 45_000 },
    async (t) => {
      const fakeServer = await startFakeResponsesServer({
        whamUsage: {
          planType: "plus",
          allowed: true,
          limitReached: false,
          primary: {
            usedPercent: 18,
            windowDurationMins: 300,
            resetsAtSec: 1_797_400_000,
          },
          secondary: {
            usedPercent: 7,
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
            writeFileSync(
              path.join(envCtx.repoDir, "small.txt"),
              "CLI_SMALL_OK\n",
              "utf8",
            );
            writeFileSync(
              path.join(envCtx.repoDir, "big.txt"),
              `${"K".repeat(1_300_000)}\nEND_OF_BIG\n`,
              "utf8",
            );

            // 1. Discover dynamic models via `star models --json`
            const modelsCli = await runSourceCliCommand({
              args: ["models", "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(modelsCli.exitCode, 0, modelsCli.stderr);
            const modelsData = parseStructuredData(
              modelsCli.stdout,
              z.object({
                models: z.array(
                  z.object({
                    harness: z.string(),
                    model: z.string(),
                    supportedEfforts: z.array(z.string()),
                    defaultEffort: z.string().optional(),
                  }),
                ),
              }),
            ).data;
            const selectedModel =
              modelsData.models.find(
                (m) => m.harness === "codex" && m.supportedEfforts.length >= 2,
              ) ?? modelsData.models.find((m) => m.harness === "codex");
            assert.ok(selectedModel !== undefined);
            const explicitEffort =
              selectedModel.supportedEfforts.find(
                (e) => e !== selectedModel.defaultEffort,
              ) ?? selectedModel.supportedEfforts[0];
            assert.ok(explicitEffort !== undefined);

            let turnStep = 0;
            fakeServer.setHandler((ctx) => {
              const lastIsToolOutput = isFunctionCallOutputItem(
                ctx.request.input.at(-1),
              );

              if (ctx.latestUserText === "first-cli-turn") {
                if (!lastIsToolOutput) {
                  turnStep = 1;
                  return {
                    headers: {
                      "x-codex-primary-used-percent": "41",
                      "x-codex-primary-window-minutes": "720",
                      "x-codex-primary-reset-at": "1797500000",
                    },
                    items: [
                      {
                        kind: "reasoning",
                        id: "rs_cli_1",
                        summary: ["Checking small and large files"],
                        content: ["need two commands"],
                      },
                      {
                        kind: "message",
                        id: "msg_cli_comm",
                        phase: "commentary",
                        text: "Inspecting files now...",
                      },
                      {
                        kind: "function_call",
                        id: "fc_cli_small",
                        callId: "call_cli_small",
                        name: "exec_command",
                        arguments: { cmd: "cat small.txt" },
                      },
                    ],
                    usage: {
                      input_tokens: 120,
                      cached_tokens: 30,
                      cache_write_tokens: 12,
                      output_tokens: 18,
                      reasoning_tokens: 6,
                      total_tokens: 150,
                    },
                  };
                }
                if (turnStep === 1) {
                  turnStep = 2;
                  return {
                    items: [
                      {
                        kind: "function_call",
                        id: "fc_cli_big",
                        callId: "call_cli_big",
                        name: "exec_command",
                        arguments: { cmd: "cat big.txt" },
                      },
                    ],
                    usage: {
                      input_tokens: 210,
                      cached_tokens: 40,
                      cache_write_tokens: 8,
                      output_tokens: 22,
                      reasoning_tokens: 4,
                      total_tokens: 240,
                    },
                  };
                }
                if (turnStep === 2) {
                  turnStep = 3;
                  return {
                    items: [
                      {
                        kind: "function_call",
                        id: "fc_cli_stream",
                        callId: "call_cli_stream",
                        name: "exec_command",
                        arguments: {
                          cmd: 'sleep 0.2; printf "DELTA_1\\n"; sleep 0.2; printf "DELTA_2\\n"',
                        },
                      },
                    ],
                    usage: {
                      input_tokens: 90,
                      cached_tokens: 10,
                      cache_write_tokens: 0,
                      output_tokens: 10,
                      reasoning_tokens: 2,
                      total_tokens: 100,
                    },
                  };
                }
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_cli_final",
                      phase: "final_answer",
                      text: "Inspected small and big outputs.",
                    },
                  ],
                  usage: {
                    input_tokens: 300,
                    cached_tokens: 60,
                    cache_write_tokens: 0,
                    output_tokens: 30,
                    reasoning_tokens: 5,
                    total_tokens: 330,
                  },
                };
              }

              if (ctx.latestUserText === "second-cli-turn") {
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_cli_turn2",
                      phase: "final_answer",
                      text: "Second turn completed with explicit effort.",
                    },
                  ],
                  usage: {
                    input_tokens: 80,
                    cached_tokens: 10,
                    cache_write_tokens: 2,
                    output_tokens: 14,
                    reasoning_tokens: 3,
                    total_tokens: 96,
                  },
                };
              }

              return {
                items: [
                  {
                    kind: "reasoning",
                    id: "rs_cli_int",
                    summary: ["Reasoning before CLI interrupt"],
                    content: [],
                  },
                  {
                    kind: "message",
                    id: "msg_cli_int_comm",
                    phase: "commentary",
                    text: "Starting long command before interrupt...",
                  },
                  {
                    kind: "function_call",
                    id: "fc_cli_hang",
                    callId: "call_cli_hang",
                    name: "exec_command",
                    arguments: { cmd: "sleep 15" },
                  },
                ],
              };
            });

            // 2. First `star invoke` (omitted effort -> harness_default, small + >1MB tool outputs, rateLimits header)
            const inv1 = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "codex",
                "--model",
                selectedModel.model,
                "--workspace",
                "inherit",
                "-p",
                "first-cli-turn",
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
            ).data;
            assert.equal(inv1Data.status, "completed");
            assert.equal(inv1Data.effortSelection, "harness_default");
            assert.equal(
              inv1Data.resultText,
              "Inspected small and big outputs.",
            );

            // Verify persisted SQLite transcript, truncation metadata, ledger 5-dim usage, and rateLimits via DaemonClient
            const client = await envCtx.getDaemonClient();
            const txRes = await client.v1.sessions[
              ":sessionId"
            ].transcript.$get({
              param: { sessionId: inv1Data.sessionId },
              query: { turnId: inv1Data.turnId },
            });
            assert.equal(txRes.status, 200);
            const tx = await txRes.json();

            assert.ok(tx.items.some((e) => e.kind === "user_prompt"));
            assert.ok(tx.items.some((e) => e.kind === "thought_summary"));
            assert.ok(tx.items.some((e) => e.kind === "thought"));
            assert.ok(
              tx.items.some(
                (e) =>
                  e.kind === "assistant_message" &&
                  e.harnessVersion === envCtx.codexVersion,
              ),
            );
            const truncatedEntry = tx.items.find(
              (e) =>
                e.kind === "tool_call" &&
                e.completeness === "truncated_by_harness",
            );
            assert.ok(truncatedEntry !== undefined);
            assert.ok(
              truncatedEntry.omittedBytes !== undefined &&
                truncatedEntry.omittedBytes > 0,
            );
            const fullEntryRes = await client.v1["transcript-entries"][
              ":entryId"
            ].$get({
              param: { entryId: truncatedEntry.entryId },
            });
            assert.equal(fullEntryRes.status, 200);
            const fullEntry = await fullEntryRes.json();
            assert.equal(fullEntry.completeness, "truncated_by_harness");
            assert.equal(fullEntry.nativeType, "commandExecution");
            assert.equal(fullEntry.nativeItemId, "call_cli_big");
            assert.ok(fullEntry.contentText?.includes("bytes omitted"));
            assert.equal(fullEntry.contentText?.startsWith("{"), false);

            const completeToolEntry = tx.items.find(
              (e) =>
                e.kind === "tool_call" &&
                e.completeness === "complete" &&
                e.summary?.includes("cat small.txt"),
            );
            assert.ok(completeToolEntry !== undefined);
            assert.equal(completeToolEntry.nativeType, "commandExecution");
            assert.equal(completeToolEntry.nativeItemId, "call_cli_small");

            // Verify real Codex outputDelta chunks collapsed equivalently into final commandExecution entry
            const streamEntries = tx.items.filter(
              (e) => e.nativeItemId === "call_cli_stream",
            );
            assert.equal(streamEntries.length, 2);
            assert.deepStrictEqual(
              streamEntries.map((e) => e.role),
              ["standalone", "final"],
            );
            assert.equal(streamEntries[1]?.nativeType, "commandExecution");
            const streamRecRes = await client.v1["transcript-entries"][
              ":entryId"
            ].$get({
              param: { entryId: streamEntries[1].entryId },
            });
            assert.equal(streamRecRes.status, 200);
            const streamRec = z
              .looseObject({
                contentText: z.string().optional(),
                starFoldMetadata: z
                  .object({
                    deltaCount: z.number().optional(),
                  })
                  .optional(),
              })
              .parse(await streamRecRes.json());
            assert.equal(streamRec.contentText, "DELTA_1\nDELTA_2\n");
            const foldMeta = streamRec.starFoldMetadata;
            assert.ok(
              foldMeta !== undefined && (foldMeta.deltaCount ?? 0) >= 2,
              `Expected collapsed outputDelta metadata on real Codex tool output, got ${JSON.stringify(streamRec)}`,
            );

            const ledgerRes = await client.v1.sessions[
              ":sessionId"
            ].ledger.$get({
              param: { sessionId: inv1Data.sessionId },
            });
            assert.equal(ledgerRes.status, 200);
            const ledger = await ledgerRes.json();
            assert.equal(ledger.items.length, 1);
            assert.equal(ledger.items[0]?.harnessVersion, envCtx.codexVersion);
            assert.equal(ledger.items[0]?.cost, undefined);
            assert.ok(ledger.items[0]?.quotaSnapshotId !== undefined);
            assert.deepStrictEqual(ledger.items[0]?.tokens, {
              inputTokens: 720,
              cachedInputTokens: 140,
              cacheWriteInputTokens: 20,
              outputTokens: 80,
              reasoningOutputTokens: 17,
              totalTokens: 820,
            });

            // Cached quota from account/rateLimits/updated header (windowDurationMins: 720)
            const quotaCachedRes = await client.v1.quota.$get({
              query: { refresh: "false" },
            });
            assert.equal(quotaCachedRes.status, 200);
            const quotaCached = await quotaCachedRes.json();
            const codexQuota1 = quotaCached.snapshots.find(
              (s) => s.harness === "codex",
            );
            assert.ok(
              codexQuota1?.windows.some(
                (w) => w.windowDurationMins === 720 && w.usedPercent === 41,
              ),
            );

            // Live refresh via /v1/quota?refresh=true after primary window duration changes
            fakeServer.setWhamUsage({
              planType: "pro",
              allowed: true,
              limitReached: false,
              primary: {
                usedPercent: 63,
                windowDurationMins: 10080,
                resetsAtSec: 1_797_850_000,
              },
              secondary: null,
            });
            const quotaLiveRes = await client.v1.quota.$get({
              query: { refresh: "true" },
            });
            assert.equal(quotaLiveRes.status, 200);
            const quotaLive = await quotaLiveRes.json();
            const codexQuota2 = quotaLive.snapshots.find(
              (s) => s.harness === "codex",
            );
            assert.ok(
              codexQuota2?.windows.some(
                (w) => w.windowDurationMins === 10080 && w.usedPercent === 63,
              ),
            );

            // 3. Second `star invoke` with explicit effort -> explicit effort selection & worker pool reuse
            const inv2 = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "codex",
                "--model",
                selectedModel.model,
                "--effort",
                explicitEffort,
                "--workspace",
                "inherit",
                "-p",
                "second-cli-turn",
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
            ).data;
            assert.notEqual(inv2Data.sessionId, inv1Data.sessionId);
            assert.equal(inv2Data.status, "completed");
            assert.equal(inv2Data.effortSelection, "explicit");
            assert.equal(
              inv2Data.resultText,
              "Second turn completed with explicit effort.",
            );

            // Verify `star status`, `star list`, and `star logs`
            const statusCli = await runSourceCliCommand({
              args: ["status", inv1Data.sessionId, "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(statusCli.exitCode, 0, statusCli.stderr);
            const statusData = parseStructuredData(
              statusCli.stdout,
              z.object({
                session: z.object({
                  sessionId: z.string(),
                  observedTarget: z
                    .object({
                      nativeSessionId: z.string().optional(),
                      harnessVersion: z.string().optional(),
                      effort: z.string().optional(),
                    })
                    .optional(),
                }),
              }),
            ).data;
            assert.ok(
              statusData.session.observedTarget?.nativeSessionId !== undefined,
            );
            assert.equal(
              statusData.session.observedTarget.harnessVersion,
              envCtx.codexVersion,
            );
            assert.equal(
              statusData.session.observedTarget.effort,
              undefined,
              "Omitted effort must keep observedTarget.effort undefined when Codex reports null",
            );

            const status2Cli = await runSourceCliCommand({
              args: ["status", inv2Data.sessionId, "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(status2Cli.exitCode, 0, status2Cli.stderr);
            const status2Data = parseStructuredData(
              status2Cli.stdout,
              z.object({
                session: z.object({
                  observedTarget: z
                    .object({
                      effort: z.string().optional(),
                    })
                    .optional(),
                }),
              }),
            ).data;
            assert.equal(
              status2Data.session.observedTarget?.effort,
              explicitEffort,
              "Explicit effort must be updated in SQLite via Codex thread/settings/updated",
            );

            const listCli = await runSourceCliCommand({
              args: ["list", "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(listCli.exitCode, 0, listCli.stderr);

            const logsCli = await runSourceCliCommand({
              args: ["logs", inv1Data.sessionId, "--tail", "10"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(logsCli.exitCode, 0, logsCli.stderr);

            // 4. Foreground CLI interrupt via AbortSignal on Codex after pre-interrupt items & sleep tool start;
            //    verify turn/completed with itemsView: "notLoaded" preserves streamed items in SQLite.
            const controller = new AbortController();
            const cliPromise = runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "codex",
                "--model",
                selectedModel.model,
                "--workspace",
                "inherit",
                "-p",
                "hang-cli-turn",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
              signal: controller.signal,
            });

            const deadline = Date.now() + 10_000;
            let hangSessionId: string | undefined;
            while (Date.now() < deadline) {
              const sessRes = await client.v1.sessions.$get({
                query: { allRepos: "true", includeClosed: "false" },
              });
              if (sessRes.status === 200) {
                const sessList = await sessRes.json();
                const runningSess = sessList.items.find(
                  (s) =>
                    s.sessionId !== inv1Data.sessionId &&
                    s.sessionId !== inv2Data.sessionId &&
                    s.summaryStatus === "running",
                );
                if (runningSess !== undefined) {
                  const hangTxRes = await client.v1.sessions[
                    ":sessionId"
                  ].transcript.$get({
                    param: { sessionId: runningSess.sessionId },
                    query: {},
                  });
                  if (hangTxRes.status === 200) {
                    const hangTx = await hangTxRes.json();
                    const hasThought = hangTx.items.some(
                      (i) => i.nativeItemId === "rs_cli_int",
                    );
                    const hasComment = hangTx.items.some(
                      (i) => i.nativeItemId === "msg_cli_int_comm",
                    );
                    const hasStartedTool = hangTx.toolCalls.some(
                      (tc) =>
                        tc.toolCallId === "call_cli_hang" &&
                        tc.status === "started",
                    );
                    if (hasThought && hasComment && hasStartedTool) {
                      hangSessionId = runningSess.sessionId;
                      break;
                    }
                  }
                }
              }
              await new Promise((r) => setTimeout(r, 40));
            }
            assert.ok(
              hangSessionId !== undefined,
              "Timed out waiting for pre-interrupt reasoning, commentary, and sleep tool to stream into daemon",
            );
            controller.abort("SIGINT");

            const abortedCli = await cliPromise;
            assert.equal(abortedCli.exitCode, 1);
            const errData = z
              .object({
                data: z.object({
                  sessionId: z.string(),
                  status: z.string(),
                }),
              })
              .parse(JSON.parse(abortedCli.stderr));
            assert.equal(errData.data.status, "interrupted");

            const afterIntTxRes = await client.v1.sessions[
              ":sessionId"
            ].transcript.$get({
              param: { sessionId: errData.data.sessionId },
              query: {},
            });
            assert.equal(afterIntTxRes.status, 200);
            const afterIntTx = await afterIntTxRes.json();
            assert.ok(
              afterIntTx.items.some(
                (i) =>
                  i.kind === "thought_summary" &&
                  i.nativeItemId === "rs_cli_int",
              ),
              "Expected pre-interrupt reasoning summary to survive itemsView=notLoaded",
            );
            assert.ok(
              afterIntTx.items.some(
                (i) =>
                  i.kind === "assistant_message" &&
                  i.nativeItemId === "msg_cli_int_comm",
              ),
              "Expected pre-interrupt commentary message to survive itemsView=notLoaded",
            );
            const interruptedTool = afterIntTx.toolCalls.find(
              (tc) => tc.toolCallId === "call_cli_hang",
            );
            assert.equal(interruptedTool?.status, "interrupted");
            assert.equal(interruptedTool?.completeness, "partial_interrupted");

            const closeAborted = await runSourceCliCommand({
              args: ["close", errData.data.sessionId, "--json"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closeAborted.exitCode, 0, closeAborted.stderr);

            // 5. Close both sessions and verify `star doctor --json` + zero managed worker processes
            for (const sid of [inv1Data.sessionId, inv2Data.sessionId]) {
              const closeRes = await runSourceCliCommand({
                args: ["close", sid, "--json"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(closeRes.exitCode, 0, closeRes.stderr);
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
                }),
              }),
            ).data;
            assert.ok(doctorData.diagnostics.workerPool.hits >= 1);
            assert.deepStrictEqual(
              doctorData.diagnostics.workerPool.managedProcesses,
              [],
            );
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );
});
