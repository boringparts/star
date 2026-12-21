import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  sha256Hex,
  startBuiltHubServer,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function testRuntime(options: {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? {},
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

void describe("star-hub CLI --output text behavior and structured parity", () => {
  void it(
    "emits single-source recommendedAction matching Next: for business errors while keeping usage and STAR_MANAGED errors structured",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const assertHubParity = async (
        args: readonly string[],
        env: Readonly<Record<string, string | undefined>>,
        expectedPattern: RegExp,
        label: string,
        forbiddenPattern?: RegExp,
      ) => {
        const structRun = testRuntime({ args: [...args], env });
        const textRun = testRuntime({
          args: [...args, "--output", "text"],
          env,
        });
        assert.equal(await runCli(structRun.runtime), 1, label);
        assert.equal(await runCli(textRun.runtime), 1, label);
        const parsed = JSON.parse(structRun.stderr()) as {
          readonly data: {
            readonly code: string;
            readonly recommendedAction?: string;
          };
        };
        const action = parsed.data.recommendedAction ?? "";
        assert.ok(
          action.length > 0,
          `${label}: expected structured data.recommendedAction in ${structRun.stderr()}`,
        );
        assert.match(action, expectedPattern, `${label}: unexpected action`);
        if (forbiddenPattern !== undefined) {
          assert.doesNotMatch(
            action,
            forbiddenPattern,
            `${label}: action matched forbidden pattern`,
          );
          assert.doesNotMatch(
            textRun.stderr(),
            forbiddenPattern,
            `${label}: text stderr matched forbidden pattern`,
          );
        }
        assert.ok(
          textRun.stderr().includes(`Next: ${action}`),
          `${label}: expected text stderr to include 'Next: ${action}', got:\n${textRun.stderr()}`,
        );
        return {
          structStderr: structRun.stderr(),
          textStderr: textRun.stderr(),
        };
      };

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-16T08:00:00.000Z";
      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-err-text",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_err_text"),
                session: {
                  sessionId: "ses_err_text",
                  nodeId: "node-err-text",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_err_text_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_err_text_1"),
                turn: {
                  turnId: "trn_err_text_1",
                  sessionId: "ses_err_text",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [
              {
                factHash: sha256Hex("tc_err_1"),
                toolCall: {
                  toolCallId: "tc_err_1",
                  sessionId: "ses_err_text",
                  turnId: "trn_err_text_1",
                  toolName: "shell",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t0,
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200);

      const validEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // 1. Missing Hub config (`MISSING_HUB_URL`) -> matching recommendedAction and Next:.
      const missingRes = await assertHubParity(
        ["nodes"],
        {},
        /STAR_HUB_READ_URL/u,
        "MISSING_HUB_URL",
      );
      assert.match(missingRes.textStderr, /MISSING_HUB_URL/u);

      // 2. Auth failure (`FORBIDDEN`) -> matching recommendedAction and Next:.
      const authRes = await assertHubParity(
        ["nodes", "--token", hub.ingestToken],
        validEnv,
        /STAR_HUB_READ_TOKEN/u,
        "FORBIDDEN",
      );
      assert.match(authRes.textStderr, /FORBIDDEN/u);

      // 3. Invalid cursor (`BAD_REQUEST`) -> matching recommendedAction and Next:.
      const cursorRes = await assertHubParity(
        ["turns", "ses_err_text", "--cursor", "bad-cursor"],
        validEnv,
        /--cursor/u,
        "BAD_REQUEST cursor",
      );
      assert.match(cursorRes.textStderr, /BAD_REQUEST/u);

      // 4. Not found (`NOT_FOUND`) on session, logs stream, and ticket observation -> domain-accurate Next:.
      const notFoundRes = await assertHubParity(
        ["session", "ses_missing_hub"],
        validEnv,
        /star-hub sessions/u,
        "session NOT_FOUND",
      );
      assert.match(notFoundRes.textStderr, /NOT_FOUND/u);

      await assertHubParity(
        ["logs", "ses_missing_hub"],
        validEnv,
        /star-hub sessions/u,
        "logs NOT_FOUND",
      );

      await assertHubParity(
        ["tickets", "observation", "obs_missing_01"],
        validEnv,
        /star-hub tickets history/u,
        "tickets observation NOT_FOUND",
        /star-hub sessions/u,
      );

      // 5. Export conflict (`EXPORT_DESTINATION_EXISTS`) -> matching recommendedAction and Next:.
      const exportDir = path.join(path.dirname(hub.dbPath), "existing-export");
      mkdirSync(exportDir, { recursive: true });
      writeFileSync(path.join(exportDir, "archive.jsonl"), "", "utf8");
      const exportConflictRes = await assertHubParity(
        ["export", "--session", "ses_err_text", "--out", exportDir],
        validEnv,
        /--out/u,
        "EXPORT_DESTINATION_EXISTS",
      );
      assert.match(exportConflictRes.textStderr, /EXPORT_DESTINATION_EXISTS/u);

      // 6. Export runtime BAD_REQUEST (from > to) -> export-specific guidance, never `--limit 1..1000`.
      const freshTicketExportOut = path.join(
        path.dirname(hub.dbPath),
        "bad-ticket-export",
      );
      await assertHubParity(
        [
          "tickets",
          "export",
          "--from",
          "2026-12-20T00:00:00Z",
          "--to",
          "2026-12-19T00:00:00Z",
          "--out",
          freshTicketExportOut,
        ],
        validEnv,
        /star-hub tickets export --help.*--include-write-turns/u,
        "tickets export BAD_REQUEST",
        /--limit 1\.\.1000/u,
      );

      const freshExportOut = path.join(path.dirname(hub.dbPath), "bad-export");
      await assertHubParity(
        [
          "export",
          "--from",
          "2026-12-20T00:00:00Z",
          "--to",
          "2026-12-19T00:00:00Z",
          "--out",
          freshExportOut,
        ],
        validEnv,
        /star-hub export --help/u,
        "export BAD_REQUEST",
        /--limit 1\.\.1000/u,
      );

      // 7. Usage failure under `--output text` emits v3 JSON exit 2; `STAR_MANAGED=1` emits structured v3 JSON exit 1 with guidance.
      const usageRun = testRuntime({
        args: ["turns", "ses_err_text", "--limit", "0", "--output", "text"],
        env: validEnv,
      });
      assert.equal(await runCli(usageRun.runtime), 2);
      assert.partialDeepStrictEqual(JSON.parse(usageRun.stderr()), {
        schemaVersion: "3",
        kind: "usageFailure",
      });

      const managedRun = testRuntime({
        args: ["nodes", "--output", "text"],
        env: { ...validEnv, STAR_MANAGED: "1" },
      });
      assert.equal(await runCli(managedRun.runtime), 1);
      const managedParsed = JSON.parse(managedRun.stderr()) as {
        readonly schemaVersion: string;
        readonly outputMode: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly recommendedAction?: string;
        };
      };
      assert.partialDeepStrictEqual(managedParsed, {
        schemaVersion: "3",
        outputMode: "structured",
        kind: "failure",
        variant: "managedForbidden",
      });
      assert.equal(managedParsed.data.code, "MANAGED_RECURSION_FORBIDDEN");
      assert.match(
        managedParsed.data.recommendedAction ?? "",
        /outer unmanaged caller.*star-hub/iu,
      );
    },
  );

  void it(
    "emits copyable NextCursor lines in --output text matching structured nextCursor across all Hub paginated commands",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });
      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-16T08:00:00.000Z";
      const t1 = "2026-12-16T08:01:00.000Z";

      for (const [idx, nodeId] of ["node-pg-a", "node-pg-b"].entries()) {
        const res = await client.api.v2.ingest.batch.$post(
          {
            json: buildTestBatch({
              nodeId,
              sentAt: idx === 0 ? t0 : t1,
              blobs: [],
              attachments: [],
              catalog: {
                nodeId,
                observedAt: idx === 0 ? t0 : t1,
                harnesses: [
                  {
                    harness: "codex",
                    status: "ready",
                    observedAt: idx === 0 ? t0 : t1,
                  },
                ],
                models: [
                  {
                    harness: "codex",
                    model: `gpt-model-${String(idx + 1)}`,
                    supportedEfforts: ["low", "high"],
                    defaultEffort: "low",
                    enabled: true,
                    observedAt: idx === 0 ? t0 : t1,
                  },
                ],
              },
              sessions: [
                {
                  factHash: sha256Hex(`ses_pg_${String(idx + 1)}`),
                  session: {
                    sessionId: `ses_pg_${String(idx + 1)}`,
                    nodeId,
                    lifecycle: "open",
                    summaryStatus: "idle",
                    executionTarget: {
                      harness: "codex",
                      model: `gpt-model-${String(idx + 1)}`,
                    },
                    effortSelection: "harness_default",
                    workspace: {
                      mode: "inherit",
                      requestedCwd: "/repo",
                      effectiveCwd: "/repo",
                      keepWorktree: false,
                      worktreeRetained: false,
                    },
                    archiveMode: "hub",
                    archiveHubUrl: hub.baseUrl,
                    nativeContextRecoverable: true,
                    turnCount: idx === 0 ? 2 : 1,
                    latestTurnId: idx === 0 ? "trn_pg_2" : "trn_pg_b1",
                    latestTurnStatus: "completed",
                    createdAt: t0,
                    updatedAt: idx === 0 ? t1 : t0,
                  },
                },
              ],
              turns:
                idx === 0
                  ? [
                      {
                        factHash: sha256Hex("trn_pg_1"),
                        turn: {
                          turnId: "trn_pg_1",
                          sessionId: "ses_pg_1",
                          turnSeq: 1,
                          status: "completed",
                          requestedTarget: {
                            harness: "codex",
                            model: "gpt-model-1",
                          },
                          effortSelection: "harness_default",
                          replyDeliveryStatus: "no_reply_body",
                          hasTranscriptGap: false,
                          startedAt: t0,
                          endedAt: t0,
                        },
                      },
                      {
                        factHash: sha256Hex("trn_pg_2"),
                        turn: {
                          turnId: "trn_pg_2",
                          sessionId: "ses_pg_1",
                          turnSeq: 2,
                          status: "completed",
                          requestedTarget: {
                            harness: "codex",
                            model: "gpt-model-1",
                          },
                          effortSelection: "harness_default",
                          replyDeliveryStatus: "no_reply_body",
                          hasTranscriptGap: false,
                          startedAt: t1,
                          endedAt: t1,
                        },
                      },
                    ]
                  : [
                      {
                        factHash: sha256Hex("trn_pg_b1"),
                        turn: {
                          turnId: "trn_pg_b1",
                          sessionId: "ses_pg_2",
                          turnSeq: 1,
                          status: "completed",
                          requestedTarget: {
                            harness: "codex",
                            model: "gpt-model-2",
                          },
                          effortSelection: "harness_default",
                          replyDeliveryStatus: "no_reply_body",
                          hasTranscriptGap: false,
                          startedAt: t1,
                          endedAt: t1,
                        },
                      },
                    ],
              transcriptEntries:
                idx === 0
                  ? [1, 2].map((seq) => ({
                      factHash: sha256Hex(`ent_pg_${String(seq)}`),
                      entry: {
                        entryId: `ent_pg_${String(seq)}`,
                        sessionId: "ses_pg_1",
                        turnId: "trn_pg_1",
                        sequence: seq,
                        observedAt: seq === 1 ? t0 : t1,
                        source: "harness" as const,
                        harness: "codex" as const,
                        kind: "assistant_message" as const,
                        role: "standalone" as const,
                        byteLength: 0,
                        completeness: "complete" as const,
                      },
                    }))
                  : [],
              toolCalls:
                idx === 0
                  ? [1, 2].map((n) => ({
                      factHash: sha256Hex(`tc_pg_${String(n)}`),
                      toolCall: {
                        toolCallId: `tc_pg_${String(n)}`,
                        sessionId: "ses_pg_1",
                        turnId: "trn_pg_1",
                        toolName: `tool_${String(n)}`,
                        status: "completed" as const,
                        startedAt: n === 1 ? t0 : t1,
                        endedAt: t1,
                        completeness: "complete" as const,
                      },
                    }))
                  : [],
              milestones: [],
              usageLedger:
                idx === 0
                  ? [1, 2].map((n) => ({
                      factHash: sha256Hex(`ldg_pg_${String(n)}`),
                      entry: {
                        ledgerId: `ldg_pg_${String(n)}`,
                        nodeId: "node-pg-a",
                        sessionId: "ses_pg_1",
                        turnId: "trn_pg_1",
                        harness: "codex" as const,
                        observedAt: n === 1 ? t0 : t1,
                      },
                    }))
                  : [],
              quotaSnapshots: [],
            }),
          },
          { headers: { authorization: `Bearer ${hub.ingestToken}` } },
        );
        assert.equal(res.status, 200, await res.text());
      }

      const validEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      for (const cmdArgs of [
        ["nodes", "--limit", "1"],
        ["models", "--limit", "1"],
        ["sessions", "--limit", "1"],
        ["turns", "ses_pg_1", "--limit", "1"],
        ["tools", "ses_pg_1", "--limit", "1"],
        ["ledger", "ses_pg_1", "--limit", "1"],
        ["transcript", "ses_pg_1", "--limit", "1"],
      ]) {
        const jsonRun = testRuntime({ args: cmdArgs, env: validEnv });
        assert.equal(await runCli(jsonRun.runtime), 0, jsonRun.stderr());
        const expectedCursor = (
          JSON.parse(jsonRun.stdout()) as {
            readonly data: { readonly nextCursor?: string };
          }
        ).data.nextCursor;
        assert.ok(
          expectedCursor,
          `Expected nextCursor for ${cmdArgs.join(" ")}`,
        );

        const textRun = testRuntime({
          args: [...cmdArgs, "--output", "text"],
          env: validEnv,
        });
        assert.equal(await runCli(textRun.runtime), 0, textRun.stderr());
        const match = /^NextCursor: (\S+)$/mu.exec(textRun.stdout());
        assert.ok(
          match,
          `Expected copyable NextCursor line in ${cmdArgs.join(" ")}:\n${textRun.stdout()}`,
        );
        assert.equal(match[1], expectedCursor);
      }
    },
  );

  void it(
    "renders compact nodes and node text distinguishing query observedAt, lastHeartbeatAt, catalogObservedAt, and diagnosticsObservedAt",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });
      const client = hc<HubApi>(hub.baseUrl);
      const tHeartbeat = "2026-12-16T08:10:00.000Z";
      const tCatalog = "2026-12-16T08:05:00.000Z";
      const tDiag = "2026-12-16T08:07:00.000Z";

      const sessions = Array.from({ length: 12 }, (_, idx) => {
        const sid = `ses_cmp_${String(idx + 1).padStart(2, "0")}`;
        return {
          factHash: sha256Hex(sid),
          session: {
            sessionId: sid,
            nodeId: "node-compact-1",
            lifecycle: "open" as const,
            summaryStatus: "idle" as const,
            executionTarget: { harness: "codex" as const, model: "gpt-5.4" },
            effortSelection: "harness_default" as const,
            workspace: {
              mode: "inherit" as const,
              requestedCwd: "/repo",
              effectiveCwd: "/repo",
              keepWorktree: false,
              worktreeRetained: false,
            },
            archiveMode: "hub" as const,
            archiveHubUrl: hub.baseUrl,
            nativeContextRecoverable: true,
            turnCount: 0,
            createdAt: tCatalog,
            updatedAt: tCatalog,
          },
        };
      });

      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-compact-1",
            sentAt: tHeartbeat,
            blobs: [],
            attachments: [],
            catalog: {
              nodeId: "node-compact-1",
              observedAt: tCatalog,
              harnesses: [
                { harness: "codex", status: "ready", observedAt: tCatalog },
              ],
              models: [
                {
                  harness: "codex",
                  model: "gpt-5.4",
                  supportedEfforts: ["low", "high"],
                  defaultEffort: "low",
                  enabled: true,
                  observedAt: tCatalog,
                },
              ],
            },
            diagnostics: {
              nodeId: "node-compact-1",
              pid: 4242,
              startedAt: tCatalog,
              observedAt: tDiag,
              tracingEnabled: false,
              harnesses: [
                { harness: "codex", status: "ready", observedAt: tDiag },
              ],
              workerPool: {
                hits: 1,
                misses: 0,
                evictions: 0,
                managedProcesses: [],
              },
              phaseTimingsMs: { create: 10 },
              storage: {
                dbBytes: 1024,
                blobBytes: 0,
                capacityBlocked: false,
              },
              outbox: {
                pendingCount: 0,
                pendingBytes: 0,
                ackedCount: 0,
              },
              transcriptGapsCount: 0,
            },
            sessions,
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [
              {
                snapshotId: "qta_cmp_codex",
                nodeId: "node-compact-1",
                harness: "codex",
                observedAt: tDiag,
                windows: [
                  {
                    scope: "account",
                    windowKey: "primary_5h",
                    usedPercent: 12,
                  },
                ],
              },
              {
                snapshotId: "qta_cmp_agy",
                nodeId: "node-compact-1",
                harness: "agy",
                observedAt: tDiag,
                windows: [
                  {
                    scope: "pool",
                    pool: "gemini",
                    windowKey: "flash",
                    remainingPercent: 90,
                  },
                ],
              },
            ],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200, await ingestRes.text());

      const validEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      const nodesText = testRuntime({
        args: ["nodes", "--output", "text"],
        env: validEnv,
      });
      assert.equal(await runCli(nodesText.runtime), 0, nodesText.stderr());
      const nodesFirstLine = nodesText.stdout().trim().split("\n")[0] ?? "";
      assert.match(nodesFirstLine, /query observedAt=/u);
      assert.match(
        nodesText.stdout(),
        new RegExp(`lastHeartbeatAt=${tHeartbeat}`, "u"),
      );
      assert.match(
        nodesText.stdout(),
        new RegExp(`catalogObservedAt=${tCatalog}`, "u"),
      );
      assert.match(
        nodesText.stdout(),
        new RegExp(`diagnosticsObservedAt=${tDiag}`, "u"),
      );
      assert.equal(
        nodesText.stdout().split("does not imply dispatch permission").length -
          1,
        1,
        `Quota advisory boilerplate should appear once:\n${nodesText.stdout()}`,
      );

      const nodeJson = testRuntime({
        args: ["node", "node-compact-1"],
        env: validEnv,
      });
      assert.equal(await runCli(nodeJson.runtime), 0, nodeJson.stderr());
      const nodeStruct = JSON.parse(nodeJson.stdout()) as {
        readonly data: {
          readonly sessions: readonly unknown[];
          readonly lastHeartbeatAt: string;
          readonly catalogObservedAt?: string;
          readonly diagnosticsObservedAt?: string;
        };
      };
      assert.equal(nodeStruct.data.sessions.length, 12);
      assert.equal(nodeStruct.data.lastHeartbeatAt, tHeartbeat);
      assert.equal(nodeStruct.data.catalogObservedAt, tCatalog);
      assert.equal(nodeStruct.data.diagnosticsObservedAt, tDiag);

      const nodeText = testRuntime({
        args: ["node", "node-compact-1", "--output", "text"],
        env: validEnv,
      });
      assert.equal(await runCli(nodeText.runtime), 0, nodeText.stderr());
      const nodeFirstLine = nodeText.stdout().trim().split("\n")[0] ?? "";
      assert.match(nodeFirstLine, /query observedAt=/u);
      assert.match(nodeFirstLine, /models=1/u);
      assert.match(
        nodeText.stdout(),
        new RegExp(`lastHeartbeatAt=${tHeartbeat}`, "u"),
      );
      assert.match(
        nodeText.stdout(),
        new RegExp(`catalogObservedAt=${tCatalog}`, "u"),
      );
      assert.match(
        nodeText.stdout(),
        new RegExp(`diagnosticsObservedAt=${tDiag}`, "u"),
      );
      assert.equal(
        nodeText.stdout().split("does not imply dispatch permission").length -
          1,
        1,
      );
      assert.equal(nodeText.stdout().includes("Catalog models="), false);
      assert.match(
        nodeText.stdout(),
        /2 more sessions; run 'star-hub sessions --node node-compact-1'/u,
      );
    },
  );

  void it("documents error layering and --schema discovery in --help and matches real --schema outputs", async () => {
    const rootHelp = testRuntime({ args: ["--help"] });
    assert.equal(await runCli(rootHelp.runtime), 0, rootHelp.stderr());
    assert.match(rootHelp.stdout(), /STAR_MANAGED/u);
    assert.match(rootHelp.stdout(), /usageFailure/u);
    assert.match(rootHelp.stdout(), /--schema=input/u);
    assert.match(rootHelp.stdout(), /--schema=success:structured/u);
    assert.match(rootHelp.stdout(), /--schema=failures:structured/u);
    assert.match(rootHelp.stdout(), /--schema=records:structured/u);
    assert.match(rootHelp.stdout(), /--schema=wire:structured/u);
    assert.match(rootHelp.stdout(), /static archived milestone replay/iu);
    assert.equal(/streaming `logs`/iu.test(rootHelp.stdout()), false);
    assert.equal(rootHelp.stdout().includes("STAR_HUB_URL"), false);
    assert.equal(rootHelp.stdout().includes("--json"), false);

    const logsHelp = testRuntime({ args: ["logs", "--help"] });
    assert.equal(await runCli(logsHelp.runtime), 0, logsHelp.stderr());
    assert.match(logsHelp.stdout(), /--schema=records:structured/u);
    assert.match(logsHelp.stdout(), /--schema=wire:structured/u);

    const dirRun = testRuntime({ args: ["--schema"] });
    assert.equal(await runCli(dirRun.runtime), 0);
    assert.equal(
      (JSON.parse(dirRun.stdout()) as { readonly kind: string }).kind,
      "directory",
    );

    const sessionSummary = testRuntime({ args: ["session", "--schema"] });
    assert.equal(await runCli(sessionSummary.runtime), 0);
    assert.equal(
      (JSON.parse(sessionSummary.stdout()) as { readonly kind: string }).kind,
      "summary",
    );

    for (const sel of ["input", "success:structured", "failures:structured"]) {
      const r = testRuntime({ args: ["session", `--schema=${sel}`] });
      assert.equal(await runCli(r.runtime), 0, r.stderr());
    }

    const logsSuccess = testRuntime({
      args: ["logs", "--schema=success:structured"],
    });
    assert.equal(await runCli(logsSuccess.runtime), 0);
    assert.equal(
      (
        JSON.parse(logsSuccess.stdout()) as {
          readonly success: { readonly kind: string };
        }
      ).success.kind,
      "stream",
    );

    const logsRecords = testRuntime({
      args: ["logs", "--schema=records:structured"],
    });
    assert.equal(await runCli(logsRecords.runtime), 0);
    assert.ok(
      (
        JSON.parse(logsRecords.stdout()) as {
          readonly records: { readonly milestone?: unknown };
        }
      ).records.milestone,
    );

    const logsWire = testRuntime({
      args: ["logs", "--schema=wire:structured"],
    });
    assert.equal(await runCli(logsWire.runtime), 0);
    assert.equal(
      (JSON.parse(logsWire.stdout()) as { readonly kind: string }).kind,
      "wire",
    );
  });

  void it(
    "renders per-factType semantic summaries in execution-events --output text without 64-char sha256 spam",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-16T09:00:00.000Z";
      const t1 = "2026-12-16T09:00:01.000Z";
      const t2 = "2026-12-16T09:00:02.000Z";
      const t3 = "2026-12-16T09:00:03.000Z";
      const t4 = "2026-12-16T09:00:04.000Z";
      const t5 = "2026-12-16T09:00:05.000Z";
      const t6 = "2026-12-16T09:00:06.000Z";
      const t7 = "2026-12-16T09:00:07.000Z";
      const t8 = "2026-12-16T09:00:08.000Z";

      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-evt-sum",
            sentAt: t8,
            sessions: [
              {
                factId: "fct_evt_ses",
                observedAt: t0,
                session: {
                  sessionId: "ses_evt_sum",
                  nodeId: "node-evt-sum",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "worktree",
                    requestedCwd: "/repo",
                    effectiveCwd: "/wt/evt",
                    repoRoot: "/repo",
                    worktreePath: "/wt/evt",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_evt_sum",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                  closedAt: t0,
                },
              },
              {
                factId: "fct_evt_ses_keep",
                observedAt: t0,
                session: {
                  sessionId: "ses_evt_keep",
                  nodeId: "node-evt-sum",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "worktree",
                    requestedCwd: "/repo",
                    effectiveCwd: "/wt/evt-keep",
                    repoRoot: "/repo",
                    worktreePath: "/wt/evt-keep",
                    keepWorktree: true,
                    worktreeRetained: true,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t0,
                  updatedAt: t0,
                  closedAt: t0,
                },
              },
            ],
            turns: [
              {
                factId: "fct_evt_trn",
                observedAt: t1,
                turn: {
                  turnId: "trn_evt_sum",
                  sessionId: "ses_evt_sum",
                  turnSeq: 2,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t1,
                  endedAt: t1,
                },
              },
            ],
            milestones: [
              {
                factId: "fct_evt_ms",
                observedAt: t2,
                milestone: {
                  milestoneId: "ms_evt_1",
                  sessionId: "ses_evt_sum",
                  sequence: 1,
                  turnId: "trn_evt_sum",
                  kind: "tool.ended",
                  observedAt: t2,
                  summary: "Ran unit tests cleanly",
                },
              },
            ],
            toolCalls: [
              {
                factId: "fct_evt_tc",
                observedAt: t3,
                toolCall: {
                  toolCallId: "tc_evt_1",
                  sessionId: "ses_evt_sum",
                  turnId: "trn_evt_sum",
                  toolName: "read_file",
                  status: "completed",
                  startedAt: t3,
                  endedAt: t3,
                  completeness: "complete",
                },
              },
            ],
            transcriptEntries: [
              {
                factId: "fct_evt_tx",
                observedAt: t4,
                entry: {
                  entryId: "ent_evt_1",
                  sessionId: "ses_evt_sum",
                  sequence: 1,
                  turnId: "trn_evt_sum",
                  observedAt: t4,
                  source: "harness",
                  harness: "codex",
                  kind: "assistant_message",
                  role: "final",
                  byteLength: 128,
                  completeness: "complete",
                  contentText: "All checks passed.",
                },
              },
            ],
            usageLedger: [
              {
                factId: "fct_evt_usage",
                observedAt: t5,
                entry: {
                  ledgerId: "ldg_evt_1",
                  nodeId: "node-evt-sum",
                  sessionId: "ses_evt_sum",
                  turnId: "trn_evt_sum",
                  harness: "codex",
                  model: "gpt-5.4",
                  observedAt: t5,
                  tokens: {
                    inputTokens: 120,
                    outputTokens: 35,
                    totalTokens: 155,
                  },
                  cost: {
                    rawAmount: 0.012,
                    currency: "USD",
                    source: "harness_reported_actual",
                  },
                },
              },
            ],
            quotaSnapshots: [
              {
                snapshotId: "qsn_evt_1",
                nodeId: "node-evt-sum",
                harness: "codex",
                observedAt: t6,
                rateLimitError: "429 retry after 30s",
                windows: [
                  {
                    scope: "account",
                    windowKey: "primary",
                    usedPercent: 80,
                    limited: true,
                  },
                ],
              },
            ],
            worktreeReclamations: [
              {
                factId: "fct_evt_wt_reclaim",
                sessionId: "ses_evt_sum",
                observedAt: t7,
                payload: {
                  outcome: "reclaimed",
                  worktreePath: "/wt/evt",
                  reclamation: {
                    reclaimedAt: t7,
                    commitHash: "abcdef1234567890",
                    preservedGitRef: "refs/star/kept/ses_evt_sum",
                  },
                },
              },
              {
                factId: "fct_evt_wt_keep",
                sessionId: "ses_evt_keep",
                observedAt: t8,
                payload: {
                  outcome: "retained",
                  worktreePath: "/wt/evt-keep",
                  retentionReason: "explicit_keep",
                  retentionDetail: "Kept for review",
                  final: true,
                },
              },
            ],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200, await ingestRes.text());

      const out = testRuntime({
        args: [
          "execution-events",
          "--node",
          "node-evt-sum",
          "--output",
          "text",
        ],
        env: {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: hub.readToken,
        },
      });
      assert.equal(await runCli(out.runtime), 0, out.stderr());
      const stdout = out.stdout();
      assert.equal(stdout.includes("sha256="), false, stdout);
      assert.equal(/[0-9a-f]{64}/u.test(stdout), false, stdout);
      assert.match(
        stdout,
        /\[session_state\].*lifecycle=closed.*summaryStatus=closed/u,
      );
      assert.match(
        stdout,
        /\[turn_observation\].*turnSeq=2.*status=completed.*replyDelivery=delivered/u,
      );
      assert.match(
        stdout,
        /\[milestone\].*kind=tool\.ended.*summary=Ran unit tests cleanly/u,
      );
      assert.match(
        stdout,
        /\[tool_call_observation\].*toolName=read_file.*status=completed.*completeness=complete/u,
      );
      assert.match(
        stdout,
        /\[transcript_entry\].*kind=assistant_message.*role=final.*completeness=complete.*bytes=128/u,
      );
      assert.match(
        stdout,
        /\[usage_ledger\].*model=gpt-5\.4.*in=120.*out=35.*total=155.*cost=0\.012USD/u,
      );
      assert.match(
        stdout,
        /\[quota_snapshot\].*harness=codex.*windows=1.*rateLimitError=429 retry after 30s/u,
      );
      assert.match(
        stdout,
        /\[worktree_reclamation\].*outcome=reclaimed.*commitHash=abcdef1234567890.*preservedGitRef=refs\/star\/kept\/ses_evt_sum/u,
      );
      assert.match(
        stdout,
        /\[worktree_reclamation\].*outcome=retained.*final=true.*retentionReason=explicit_keep/u,
      );
    },
  );
});
