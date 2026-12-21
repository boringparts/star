import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import { z } from "zod";

import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  JsonRpcStdioClient,
  StdioWorkerPool,
} from "../../src/adapters/jsonrpc-stdio.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { runMinimalAdapterBehaviorSuite } from "../support/adapter-behavior-suite.ts";
import {
  buildFakeCodexConfigOverrides,
  codexIsolationDisableFlags,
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

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

void describe(`Real star CLI + daemon driving real codex-cli ${pinnedHarnessVersions.codex.version}`, () => {
  void it(
    "passes the reusable minimal adapter behavior suite against real codex app-server",
    { timeout: 30_000 },
    async (t) => {
      const hostHome = os.homedir();
      const homeEntriesBefore = new Set(readdirSync(hostHome));
      const minimaxDir = path.join(hostHome, ".minimax");
      const minimaxMtimeBefore = existsSync(minimaxDir)
        ? statSync(minimaxDir).mtimeMs
        : undefined;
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
                        cmd: "mkdir -p generated && printf 'codex-suite\\n' > generated/codex-output.txt",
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
                  expectedContent: "codex-suite\n",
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
      const homeEntriesAfter = new Set(readdirSync(hostHome));
      const addedHomeEntries = [...homeEntriesAfter].filter(
        (entry) => !homeEntriesBefore.has(entry),
      );
      assert.deepStrictEqual(
        addedHomeEntries,
        [],
        `Isolated Codex test leaked entries in host $HOME (${hostHome}): ${addedHomeEntries.join(", ")}`,
      );
      assert.equal(
        existsSync(path.join(hostHome, ".agy-gem")),
        homeEntriesBefore.has(".agy-gem"),
      );
      if (minimaxMtimeBefore !== undefined) {
        assert.equal(statSync(minimaxDir).mtimeMs, minimaxMtimeBefore);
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

            // 1. Discover dynamic models via `star models`
            const modelsCli = await runSourceCliCommand({
              args: ["models"],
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
              query: {},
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
              args: ["status", inv1Data.sessionId],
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
              args: ["status", inv2Data.sessionId],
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
              args: ["list"],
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
                  const hangToolsRes = await client.v1.sessions[
                    ":sessionId"
                  ].tools.$get({
                    param: { sessionId: runningSess.sessionId },
                    query: {},
                  });
                  if (hangTxRes.status === 200 && hangToolsRes.status === 200) {
                    const hangTx = await hangTxRes.json();
                    const hangTools = await hangToolsRes.json();
                    const hasThought = hangTx.items.some(
                      (i) => i.nativeItemId === "rs_cli_int",
                    );
                    const hasComment = hangTx.items.some(
                      (i) => i.nativeItemId === "msg_cli_int_comm",
                    );
                    const hasStartedTool = hangTools.items.some(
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
            const afterIntToolsRes = await client.v1.sessions[
              ":sessionId"
            ].tools.$get({
              param: { sessionId: errData.data.sessionId },
              query: {},
            });
            assert.equal(afterIntToolsRes.status, 200);
            const afterIntTools = await afterIntToolsRes.json();
            const interruptedTool = afterIntTools.items.find(
              (tc) => tc.toolCallId === "call_cli_hang",
            );
            assert.equal(interruptedTool?.status, "interrupted");
            assert.equal(interruptedTool?.completeness, "partial_interrupted");

            const closeAborted = await runSourceCliCommand({
              args: ["close", errData.data.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closeAborted.exitCode, 0, closeAborted.stderr);

            // 5. Close both sessions and verify `star doctor` + zero managed worker processes
            for (const sid of [inv1Data.sessionId, inv2Data.sessionId]) {
              const closeRes = await runSourceCliCommand({
                args: ["close", sid],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(closeRes.exitCode, 0, closeRes.stderr);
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
                }),
              }),
            ).data;
            assert.ok(doctorData.diagnostics.workerPool.misses >= 2);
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

  void it(
    "completes full Codex CLI worktree lifecycle: create -> prep -> send -> interrupt -> daemon restart -> thread/resume -> commit -> close preservedGitRef",
    { timeout: 120_000 },
    async (t) => {
      const fakeServer = await startFakeResponsesServer({
        whamUsage: {
          planType: "plus",
          allowed: true,
          limitReached: false,
          primary: {
            usedPercent: 10,
            windowDurationMins: 300,
            resetsAtSec: 1_797_400_000,
          },
          secondary: {
            usedPercent: 4,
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

            const modelsCli = await runSourceCliCommand({
              args: ["models"],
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
                  }),
                ),
              }),
            ).data;
            const selectedModel = modelsData.models.find(
              (m) => m.harness === "codex",
            );
            assert.ok(selectedModel !== undefined);

            let observedResumeSawPriorContext = false;
            fakeServer.setHandler((ctx) => {
              const lastIsToolOutput = isFunctionCallOutputItem(
                ctx.request.input.at(-1),
              );
              if (ctx.latestUserText === "turn1-read-prep") {
                if (!lastIsToolOutput) {
                  return {
                    items: [
                      {
                        kind: "message",
                        id: "msg_wt_t1_comm",
                        phase: "commentary",
                        text: "Reading caller-placed prep-context.txt in worktree...",
                      },
                      {
                        kind: "function_call",
                        id: "fc_wt_t1",
                        callId: "call_wt_t1",
                        name: "exec_command",
                        arguments: { cmd: "cat prep-context.txt" },
                      },
                    ],
                  };
                }
                assert.ok(
                  ctx.latestFunctionCallOutput?.includes(
                    "CODEX_SECRET_TOKEN_42",
                  ),
                  `Expected prep-context.txt output, got: ${String(ctx.latestFunctionCallOutput)}`,
                );
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_wt_t1_final",
                      phase: "final_answer",
                      text: "Turn1 saw prep-context: CODEX_SECRET_TOKEN_42",
                    },
                  ],
                };
              }

              if (ctx.latestUserText === "turn2-interrupt-me") {
                return {
                  items: [
                    {
                      kind: "reasoning",
                      id: "rs_wt_t2",
                      summary: ["Reasoning before worktree interrupt"],
                      content: [],
                    },
                    {
                      kind: "message",
                      id: "msg_wt_t2_comm",
                      phase: "commentary",
                      text: "Running long command before interrupt...",
                    },
                    {
                      kind: "function_call",
                      id: "fc_wt_t2_hang",
                      callId: "call_wt_t2_hang",
                      name: "exec_command",
                      arguments: { cmd: "sleep 30" },
                    },
                  ],
                };
              }

              if (ctx.latestUserText === "turn3-recall-context") {
                const inputJson = JSON.stringify(ctx.request.input);
                if (
                  inputJson.includes(
                    "Turn1 saw prep-context: CODEX_SECRET_TOKEN_42",
                  ) ||
                  inputJson.includes("CODEX_SECRET_TOKEN_42")
                ) {
                  observedResumeSawPriorContext = true;
                }
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_wt_t3_final",
                      phase: "final_answer",
                      text: "Turn3 recalled prior worktree context cleanly.",
                    },
                  ],
                };
              }

              return {
                items: [
                  {
                    kind: "message",
                    id: "msg_wt_fallback",
                    phase: "final_answer",
                    text: "Unexpected prompt",
                  },
                ],
              };
            });

            // 1. `star create --workspace worktree`
            const createRes = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "codex",
                "--model",
                selectedModel.model,
                "--workspace",
                "worktree",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(createRes.exitCode, 0, createRes.stderr);
            const created = parseStructuredData(
              createRes.stdout,
              z.object({
                sessionId: z.string(),
                summaryStatus: z.string(),
                effortSelection: z.string(),
                workspace: z.object({
                  mode: z.string(),
                  worktreePath: z.string(),
                  baseCommit: z.string(),
                  effectiveCwd: z.string(),
                }),
              }),
            ).data;
            assert.equal(created.summaryStatus, "created");
            assert.equal(created.effortSelection, "harness_default");
            assert.equal(created.workspace.mode, "worktree");
            assert.equal(
              created.workspace.worktreePath.startsWith(envCtx.repoDir),
              false,
            );

            // 2. Caller prepares a file in isolated worktree before first `send`
            writeFileSync(
              path.join(created.workspace.effectiveCwd, "prep-context.txt"),
              "CODEX_SECRET_TOKEN_42\n",
              "utf8",
            );

            // 3. Turn 1 `star send` runs tool call inside worktree
            const t1Res = await runSourceCliCommand({
              args: ["send", created.sessionId, "-p", "turn1-read-prep"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(t1Res.exitCode, 0, t1Res.stderr);
            const t1Data = parseStructuredData(
              t1Res.stdout,
              z.object({
                turnId: z.string(),
                status: z.string(),
                resultText: z.string().optional(),
              }),
            ).data;
            assert.equal(t1Data.status, "completed");
            assert.ok(t1Data.resultText?.includes("CODEX_SECRET_TOKEN_42"));

            // 4. Turn 2 detached `send` -> wait for partial stream -> `star interrupt <sid>` -> `star wait <sid>`
            const t2Det = await runSourceCliCommand({
              args: [
                "send",
                created.sessionId,
                "-p",
                "turn2-interrupt-me",
                "--detach",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(t2Det.exitCode, 0, t2Det.stderr);
            const t2Id = parseStructuredData(
              t2Det.stdout,
              z.object({ turnId: z.string() }),
            ).data.turnId;

            const clientBeforeRestart = await envCtx.getDaemonClient();
            const streamDeadline = Date.now() + 10_000;
            let sawStartedTool = false;
            while (Date.now() < streamDeadline) {
              const txRes = await clientBeforeRestart.v1.sessions[
                ":sessionId"
              ].transcript.$get({
                param: { sessionId: created.sessionId },
                query: { turnId: t2Id },
              });
              const toolsRes = await clientBeforeRestart.v1.turns[
                ":turnId"
              ].tools.$get({
                param: { turnId: t2Id },
                query: {},
              });
              if (txRes.status === 200 && toolsRes.status === 200) {
                const tx = await txRes.json();
                const toolsPage = await toolsRes.json();
                const hasComment = tx.items.some(
                  (i) => i.nativeItemId === "msg_wt_t2_comm",
                );
                const hasTool = toolsPage.items.some(
                  (tc) =>
                    tc.toolCallId === "call_wt_t2_hang" &&
                    tc.status === "started",
                );
                if (hasComment && hasTool) {
                  sawStartedTool = true;
                  break;
                }
              }
              await new Promise((r) => setTimeout(r, 40));
            }
            assert.ok(
              sawStartedTool,
              "Timed out waiting for Turn 2 pre-interrupt commentary & tool start",
            );

            const intRes = await runSourceCliCommand({
              args: ["interrupt", created.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(intRes.exitCode, 0, intRes.stderr);

            const waitT2 = await runSourceCliCommand({
              args: ["wait", created.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(waitT2.exitCode, 0, waitT2.stderr);
            const waitT2Data = parseStructuredData(
              waitT2.stdout,
              z.object({
                turns: z.array(z.object({ status: z.string() })),
              }),
            ).data;
            assert.equal(waitT2Data.turns[0]?.status, "interrupted");

            const t2TxRes = await clientBeforeRestart.v1.sessions[
              ":sessionId"
            ].transcript.$get({
              param: { sessionId: created.sessionId },
              query: { turnId: t2Id },
            });
            assert.equal(t2TxRes.status, 200);
            if (t2TxRes.status !== 200) return;
            const t2Tx = await t2TxRes.json();
            assert.ok(
              t2Tx.items.some((i) => i.nativeItemId === "msg_wt_t2_comm"),
              "Interrupted turn partial commentary must remain inspectable",
            );

            // 5. Stop daemon cleanly to force cold Codex `thread/resume` on next `send`
            await envCtx.stopDaemonGracefully();

            const t3Res = await runSourceCliCommand({
              args: ["send", created.sessionId, "-p", "turn3-recall-context"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(t3Res.exitCode, 0, t3Res.stderr);
            const t3Data = parseStructuredData(
              t3Res.stdout,
              z.object({
                turnId: z.string(),
                status: z.string(),
                resultText: z.string().optional(),
              }),
            ).data;
            assert.equal(t3Data.status, "completed");
            assert.ok(
              observedResumeSawPriorContext,
              "Expected Codex cold thread/resume to preserve Turn 1 context in request input",
            );

            // Cold resume must NOT duplicate Turn 1 / Turn 2 items inside Turn 3 transcript!
            const clientAfterRestart = await envCtx.getDaemonClient();
            const t3TxRes = await clientAfterRestart.v1.sessions[
              ":sessionId"
            ].transcript.$get({
              param: { sessionId: created.sessionId },
              query: { turnId: t3Data.turnId },
            });
            assert.equal(t3TxRes.status, 200);
            if (t3TxRes.status !== 200) return;
            const t3Tx = await t3TxRes.json();
            assert.equal(
              t3Tx.items.some((i) => i.nativeItemId === "msg_wt_t1_final"),
              false,
              "Turn 1 history replay must not be duplicated into Turn 3 transcript",
            );
            assert.equal(
              t3Tx.items.some((i) => i.nativeItemId === "msg_wt_t2_comm"),
              false,
              "Turn 2 history replay must not be duplicated into Turn 3 transcript",
            );

            // 6. Commit worktree changes -> `star status` -> `star close` -> extract via `preservedGitRef`
            execFileSync("git", ["add", "prep-context.txt"], {
              cwd: created.workspace.worktreePath,
            });
            execFileSync(
              "git",
              ["commit", "-q", "-m", "codex worktree result"],
              {
                cwd: created.workspace.worktreePath,
              },
            );

            const statusText = await runSourceCliCommand({
              args: ["status", created.sessionId, "--output", "text"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(statusText.exitCode, 0, statusText.stderr);
            assert.ok(statusText.stdout.includes("WorktreePath:"));

            const closeRes = await runSourceCliCommand({
              args: ["close", created.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closeRes.exitCode, 0, closeRes.stderr);
            const closeData = parseStructuredData(
              closeRes.stdout,
              z.object({
                worktreeRetained: z.boolean(),
                preservedGitRef: z.string().optional(),
                reclamation: z
                  .object({
                    reclaimedAt: z.string(),
                    commitHash: z.string(),
                    preservedGitRef: z.string(),
                  })
                  .optional(),
              }),
            ).data;
            assert.equal(closeData.worktreeRetained, false);
            assert.equal(existsSync(created.workspace.worktreePath), false);
            assert.equal(
              closeData.preservedGitRef,
              `refs/star/sessions/${created.sessionId}`,
            );
            assert.equal(
              closeData.reclamation?.preservedGitRef,
              `refs/star/sessions/${created.sessionId}`,
            );

            const extracted = execFileSync(
              "git",
              ["show", `${closeData.preservedGitRef}:prep-context.txt`],
              { cwd: envCtx.repoDir, encoding: "utf8" },
            ).trim();
            assert.equal(extracted, "CODEX_SECRET_TOKEN_42");

            const docAfter = await runSourceCliCommand({
              args: ["doctor"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(docAfter.exitCode, 0);
            const docData = parseStructuredData(
              docAfter.stdout,
              z.object({
                diagnostics: z.object({
                  workerPool: z.object({
                    managedProcesses: z.array(z.unknown()),
                  }),
                }),
              }),
            ).data;
            assert.deepStrictEqual(
              docData.diagnostics.workerPool.managedProcesses,
              [],
            );
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );

  void it(
    `keeps live background codex ${pinnedHarnessVersions.codex.version} turns unknown, recovers completed turns once settled on disk, and converges SIGKILLed unclosed rollouts to lost`,
    { timeout: 60_000 },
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
            const client0 = await envCtx.getDaemonClient();
            const modelsRes = await client0.v1.models.$get({
              query: { cwd: envCtx.repoDir, refresh: "true" },
            });
            assert.equal(modelsRes.status, 200);
            const catalog = await modelsRes.json();
            const codexModel = catalog.models.find(
              (m) => m.harness === "codex",
            );
            assert.ok(codexModel !== undefined);
            await envCtx.stopDaemonGracefully();

            // Case 1 & 2: Real codex app-server (0.177.0) stays alive in the background across daemon restart,
            // then completes normally with non-null completedAt and exits -> runtime re-verification settles `completed`.
            let releaseBgLlm: (() => void) | undefined;
            const bgLlmGate = new Promise<void>((resolve) => {
              releaseBgLlm = resolve;
            });
            let bgRequestReceived: (() => void) | undefined;
            const bgRequestArrived = new Promise<void>((resolve) => {
              bgRequestReceived = resolve;
            });

            fakeServer.setHandler(async (ctx) => {
              if (ctx.latestUserText === "real-codex-bg-survive") {
                bgRequestReceived?.();
                await bgLlmGate;
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_bg_done",
                      phase: "final_answer",
                      text: "REAL_CODEX_BG_COMPLETED",
                    },
                  ],
                };
              }
              if (ctx.latestUserText === "real-codex-followup") {
                const sawPrior = JSON.stringify(ctx.request.input).includes(
                  "REAL_CODEX_BG_COMPLETED",
                );
                return {
                  items: [
                    {
                      kind: "message",
                      id: "msg_bg_followup",
                      phase: "final_answer",
                      text: `followup_saw_prior=${String(sawPrior)}`,
                    },
                  ],
                };
              }
              return { hangUntilAborted: true };
            });

            const codexArgs = [
              "app-server",
              "--listen",
              "stdio://",
              ...codexIsolationDisableFlags.flatMap((flag) => [
                "--disable",
                flag,
              ]),
              ...buildFakeCodexConfigOverrides({
                responsesBaseUrl: fakeServer.responsesBaseUrl,
              }).flatMap((override) => ["-c", override]),
            ];
            const bgClient = new JsonRpcStdioClient({
              command: envCtx.codexExecutable,
              args: codexArgs,
              cwd: envCtx.repoDir,
              env: buildManagedHarnessEnv(envCtx.env),
            });

            let bgTurnCompletedPromise: Promise<void> | undefined;
            let bgNativeThreadId = "";
            let bgNativeTurnId = "";
            let bgStarSessionId = "";
            let bgStarTurnId = "";

            try {
              await bgClient.request("initialize", {
                clientInfo: {
                  name: "star",
                  title: "Star Recovery Test",
                  version: "0.1.0",
                },
                capabilities: { experimentalApi: true },
              });
              bgClient.notify("initialized");

              const threadStartRaw = z
                .object({ thread: z.object({ id: z.string().min(1) }) })
                .parse(
                  await bgClient.request("thread/start", {
                    cwd: envCtx.repoDir,
                    model: codexModel.model,
                    approvalPolicy: "never",
                    sandbox: "danger-full-access",
                  }),
                );
              bgNativeThreadId = threadStartRaw.thread.id;

              let bgTurnStartedResolve: (() => void) | undefined;
              const bgTurnStarted = new Promise<void>((resolve) => {
                bgTurnStartedResolve = resolve;
              });
              let bgTurnCompletedResolve: (() => void) | undefined;
              bgTurnCompletedPromise = new Promise<void>((resolve) => {
                bgTurnCompletedResolve = resolve;
              });
              const offBg = bgClient.onNotification((notif) => {
                if (notif.method === "turn/started") {
                  bgTurnStartedResolve?.();
                } else if (notif.method === "turn/completed") {
                  bgTurnCompletedResolve?.();
                }
              });

              const turnStartRaw = z
                .object({ turn: z.object({ id: z.string().min(1) }) })
                .parse(
                  await bgClient.request("turn/start", {
                    threadId: bgNativeThreadId,
                    input: [{ type: "text", text: "real-codex-bg-survive" }],
                    cwd: envCtx.repoDir,
                    model: codexModel.model,
                    approvalPolicy: "never",
                    sandboxPolicy: { type: "dangerFullAccess" },
                  }),
                );
              bgNativeTurnId = turnStartRaw.turn.id;

              await bgTurnStarted;
              await bgRequestArrived;

              // Even though real codex 0.177.0 reconstructs an unclosed rollout as status="interrupted", completedAt=null,
              // both extractCodexTurnRecoveryOutcome and daemon startup recovery MUST keep the live worker turn `unknown`.
              const probeAdapter = new CodexAdapter({
                daemonEnv: envCtx.env,
                pool: new StdioWorkerPool(),
              });
              try {
                const prematureRead = await probeAdapter.recoverTurnOutcome({
                  sessionId: "ses_probe",
                  turnId: "trn_probe",
                  turnSeq: 1,
                  nativeSessionId: bgNativeThreadId,
                  nativeTurnId: bgNativeTurnId,
                  promptText: "real-codex-bg-survive",
                  cwd: envCtx.repoDir,
                });
                assert.equal(prematureRead, undefined);
              } finally {
                await probeAdapter.shutdown?.();
              }

              const paths = resolveStarPaths(
                envCtx.env,
                envCtx.env.HOME ?? os.homedir(),
              );
              const storage = new StarStorage({
                dbPath: paths.dbPath,
                stateDir: paths.stateDir,
                nodeId: "codex-harness-node",
              });
              try {
                const accepted = storage.acceptInvoke({
                  requestHash: "real-codex-bg-survive",
                  requestedTarget: {
                    harness: "codex",
                    model: codexModel.model,
                  },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: envCtx.repoDir,
                    effectiveCwd: envCtx.repoDir,
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  prompt: "real-codex-bg-survive",
                  archiveMode: "local_only",
                });
                assert.equal(accepted.kind, "accepted");
                if (accepted.kind !== "accepted") {
                  return;
                }
                bgStarSessionId = accepted.session.sessionId;
                bgStarTurnId = accepted.turn.turnId;

                assert.ok(bgClient.pid !== undefined);
                storage.attachTurnWorkerProcess(
                  bgStarTurnId,
                  bgClient.pid,
                  bgClient.pgid,
                );
                storage.markTurnDispatchConfirmed(bgStarTurnId, bgNativeTurnId);
                storage.updateObservedTarget(bgStarSessionId, bgStarTurnId, {
                  harnessVersion: envCtx.codexVersion,
                  nativeSessionId: bgNativeThreadId,
                });
              } finally {
                storage.close();
              }

              // ① While real codex 0.177.0 is still running in background, daemon startup & queries keep `unknown`.
              const daemon1 = await envCtx.getDaemonClient();
              const statusUnknown = await daemon1.v1.turns[
                ":turnId"
              ].status.$get({
                param: { turnId: bgStarTurnId },
              });
              assert.equal(statusUnknown.status, 200);
              if (statusUnknown.status !== 200) {
                throw new Error("Expected 200 from statusUnknown");
              }
              const unknownBody = await statusUnknown.json();
              assert.equal(unknownBody.turn.status, "unknown");
              assert.equal(unknownBody.unknownReason, "daemon_restarted");

              const blockedSend = await daemon1.v1.sessions[
                ":sessionId"
              ].turns.$post({
                param: { sessionId: bgStarSessionId },
                json: { prompt: "real-codex-followup" },
              });
              assert.equal(blockedSend.status, 409);

              // ② Release Fake LLM response -> real codex writes completed + integer completedAt and exits cleanly.
              releaseBgLlm?.();
              await bgTurnCompletedPromise;
              offBg();
              await bgClient.terminate();

              const statusRecovered = await daemon1.v1.sessions[
                ":sessionId"
              ].status.$get({
                param: { sessionId: bgStarSessionId },
              });
              assert.equal(statusRecovered.status, 200);
              if (statusRecovered.status !== 200) {
                throw new Error("Expected 200 from statusRecovered");
              }
              const recoveredDetail = await statusRecovered.json();
              assert.equal(recoveredDetail.latestTurn?.status, "completed");
              assert.equal(
                recoveredDetail.latestTurn?.resultText,
                "REAL_CODEX_BG_COMPLETED",
              );
              assert.equal(recoveredDetail.latestTurn?.hasTranscriptGap, true);
              assert.equal(recoveredDetail.transcriptGapsCount, 1);
              assert.equal(recoveredDetail.session.summaryStatus, "idle");
              assert.equal(
                recoveredDetail.session.nativeContextRecoverable,
                true,
              );

              const txRes = await daemon1.v1.sessions[
                ":sessionId"
              ].transcript.$get({
                param: { sessionId: bgStarSessionId },
                query: { turnId: bgStarTurnId },
              });
              assert.equal(txRes.status, 200);
              if (txRes.status !== 200) {
                throw new Error("Expected 200 from txRes");
              }
              const tx = await txRes.json();
              assert.equal(tx.items.filter((i) => i.kind === "gap").length, 1);
              assert.ok(tx.items.some((i) => i.kind === "assistant_message"));

              // Follow-up turn via cold thread/resume succeeds cleanly.
              const followupCli = await runSourceCliCommand({
                args: ["send", bgStarSessionId, "-p", "real-codex-followup"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(followupCli.exitCode, 0, followupCli.stderr);
              const followupData = parseStructuredData(
                followupCli.stdout,
                z.object({
                  status: z.string(),
                  resultText: z.string().optional(),
                }),
              ).data;
              assert.equal(followupData.status, "completed");
              assert.equal(followupData.resultText, "followup_saw_prior=true");

              const closeBgCli = await runSourceCliCommand({
                args: ["close", bgStarSessionId],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(closeBgCli.exitCode, 0, closeBgCli.stderr);
            } finally {
              releaseBgLlm?.();
              await bgClient.terminate();
            }

            // ③ Real codex 0.177.0 killed with SIGKILL mid-flight (completedAt: null on disk, worker dead)
            // MUST converge to `lost`, never `interrupted`.
            let crashRequestArrived: (() => void) | undefined;
            const crashArrivedPromise = new Promise<void>((resolve) => {
              crashRequestArrived = resolve;
            });
            fakeServer.setHandler((ctx) => {
              if (ctx.latestUserText === "real-codex-sigkill-midflight") {
                crashRequestArrived?.();
              }
              return { hangUntilAborted: true };
            });

            const daemonBeforeKill = await envCtx.getDaemonClient();
            const invCrashRes = await daemonBeforeKill.v1.sessions.invoke.$post(
              {
                json: {
                  harness: "codex",
                  model: codexModel.model,
                  workspace: "inherit",
                  cwd: envCtx.repoDir,
                  prompt: "real-codex-sigkill-midflight",
                },
              },
            );
            assert.equal(invCrashRes.status, 201);
            const crashAccepted = await invCrashRes.json();

            await crashArrivedPromise;
            const diagMidflight = await envCtx.readDiagnostics();
            assert.ok(diagMidflight !== undefined);
            const codexWorkerPid =
              diagMidflight.workerPool.managedProcesses.find(
                (p) => p.harness === "codex" && p.activeSessions > 0,
              )?.pid;
            assert.equal(typeof codexWorkerPid, "number");

            // SIGKILL daemon first, then SIGKILL codex worker so rollout remains unclosed (`completedAt: null`).
            process.kill(diagMidflight.pid, "SIGKILL");
            try {
              process.kill(codexWorkerPid!, "SIGKILL");
            } catch {
              // May already be exiting on stdin EOF.
            }
            await waitForPidExit(diagMidflight.pid);
            await waitForPidExit(codexWorkerPid!);

            // Confirm directly against real codex 0.177.0 that raw thread/read returns status="interrupted", completedAt=null.
            const crashPaths = resolveStarPaths(
              envCtx.env,
              envCtx.env.HOME ?? os.homedir(),
            );
            const crashInspectStorage = new StarStorage({
              dbPath: crashPaths.dbPath,
              stateDir: crashPaths.stateDir,
              nodeId: "codex-harness-node",
            });
            let crashNativeThreadId: string | undefined;
            try {
              crashNativeThreadId = crashInspectStorage.getTurnOwnership(
                crashAccepted.turn.turnId,
              )?.nativeSessionId;
            } finally {
              crashInspectStorage.close();
            }
            assert.ok(crashNativeThreadId !== undefined);

            const rawCheckClient = new JsonRpcStdioClient({
              command: envCtx.codexExecutable,
              args: codexArgs,
              cwd: envCtx.repoDir,
              env: buildManagedHarnessEnv(envCtx.env),
            });
            try {
              await rawCheckClient.request("initialize", {
                clientInfo: {
                  name: "star",
                  title: "Star Raw Check",
                  version: "0.1.0",
                },
                capabilities: { experimentalApi: true },
              });
              rawCheckClient.notify("initialized");
              const rawRead = z
                .object({
                  thread: z.object({
                    turns: z.array(
                      z.object({
                        status: z.string(),
                        completedAt: z.number().nullable(),
                      }),
                    ),
                  }),
                })
                .parse(
                  await rawCheckClient.request("thread/read", {
                    threadId: crashNativeThreadId,
                    includeTurns: true,
                  }),
                );
              assert.equal(rawRead.thread.turns[0]?.status, "interrupted");
              assert.equal(rawRead.thread.turns[0]?.completedAt, null);
            } finally {
              await rawCheckClient.terminate();
            }

            // Now start new daemon -> startup/status reconciliation converges the SIGKILLed turn to `lost`!
            const daemonAfterKill = await envCtx.getDaemonClient();
            const lostStatusRes = await daemonAfterKill.v1.sessions[
              ":sessionId"
            ].status.$get({
              param: { sessionId: crashAccepted.session.sessionId },
            });
            assert.equal(lostStatusRes.status, 200);
            if (lostStatusRes.status !== 200) {
              throw new Error("Expected 200 from lostStatusRes");
            }
            const lostDetail = await lostStatusRes.json();
            assert.equal(lostDetail.latestTurn?.status, "lost");
            assert.equal(lostDetail.latestTurn?.error?.code, "process_crashed");
            assert.equal(lostDetail.session.summaryStatus, "lost");
            assert.equal(lostDetail.transcriptGapsCount, 1);

            const closeLostCli = await runSourceCliCommand({
              args: ["close", crashAccepted.session.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closeLostCli.exitCode, 0, closeLostCli.stderr);
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );
});
