import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { expectedHarnessVersion } from "@star/tooling-config/verification-env";
import { z } from "zod";

import { withIsolatedMcodeTestEnv } from "../support/acp-test-env.ts";
import { runMinimalAdapterBehaviorSuite } from "../support/adapter-behavior-suite.ts";
import { runSourceCliCommand } from "../support/test-harness.ts";

function parseStructuredData<S extends z.ZodType>(
  stdout: string,
  schema: S,
): z.output<S> {
  const envelope = z.object({ data: z.unknown() }).parse(JSON.parse(stdout));
  return schema.parse(envelope.data);
}

void describe(`Real star CLI + daemon driving real mcode ${expectedHarnessVersion("mcode")}`, () => {
  void it(
    "passes reusable minimal adapter behavior suite through real daemon RPC on mcode",
    { timeout: 120_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (ctx) => {
        const client = await ctx.getDaemonClient();
        await runMinimalAdapterBehaviorSuite({
          client,
          cwd: ctx.repoDir,
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
            unsupportedEffort: "high",
            workspaceWriteFile: {
              prompt: "contract-shell-write",
              relativePath: "shared-contract/file.txt",
              expectedContent: "shared-contract\n",
            },
            hangPrompt: "contract-hang-interrupt",
            simplePrompt: "marker:MINIMAL_OK",
          },
        });

        const diag = await ctx.readDiagnostics();
        assert.ok(diag !== undefined);
        assert.deepStrictEqual(diag.workerPool.managedProcesses, []);
      });
    },
  );

  void it(
    "drives star CLI models -> invoke (run_code -> tools.read) -> status -> logs -> close -> gc with zero orphan processes",
    { timeout: 90_000 },
    async () => {
      await withIsolatedMcodeTestEnv(async (ctx) => {
        writeFileSync(
          path.join(ctx.repoDir, "sample.txt"),
          "CLI_MCODE_READ_CONTENT\n",
          "utf8",
        );

        const modelsCli = await runSourceCliCommand({
          args: ["models", "--refresh"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(modelsCli.exitCode, 0, modelsCli.stderr);
        const catalog = parseStructuredData(
          modelsCli.stdout,
          z.object({
            harnesses: z.array(
              z.object({
                harness: z.string(),
                status: z.string(),
              }),
            ),
            models: z.array(
              z.object({
                harness: z.string(),
                model: z.string(),
                supportedEfforts: z.array(z.string()),
              }),
            ),
          }),
        );
        const mcodeHealth = catalog.harnesses.find(
          (h) => h.harness === "mcode",
        );
        assert.equal(mcodeHealth?.status, "ready");
        const localModel = catalog.models.find(
          (m) =>
            m.harness === "mcode" &&
            m.model === "custom_provider:star-local/star-local",
        );
        assert.ok(localModel !== undefined);
        assert.deepEqual(localModel.supportedEfforts, []);

        const invokeCli = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "custom_provider:star-local/star-local",
            "--workspace",
            "inherit",
            "--prompt",
            "read-sample",
          ],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(invokeCli.exitCode, 0, invokeCli.stderr);
        const invoked = parseStructuredData(
          invokeCli.stdout,
          z.object({
            sessionId: z.string(),
            status: z.string(),
            resultText: z.string().optional(),
          }),
        );
        assert.equal(invoked.status, "completed");
        assert.ok(invoked.resultText?.includes("CLI_MCODE_READ_CONTENT"));

        const statusCli = await runSourceCliCommand({
          args: ["status", invoked.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(statusCli.exitCode, 0, statusCli.stderr);
        const statusData = parseStructuredData(
          statusCli.stdout,
          z.object({
            session: z.object({
              sessionId: z.string(),
              observedTarget: z
                .object({
                  provider: z.string().optional(),
                  model: z.string().optional(),
                })
                .optional(),
            }),
            toolCallsCount: z.number(),
          }),
        );
        assert.equal(
          statusData.session.observedTarget?.model,
          "custom_provider:star-local/star-local",
        );
        assert.equal(statusData.toolCallsCount >= 2, true);

        const logsCli = await runSourceCliCommand({
          args: ["logs", invoked.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(logsCli.exitCode, 0, logsCli.stderr);
        const milestoneLines = logsCli.stdout
          .trim()
          .split(/\r?\n/u)
          .filter((line) => line.length > 0)
          .map((line) =>
            z.record(z.string(), z.unknown()).parse(JSON.parse(line)),
          );
        assert.equal(milestoneLines.length > 0, true);

        const client = await ctx.getDaemonClient();
        const toolsRes = await client.v1.sessions[":sessionId"].tools.$get({
          param: { sessionId: invoked.sessionId },
          query: {},
        });
        assert.equal(toolsRes.status, 200);
        const toolsData = await toolsRes.json();
        const runCodeTool = toolsData.items.find(
          (t) => t.toolName === "run_code",
        );
        const readTool = toolsData.items.find((t) => t.toolName === "read");
        assert.ok(runCodeTool !== undefined);
        assert.ok(readTool !== undefined);
        assert.equal(readTool.parentToolCallId, runCodeTool.toolCallId);

        const ledgerRes = await client.v1.sessions[":sessionId"].ledger.$get({
          param: { sessionId: invoked.sessionId },
          query: {},
        });
        assert.equal(ledgerRes.status, 200);
        const ledger = await ledgerRes.json();
        assert.equal(ledger.items.length, 1);
        const entry = ledger.items[0]!;
        assert.deepEqual(entry.tokens, {
          inputTokens: 54,
          outputTokens: 23,
          totalTokens: 77,
        });
        const native = z
          .object({ turnMeta: z.object({ usageIncomplete: z.boolean() }) })
          .parse(entry.nativeUsage);
        assert.equal(
          entry.usageIncomplete,
          native.turnMeta.usageIncomplete ? true : undefined,
        );

        const closeCli = await runSourceCliCommand({
          args: ["close", invoked.sessionId],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(closeCli.exitCode, 0, closeCli.stderr);

        const gcCli = await runSourceCliCommand({
          args: ["gc"],
          cwd: ctx.repoDir,
          env: ctx.env,
        });
        assert.equal(gcCli.exitCode, 0, gcCli.stderr);

        const diag = await ctx.readDiagnostics();
        assert.ok(diag !== undefined);
        assert.deepStrictEqual(diag.workerPool.managedProcesses, []);
      });
    },
  );
});
