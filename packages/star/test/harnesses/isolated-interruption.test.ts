import assert from "node:assert/strict";
import { describe } from "node:test";

import { expectedHarnessVersion } from "@star/tooling-config/verification-env";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { withIsolatedMcodeTestEnv } from "../support/acp-test-env.ts";
import {
  buildFakeCodexConfigOverrides,
  withIsolatedCodexTestEnv,
  writeSyntheticCodexAuthFile,
} from "../support/codex-test-env.ts";
import { startFakeChatCompletionsServer } from "../support/fake-chat-completions-server.ts";
import { startFakeResponsesServer } from "../support/fake-responses-server.ts";
import {
  buildOpenCodeConfigContent,
  withIsolatedOpenCodeTestEnv,
} from "../support/opencode-test-env.ts";
import { testHarness, runSourceCliCommand } from "../support/test-harness.ts";

function parseJsonStdout<T>(stdout: string): {
  readonly data: T;
} {
  return JSON.parse(stdout) as { readonly data: T };
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 15_000,
  stepMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for condition`,
  );
}

void describe("Real harness isolation: opencode, mcode, and codex cancel/recovery", () => {
  testHarness(
    "opencode",
    "isolates interrupt on real opencode serve with concurrent session B and preserves follow-up turn recovery",
    { timeout: 120_000 },
    async (t) => {
      const fakeServer = await startFakeChatCompletionsServer();
      let releaseBGate!: () => void;
      const bGatePromise = new Promise<void>((resolve) => {
        releaseBGate = resolve;
      });
      fakeServer.setHandler(async (ctx) => {
        if (ctx.latestUserText.includes("oc-hang-a")) {
          return { hangUntilAborted: true };
        }
        if (ctx.latestUserText.includes("oc-gated-b")) {
          await bGatePromise;
          return { text: "OpenCode-B-Completed" };
        }
        if (ctx.latestUserText.includes("oc-recover-a2")) {
          return { text: "OpenCode-A2-Recovered" };
        }
        return { text: "OK" };
      });

      try {
        await withIsolatedOpenCodeTestEnv(
          t,
          {
            configContent: buildOpenCodeConfigContent({
              providers: [
                {
                  id: "star-local",
                  baseUrl: `${fakeServer.urlForPrefix("/local")}/v1`,
                  models: [
                    {
                      id: "fast-local",
                      name: "Fast Local",
                      reasoning: false,
                      toolCall: true,
                    },
                  ],
                },
              ],
            }),
          },
          async (envCtx) => {
            const client = createStarClient({
              env: envCtx.env,
              cwd: envCtx.repoDir,
            });
            const daemon = await envCtx.getDaemonClient();

            const invA = await runSourceCliCommand({
              args: [
                "invoke",
                "--detach",
                "--harness",
                "opencode",
                "--model",
                "star-local/fast-local",
                "--workspace",
                "worktree",
                "-p",
                "oc-hang-a",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(invA.exitCode, 0, invA.stderr);
            const dataA = parseJsonStdout<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(invA.stdout).data;

            const invB = await runSourceCliCommand({
              args: [
                "invoke",
                "--detach",
                "--harness",
                "opencode",
                "--model",
                "star-local/fast-local",
                "--workspace",
                "worktree",
                "-p",
                "oc-gated-b",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(invB.exitCode, 0, invB.stderr);
            const dataB = parseJsonStdout<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(invB.stdout).data;

            // Confirm each concurrent session runs on its own exclusive opencode serve worker and hits the fake LLM.
            await waitFor(async () => {
              const res = await daemon.diagnostics.$get();
              if (res.status !== 200) return undefined;
              const diag = await res.json();
              const ocProcs = diag.workerPool.managedProcesses.filter(
                (p) => p.harness === "opencode" && p.activeSessions === 1,
              );
              const distinctPids = new Set(ocProcs.map((p) => p.pid));
              const sawA = fakeServer.recordedRequests.some((r) =>
                r.latestUserText.includes("oc-hang-a"),
              );
              const sawB = fakeServer.recordedRequests.some((r) =>
                r.latestUserText.includes("oc-gated-b"),
              );
              return ocProcs.length === 2 &&
                distinctPids.size === 2 &&
                sawA &&
                sawB
                ? true
                : undefined;
            }, 30_000);

            // Dual-ID guard on live B must reject without touching B.
            await assert.rejects(
              () =>
                client.interrupt({
                  id: "nosuchsession",
                  turnId: dataB.turnId,
                }),
              (error: unknown) =>
                isStarClientError(error) && error.category === "not_found",
            );
            await assert.rejects(
              () =>
                client.interrupt({
                  sessionId: dataA.sessionId,
                  turnId: dataB.turnId,
                }),
              (error: unknown) =>
                isStarClientError(error) &&
                error.category === "state_conflict" &&
                error.code === "TURN_SESSION_MISMATCH",
            );

            // Interrupt A gently -> real opencode settles A as interrupted while B remains running on its own worker.
            const intA = await client.interrupt({
              sessionId: dataA.sessionId,
            });
            assert.equal(intA.turnId, dataA.turnId);

            const waitA = await runSourceCliCommand({
              args: ["wait", dataA.turnId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(waitA.exitCode, 0, waitA.stderr);
            assert.equal(
              parseJsonStdout<{
                readonly turns: readonly { readonly status: string }[];
              }>(waitA.stdout).data.turns[0]?.status,
              "interrupted",
            );

            // Follow-up recovery turn on session A succeeds cleanly with zero late-interrupt collateral.
            const recoverA = await runSourceCliCommand({
              args: ["send", dataA.sessionId, "-p", "oc-recover-a2"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(recoverA.exitCode, 0, recoverA.stderr);
            assert.equal(
              parseJsonStdout<{ readonly resultText?: string }>(recoverA.stdout)
                .data.resultText,
              "OpenCode-A2-Recovered",
            );

            // Session B must still be running until its gate releases.
            assert.equal(
              (await client.getTurnStatus({ turnId: dataB.turnId })).turn
                .status,
              "running",
            );
            releaseBGate();

            const waitB = await runSourceCliCommand({
              args: ["wait", dataB.turnId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(waitB.exitCode, 0, waitB.stderr);
            const waitBData = parseJsonStdout<{
              readonly turns: readonly {
                readonly status: string;
                readonly resultText?: string;
              }[];
            }>(waitB.stdout).data;
            assert.equal(waitBData.turns[0]?.status, "completed");
            assert.equal(
              waitBData.turns[0]?.resultText,
              "OpenCode-B-Completed",
            );

            await client.closeSession({ sessionId: dataA.sessionId });
            await client.closeSession({ sessionId: dataB.sessionId });
            await client.gc({ idleMs: 0 });
          },
        );
      } finally {
        releaseBGate();
        await fakeServer.close();
      }
    },
  );

  testHarness(
    "mcode",
    `isolates interrupt and recovery on real mcode ${expectedHarnessVersion("mcode")} without affecting concurrent sessions`,
    { timeout: 120_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (envCtx) => {
        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // Start session A hanging on tool call stream until interrupted, plus concurrent session B.
        const invA = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "custom_provider:star-local/star-local",
            "--workspace",
            "worktree",
            "-p",
            "contract-hang-interrupt",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invA.exitCode, 0, invA.stderr);
        const dataA = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invA.stdout).data;

        await waitFor(
          () =>
            envCtx.server.recordedRequests.some(
              (r) =>
                r.isTask &&
                r.latestUserText.includes("contract-hang-interrupt"),
            )
              ? true
              : undefined,
          30_000,
        );

        // Concurrent session B hangs independently on its own exclusive mcode worker;
        // interrupting A must reject wrong-session targets and leave B running.
        const invB = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "custom_provider:star-local/star-local",
            "--workspace",
            "worktree",
            "-p",
            "contract-hang-interrupt",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invB.exitCode, 0, invB.stderr);
        const dataB = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invB.stdout).data;

        await assert.rejects(
          () =>
            client.interrupt({
              id: "nosuchsession",
              turnId: dataB.turnId,
            }),
          (error: unknown) =>
            isStarClientError(error) && error.category === "not_found",
        );

        // Gentle interrupt of A cancels A cleanly without interrupting B.
        await client.interrupt({ sessionId: dataA.sessionId });
        const waitA = await runSourceCliCommand({
          args: ["wait", dataA.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitA.exitCode, 0, waitA.stderr);
        assert.equal(
          parseJsonStdout<{
            readonly turns: readonly { readonly status: string }[];
          }>(waitA.stdout).data.turns[0]?.status,
          "interrupted",
        );
        assert.equal(
          (await client.getTurnStatus({ turnId: dataB.turnId })).turn.status,
          "running",
        );

        // Recover A with a follow-up send while B is still hanging.
        const recoverA = await runSourceCliCommand({
          args: ["send", dataA.sessionId, "-p", "normal-followup-a"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(recoverA.exitCode, 0, recoverA.stderr);
        assert.equal(
          parseJsonStdout<{ readonly status: string }>(recoverA.stdout).data
            .status,
          "completed",
        );

        // Clean up A (keeping worktree to inspect worktreeRetainedReason) and interrupt + close B.
        const closeA = await client.closeSession({
          sessionId: dataA.sessionId,
          keepWorktree: true,
        });
        assert.equal(closeA.worktreeRetained, true);
        assert.equal(closeA.worktreeRetainedReason, "explicit_keep");

        await client.interrupt({ sessionId: dataB.sessionId });
        const waitB = await runSourceCliCommand({
          args: ["wait", dataB.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitB.exitCode, 0, waitB.stderr);

        await client.closeSession({ sessionId: dataB.sessionId });
        const gcRes = await client.gc({ idleMs: 0 });
        assert.equal(gcRes.evictedWorkerCount >= 0, true);
      });
    },
  );

  testHarness(
    "codex",
    `supports SDK interrupt, dual-ID guard, recovery send, closeSession, and gc on real codex ${expectedHarnessVersion("codex")}`,
    { timeout: 120_000 },
    async (t) => {
      const fakeServer = await startFakeResponsesServer();
      fakeServer.setHandler((ctx) => {
        if (ctx.latestUserText.includes("codex-hang")) {
          return { hangUntilAborted: true };
        }
        return {
          items: [
            {
              kind: "message",
              id: `msg_${String(ctx.seq)}`,
              phase: "final_answer",
              text: "Codex-Recovered",
            },
          ],
        };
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
            const client = createStarClient({
              env: envCtx.env,
              cwd: envCtx.repoDir,
            });

            const modelsRes = await runSourceCliCommand({
              args: ["models", "--refresh"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(modelsRes.exitCode, 0, modelsRes.stderr);
            const models = parseJsonStdout<{
              readonly models: readonly {
                readonly harness: string;
                readonly model: string;
              }[];
            }>(modelsRes.stdout).data.models;
            const codexModel = models.find((m) => m.harness === "codex")?.model;
            assert.ok(
              codexModel !== undefined,
              "Expected discovered codex model",
            );

            const inv1 = await runSourceCliCommand({
              args: [
                "invoke",
                "--detach",
                "--harness",
                "codex",
                "--model",
                codexModel,
                "--workspace",
                "worktree",
                "-p",
                "codex-hang",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(inv1.exitCode, 0, inv1.stderr);
            const data1 = parseJsonStdout<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(inv1.stdout).data;

            await waitFor(
              () =>
                fakeServer.recordedRequests.some((r) =>
                  JSON.stringify(r.input).includes("codex-hang"),
                )
                  ? true
                  : undefined,
              30_000,
            );

            // Dual-ID non-existent session guard leaves real codex turn untouched.
            await assert.rejects(
              () =>
                client.interrupt({
                  id: "nosuchsession",
                  turnId: data1.turnId,
                }),
              (error: unknown) =>
                isStarClientError(error) && error.category === "not_found",
            );
            assert.equal(
              (await client.getTurnStatus({ turnId: data1.turnId })).turn
                .status,
              "running",
            );

            // Real codex turn/interrupt cancels cleanly and settles `interrupted`.
            await client.interrupt({ sessionId: data1.sessionId });
            const wait1 = await runSourceCliCommand({
              args: ["wait", data1.turnId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(wait1.exitCode, 0, wait1.stderr);
            assert.equal(
              parseJsonStdout<{
                readonly turns: readonly { readonly status: string }[];
              }>(wait1.stdout).data.turns[0]?.status,
              "interrupted",
            );

            // Recovery turn resumes the same codex session cleanly.
            const send2 = await runSourceCliCommand({
              args: ["send", data1.sessionId, "-p", "codex-recover"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(send2.exitCode, 0, send2.stderr);
            const data2 = parseJsonStdout<{
              readonly status: string;
              readonly resultText?: string;
            }>(send2.stdout).data;
            assert.equal(data2.status, "completed");
            assert.equal(data2.resultText, "Codex-Recovered");

            const closed = await client.closeSession({
              sessionId: data1.sessionId,
            });
            assert.equal(closed.session.lifecycle, "closed");
            assert.equal(closed.worktreeRetained, false);
            await client.gc({ idleMs: 0 });
          },
        );
      } finally {
        await fakeServer.close();
      }
    },
  );
});
