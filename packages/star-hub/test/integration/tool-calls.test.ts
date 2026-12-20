import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  canonicalSha256,
  hubExecutionEventsPageResponseSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  type AgentSession,
  type HubIngestBatchRequest,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
} from "../support/hub-test-harness.ts";

const TEST_IDENTITY = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function createCaptureRuntime(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): {
  readonly runtime: CliRuntime;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const runtime: CliRuntime = {
    argv: ["node", "star-hub", ...options.args],
    cwd: options.cwd,
    env: options.env,
    identity: TEST_IDENTITY,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        out += chunk;
      } else {
        err += chunk;
      }
    },
  };
  return {
    runtime,
    stdout: () => out,
    stderr: () => err,
  };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-hub-tools",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "mcode", model: "acme/model" },
    effortSelection: "harness_default",
    workspace: {
      mode: "inherit",
      requestedCwd: "/tmp/repo",
      effectiveCwd: "/tmp/repo",
      keepWorktree: false,
      worktreeRetained: false,
    },
    archiveMode: "hub",
    archiveHubUrl: "http://127.0.0.1:4310",
    allowNestedDispatch: false,
    nativeContextRecoverable: true,
    turnCount: 2,
    createdAt: now,
    updatedAt: now,
  };
}

function makeTurn(
  sessionId: string,
  turnId: string,
  turnSeq: number,
  startedAt: string,
): Turn {
  return {
    turnId,
    sessionId,
    turnSeq,
    status: "completed",
    requestedTarget: { harness: "mcode", model: "acme/model" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

void describe("star-hub tools and tool commands", () => {
  void it(
    "lists paginated tool calls (>50, cross-page/cross-turn children) and inspects single tool calls with strict ownership and evidence states",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-tools-cli-"));
      try {
        const baseMs = Date.parse("2026-12-16T03:00:00.000Z");
        const now = new Date(baseMs).toISOString();
        const sharedId = "mcp/ns:tool/../shared:7";

        const sesA = makeSession("ses_hub_a", now);
        const sesB = makeSession("ses_hub_b", now);
        const trnA1 = makeTurn("ses_hub_a", "trn_hub_a1", 1, now);
        const trnA2 = makeTurn(
          "ses_hub_a",
          "trn_hub_a2",
          2,
          new Date(baseMs + 60_000).toISOString(),
        );
        const trnB1 = makeTurn("ses_hub_b", "trn_hub_b1", 1, now);

        const toolCalls: ToolCall[] = [
          {
            toolCallId: sharedId,
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a1",
            toolName: "run_cmd",
            status: "completed",
            startedAt: new Date(baseMs + 1000).toISOString(),
            endedAt: new Date(baseMs + 1050).toISOString(),
            durationMs: 50,
            inputEntryId: "ent_ha_in",
            outputEntryId: "ent_ha_out",
            completeness: "empty",
          },
          {
            toolCallId: sharedId,
            sessionId: "ses_hub_b",
            turnId: "trn_hub_b1",
            toolName: "run_cmd_b",
            status: "completed",
            startedAt: new Date(baseMs + 1000).toISOString(),
            endedAt: new Date(baseMs + 1050).toISOString(),
            durationMs: 50,
            inputEntryId: "ent_hb_in",
            outputEntryId: "ent_hb_out",
            completeness: "truncated_by_harness",
          },
          // Hub has toolCall row pointing to a not-yet-synced output entry.
          {
            toolCallId: "tc_hub_missing_entry",
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a2",
            toolName: "sync_pending_tool",
            status: "interrupted",
            startedAt: new Date(baseMs + 70_000).toISOString(),
            inputEntryId: "ent_ha_partial",
            outputEntryId: "ent_not_in_hub_yet",
            completeness: "partial_interrupted",
          },
          // Cross-turn child of sharedId!
          {
            toolCallId: "tc_hub_turn2_child",
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a2",
            parentToolCallId: sharedId,
            toolName: "child_turn2",
            status: "completed",
            startedAt: new Date(baseMs + 71_000).toISOString(),
            endedAt: new Date(baseMs + 71_010).toISOString(),
            durationMs: 10,
            completeness: "complete",
          },
        ];

        // Add 51 more tool calls to trn_hub_a1 (making 52 in turn 1, 54 total in ses_hub_a).
        for (let i = 1; i <= 51; i += 1) {
          const startedAt = new Date(baseMs + (i + 1) * 1000).toISOString();
          toolCalls.push({
            toolCallId: `tc_hub_bulk_${String(i).padStart(3, "0")}`,
            sessionId: "ses_hub_a",
            turnId: "trn_hub_a1",
            ...(i === 51 ? { parentToolCallId: sharedId } : {}),
            toolName: `bulk_${String(i)}`,
            status: "completed",
            startedAt,
            endedAt: startedAt,
            durationMs: 5,
            completeness: "complete",
          });
        }

        const entries: TranscriptRecord[] = [
          {
            entryId: "ent_ha_in",
            sessionId: "ses_hub_a",
            sequence: 1,
            turnId: "trn_hub_a1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "standalone",
            byteLength: 14,
            completeness: "complete",
            contentText: '{"side":"hubA"}',
          },
          {
            entryId: "ent_ha_out",
            sessionId: "ses_hub_a",
            sequence: 2,
            turnId: "trn_hub_a1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "final",
            byteLength: 0,
            completeness: "empty",
            contentText: "",
          },
          {
            entryId: "ent_ha_partial",
            sessionId: "ses_hub_a",
            sequence: 3,
            turnId: "trn_hub_a2",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: "tc_hub_missing_entry",
            role: "delta",
            byteLength: 7,
            completeness: "partial_interrupted",
            contentText: "partial",
          },
          {
            entryId: "ent_hb_in",
            sessionId: "ses_hub_b",
            sequence: 1,
            turnId: "trn_hub_b1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "standalone",
            byteLength: 14,
            completeness: "complete",
            contentText: '{"side":"hubB"}',
          },
          {
            entryId: "ent_hb_out",
            sessionId: "ses_hub_b",
            sequence: 2,
            turnId: "trn_hub_b1",
            observedAt: now,
            source: "harness",
            kind: "tool_call",
            toolCallId: sharedId,
            role: "final",
            byteLength: 9,
            omittedBytes: 1024,
            completeness: "truncated_by_harness",
            contentText: "hubB-out!",
          },
        ];

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-tools",
          sentAt: now,
          blobs: [],
          attachments: [],
          sessions: [
            { factHash: canonicalSha256(sesA), session: sesA },
            { factHash: canonicalSha256(sesB), session: sesB },
          ],
          turns: [
            { factHash: canonicalSha256(trnA1), turn: trnA1 },
            { factHash: canonicalSha256(trnA2), turn: trnA2 },
            { factHash: canonicalSha256(trnB1), turn: trnB1 },
          ],
          transcriptEntries: entries.map((entry) => ({
            factHash: canonicalSha256(entry),
            entry,
          })),
          toolCalls: toolCalls.map((toolCall) => ({
            factHash: canonicalSha256(toolCall),
            toolCall,
          })),
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        });

        const rpc = hc<HubApi>(hub.baseUrl);
        const ingestRes = await rpc.api.v2.ingest.batch.$post(
          { json: batch },
          { headers: { authorization: `Bearer ${TEST_INGEST_TOKEN}` } },
        );
        assert.equal(ingestRes.status, 200);

        const env = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };

        // 1. --schema v7 check (structured & text only, no json mode, no shell in examples).
        const schemaCap = createCaptureRuntime({
          args: ["tools", "--schema"],
          cwd,
          env,
        });
        assert.equal(await runCli(schemaCap.runtime), 0);
        const schemaDoc = JSON.parse(schemaCap.stdout()) as {
          schemaVersion: string;
          outputs: { default: string; modes: Record<string, unknown> };
          examples: Record<string, unknown>[];
        };
        assert.equal(schemaDoc.schemaVersion, "7");
        assert.equal(schemaDoc.outputs.default, "structured");
        assert.deepStrictEqual(
          Object.keys(schemaDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );
        assert.equal(
          schemaDoc.examples.every((ex) => !("shell" in ex)),
          true,
        );

        // 2. Default limit 50 pagination across pages + cross-page/cross-turn childToolCallIds.
        const page1Cap = createCaptureRuntime({
          args: ["tools", "ses_hub_a"],
          cwd,
          env,
        });
        assert.equal(await runCli(page1Cap.runtime), 0);
        const page1Env = JSON.parse(page1Cap.stdout()) as {
          schemaVersion: string;
          data: unknown;
        };
        assert.equal(page1Env.schemaVersion, "3");
        const page1 = toolsPageResponseSchema.parse(page1Env.data);
        assert.equal(page1.items.length, 50);
        assert.ok(page1.nextCursor !== undefined);
        assert.deepStrictEqual(page1.items[0]?.childToolCallIds, [
          "tc_hub_bulk_051",
          "tc_hub_turn2_child",
        ]);

        const page2Cap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--cursor", page1.nextCursor],
          cwd,
          env,
        });
        assert.equal(await runCli(page2Cap.runtime), 0);
        const page2 = toolsPageResponseSchema.parse(
          (JSON.parse(page2Cap.stdout()) as { data: unknown }).data,
        );
        assert.equal(page2.items.length, 4);
        assert.equal(page2.nextCursor, undefined);

        // Text mode shows NextCursor and parent/child links.
        const textToolsCap = createCaptureRuntime({
          args: ["tools", "trn_hub_a1", "--limit", "2", "--output", "text"],
          cwd,
          env,
        });
        assert.equal(await runCli(textToolsCap.runtime), 0);
        assert.match(textToolsCap.stdout(), /NextCursor:\s+\S+/u);
        assert.match(
          textToolsCap.stdout(),
          /children=tc_hub_bulk_051,tc_hub_turn2_child/u,
        );

        // 3. Single tool detail across two sessions with identical slash/colon ID.
        const detACap = createCaptureRuntime({
          args: ["tool", "ses_hub_a", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(detACap.runtime), 0);
        const detA = toolCallDetailResponseSchema.parse(
          (JSON.parse(detACap.stdout()) as { data: unknown }).data,
        );
        assert.equal(detA.sessionId, "ses_hub_a");
        assert.equal(detA.input.contentText, '{"side":"hubA"}');
        assert.equal(detA.output.state, "empty");
        assert.equal(detA.output.contentText, "");

        // Follow-up `star-hub entry` on returned transcriptEntryId works.
        const entryCap = createCaptureRuntime({
          args: ["entry", detA.input.entryId!],
          cwd,
          env,
        });
        assert.equal(await runCli(entryCap.runtime), 0);
        assert.match(entryCap.stdout(), /hubA/u);

        const detBCap = createCaptureRuntime({
          args: ["tool", "trn_hub_b1", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(detBCap.runtime), 0);
        const detB = toolCallDetailResponseSchema.parse(
          (JSON.parse(detBCap.stdout()) as { data: unknown }).data,
        );
        assert.equal(detB.sessionId, "ses_hub_b");
        assert.equal(detB.output.state, "truncated");
        assert.equal(detB.output.omittedBytes, 1024);

        // 4. Same session other turn -> 409 conflict TOOL_CALL_TURN_MISMATCH (no session fallback!).
        const mismatchCap = createCaptureRuntime({
          args: ["tool", "trn_hub_a2", sharedId],
          cwd,
          env,
        });
        assert.equal(await runCli(mismatchCap.runtime), 1);
        const mismatchEnv = JSON.parse(mismatchCap.stderr()) as {
          variant: string;
          data: { code: string; statusCode?: number };
        };
        assert.equal(mismatchEnv.variant, "conflict");
        assert.equal(mismatchEnv.data.code, "TOOL_CALL_TURN_MISMATCH");
        assert.equal(mismatchEnv.data.statusCode, 409);

        // 5. Missing tool call on valid turn -> notFound (no session fallback!).
        const missingToolCap = createCaptureRuntime({
          args: ["tool", "trn_hub_b1", "tc_hub_turn2_child"],
          cwd,
          env,
        });
        assert.equal(await runCli(missingToolCap.runtime), 1);
        const missingToolEnv = JSON.parse(missingToolCap.stderr()) as {
          variant: string;
          data: { id: string; code: string; message: string };
        };
        assert.equal(missingToolEnv.variant, "notFound");
        assert.equal(missingToolEnv.data.id, "tc_hub_turn2_child");

        // 6. Hub temporarily missing linked entry -> entry_not_found, neutral text without claiming transport delay.
        const missingEntryCap = createCaptureRuntime({
          args: [
            "tool",
            "trn_hub_a2",
            "tc_hub_missing_entry",
            "--output",
            "text",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(missingEntryCap.runtime), 0);
        assert.match(
          missingEntryCap.stdout(),
          /Output: state=entry_not_found entryId=ent_not_in_hub_yet/u,
        );
        assert.doesNotMatch(
          missingEntryCap.stdout(),
          /sync delay|transport delay|in transit/iu,
        );

        // 7. Invalid --limit 0 (exit 2) vs --limit 1001 (exit 1).
        const zeroLimitCap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--limit", "0"],
          cwd,
          env,
        });
        assert.equal(await runCli(zeroLimitCap.runtime), 2);

        const overLimitCap = createCaptureRuntime({
          args: ["tools", "ses_hub_a", "--limit", "1001"],
          cwd,
          env,
        });
        assert.equal(await runCli(overLimitCap.runtime), 1);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await hub.stop();
      }
    },
  );

  void it(
    "queries paginated tool call observations via execution-events across session and turn scopes, displays observationsCount on tool detail, handles 409/404 on tool detail, and supports text NextCursor and schema",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-tool-history-"));
      try {
        const t0 = "2026-12-16T05:00:00.000Z";
        const t1 = "2026-12-16T05:00:02.000Z";
        const t2 = "2026-12-16T05:00:04.000Z";
        const sesA = makeSession("ses_th_a", t0);
        const sesB = makeSession("ses_th_b", t0);
        const trnA1 = makeTurn("ses_th_a", "trn_th_a1", 1, t0);
        const trnA2 = makeTurn("ses_th_a", "trn_th_a2", 2, t2);
        const trnB1 = makeTurn("ses_th_b", "trn_th_b1", 1, t0);

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-tools",
          sentAt: t2,
          sessions: [{ session: sesA }, { session: sesB }],
          turns: [{ turn: trnA1 }, { turn: trnA2 }, { turn: trnB1 }],
          toolCalls: [
            {
              factId: "fct_th_a_done_0000000001",
              observedAt: t2,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_th_a",
                turnId: "trn_th_a1",
                toolName: "read_file",
                status: "completed",
                startedAt: t0,
                endedAt: t2,
                durationMs: 4000,
                completeness: "complete",
              },
            },
            {
              factId: "fct_th_a_start_000000001",
              observedAt: t0,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_th_a",
                turnId: "trn_th_a1",
                toolName: "read_file",
                status: "started",
                startedAt: t0,
                completeness: "unknown",
              },
            },
            {
              factId: "fct_th_a_mid_00000000001",
              observedAt: t1,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_th_a",
                turnId: "trn_th_a1",
                toolName: "read_file",
                status: "in_progress",
                startedAt: t0,
                completeness: "unknown",
              },
            },
            {
              factId: "fct_th_b_start_000000001",
              observedAt: t0,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_th_b",
                turnId: "trn_th_b1",
                toolName: "write_file",
                status: "failed",
                startedAt: t0,
                endedAt: t1,
                durationMs: 2000,
                completeness: "partial_interrupted",
              },
            },
          ],
        });

        const rpc = hc<HubApi>(hub.baseUrl);
        const ingestRes = await rpc.api.v2.ingest.batch.$post(
          { json: batch },
          { headers: { authorization: `Bearer ${TEST_INGEST_TOKEN}` } },
        );
        assert.equal(ingestRes.status, 200);

        const env = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };

        // 1. execution-events --schema and --help.
        const schemaCap = createCaptureRuntime({
          args: ["execution-events", "--schema"],
          cwd,
          env,
        });
        assert.equal(await runCli(schemaCap.runtime), 0);
        const schemaDoc = JSON.parse(schemaCap.stdout()) as {
          readonly schemaVersion: string;
          readonly outputs: {
            readonly default: string;
            readonly modes: Record<string, unknown>;
          };
        };
        assert.equal(schemaDoc.schemaVersion, "7");
        assert.equal(schemaDoc.outputs.default, "structured");
        assert.deepStrictEqual(
          Object.keys(schemaDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );

        // 2. tool detail exposes observationsCount in structured and text output.
        const toolCap = createCaptureRuntime({
          args: ["tool", "ses_th_a", "call_1"],
          cwd,
          env,
        });
        assert.equal(await runCli(toolCap.runtime), 0, toolCap.stderr());
        const toolDet = toolCallDetailResponseSchema.parse(
          (JSON.parse(toolCap.stdout()) as { data: unknown }).data,
        );
        assert.equal(toolDet.observationsCount, 3);
        assert.equal(toolDet.result.status, "completed");

        const toolTextCap = createCaptureRuntime({
          args: ["tool", "ses_th_a", "call_1", "--output", "text"],
          cwd,
          env,
        });
        assert.equal(await runCli(toolTextCap.runtime), 0);
        assert.match(toolTextCap.stdout(), /observationsCount=3/u);

        // 3. execution-events pagination in structured and text mode.
        const p1Cap = createCaptureRuntime({
          args: [
            "execution-events",
            "--kind",
            "tool_call_observation",
            "--session",
            "ses_th_a",
            "--tool-call",
            "call_1",
            "--limit",
            "2",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(p1Cap.runtime), 0);
        const p1 = hubExecutionEventsPageResponseSchema.parse(
          (JSON.parse(p1Cap.stdout()) as { data: unknown }).data,
        );
        assert.deepStrictEqual(
          p1.items.map((item) => [item.factId, item.payload.status]),
          [
            ["fct_th_a_start_000000001", "started"],
            ["fct_th_a_mid_00000000001", "in_progress"],
          ],
        );
        assert.ok(p1.nextCursor !== undefined);

        const p1TextCap = createCaptureRuntime({
          args: [
            "execution-events",
            "--kind",
            "tool_call_observation",
            "--session",
            "ses_th_a",
            "--tool-call",
            "call_1",
            "--limit",
            "2",
            "--output",
            "text",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(p1TextCap.runtime), 0);
        assert.match(
          p1TextCap.stdout(),
          new RegExp(
            `NextCursor: ${p1.nextCursor.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&")}`,
            "u",
          ),
        );

        const p2Cap = createCaptureRuntime({
          args: [
            "execution-events",
            "--kind",
            "tool_call_observation",
            "--session",
            "ses_th_a",
            "--tool-call",
            "call_1",
            "--limit",
            "2",
            "--cursor",
            p1.nextCursor,
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(p2Cap.runtime), 0);
        const p2 = hubExecutionEventsPageResponseSchema.parse(
          (JSON.parse(p2Cap.stdout()) as { data: unknown }).data,
        );
        assert.deepStrictEqual(
          p2.items.map((item) => [item.factId, item.payload.status]),
          [["fct_th_a_done_0000000001", "completed"]],
        );
        assert.equal(p2.nextCursor, undefined);

        // 4. Same toolCallId in session B stays isolated.
        const sesBCap = createCaptureRuntime({
          args: [
            "execution-events",
            "--kind",
            "tool_call_observation",
            "--session",
            "ses_th_b",
            "--tool-call",
            "call_1",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(sesBCap.runtime), 0);
        const sesBHist = hubExecutionEventsPageResponseSchema.parse(
          (JSON.parse(sesBCap.stdout()) as { data: unknown }).data,
        );
        assert.deepStrictEqual(
          sesBHist.items.map((item) => [item.factId, item.payload.status]),
          [["fct_th_b_start_000000001", "failed"]],
        );

        // 5. Turn filter works; mismatch on tool detail returns 409 conflict without session fallback; missing detail returns notFound.
        const turnOkCap = createCaptureRuntime({
          args: [
            "execution-events",
            "--kind",
            "tool_call_observation",
            "--session",
            "ses_th_a",
            "--turn",
            "trn_th_a1",
            "--tool-call",
            "call_1",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(turnOkCap.runtime), 0);
        const turnHist = hubExecutionEventsPageResponseSchema.parse(
          (JSON.parse(turnOkCap.stdout()) as { data: unknown }).data,
        );
        assert.equal(turnHist.items[0]?.turnId, "trn_th_a1");
        assert.equal(turnHist.items.length, 3);

        const mismatchCap = createCaptureRuntime({
          args: ["tool", "trn_th_a2", "call_1"],
          cwd,
          env,
        });
        assert.equal(await runCli(mismatchCap.runtime), 1);
        const mismatchEnv = JSON.parse(mismatchCap.stderr()) as {
          readonly variant: string;
          readonly data: {
            readonly code: string;
            readonly statusCode?: number;
          };
        };
        assert.equal(mismatchEnv.variant, "conflict");
        assert.equal(mismatchEnv.data.code, "TOOL_CALL_TURN_MISMATCH");
        assert.equal(mismatchEnv.data.statusCode, 409);

        const missingToolCap = createCaptureRuntime({
          args: ["tool", "trn_th_b1", "call_missing"],
          cwd,
          env,
        });
        assert.equal(await runCli(missingToolCap.runtime), 1);
        const missingToolEnv = JSON.parse(missingToolCap.stderr()) as {
          readonly variant: string;
          readonly data: { readonly id: string; readonly code: string };
        };
        assert.equal(missingToolEnv.variant, "notFound");
        assert.equal(missingToolEnv.data.id, "call_missing");

        const missingSesCap = createCaptureRuntime({
          args: ["tool", "ses_missing", "call_1"],
          cwd,
          env,
        });
        assert.equal(await runCli(missingSesCap.runtime), 1);
        const missingSesEnv = JSON.parse(missingSesCap.stderr()) as {
          readonly variant: string;
          readonly data: { readonly id: string; readonly code: string };
        };
        assert.equal(missingSesEnv.variant, "notFound");
        assert.equal(missingSesEnv.data.id, "ses_missing");
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await hub.stop();
      }
    },
  );

  void it(
    "walks full offline review flow (logs -> transcript -> entry -> tools -> tool -> execution-events -> attachment) after source stops, verifies isolation/duplicates/references, and confirms repeated reads add no history",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-offline-review-"));
      try {
        const t0 = "2026-12-16T06:00:00.000Z";
        const t1 = "2026-12-16T06:00:01.000Z";
        const t2 = "2026-12-16T06:00:02.000Z";
        const t3 = "2026-12-16T06:00:03.000Z";

        const sesA = makeSession("ses_off_a", t0);
        const sesB = makeSession("ses_off_b", t0);
        const trnA = makeTurn("ses_off_a", "trn_off_a", 1, t0);
        const trnB = makeTurn("ses_off_b", "trn_off_b", 1, t0);

        const attBytes = Buffer.from("OFFLINE_VERIFIED_BYTES", "utf8");
        const attSha = createHash("sha256").update(attBytes).digest("hex");
        const sameText = "DUPLICATE_READ_PAYLOAD";
        const sameSha = createHash("sha256").update(sameText).digest("hex");
        const ticketBody =
          "Ticket #18 verbatim\nSee /tmp/local-only.txt https://example.invalid/ref 483ff368710af338f3cab1e2b88d15af926bc111";
        const ticketSha = createHash("sha256").update(ticketBody).digest("hex");

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-tools",
          sentAt: t3,
          blobs: [
            {
              blobHash: attSha,
              byteLength: attBytes.byteLength,
              encoding: "base64",
              contentBase64: attBytes.toString("base64"),
            },
            {
              blobHash: sameSha,
              byteLength: Buffer.byteLength(sameText, "utf8"),
              encoding: "base64",
              contentBase64: Buffer.from(sameText, "utf8").toString("base64"),
            },
            {
              blobHash: ticketSha,
              byteLength: Buffer.byteLength(ticketBody, "utf8"),
              encoding: "base64",
              contentBase64: Buffer.from(ticketBody, "utf8").toString("base64"),
            },
          ],
          attachments: [
            {
              attachmentId: "att_off_1",
              sessionId: "ses_off_a",
              turnId: "trn_off_a",
              delivery: "inline_bytes",
              mediaType: "application/octet-stream",
              originalName: "report.bin",
              byteLength: attBytes.byteLength,
              sha256: attSha,
              blobHash: attSha,
            },
          ],
          sessions: [{ session: sesA }, { session: sesB }],
          turns: [{ turn: trnA }, { turn: trnB }],
          milestones: [
            {
              milestone: {
                milestoneId: "ms_off_1",
                sessionId: "ses_off_a",
                sequence: 1,
                kind: "session.created",
                observedAt: t0,
                summary: "Session A created",
              },
            },
            {
              milestone: {
                milestoneId: "ms_off_2",
                sessionId: "ses_off_a",
                turnId: "trn_off_a",
                sequence: 2,
                kind: "turn.accepted",
                observedAt: t0,
                summary: "Turn A accepted",
              },
            },
            {
              milestone: {
                milestoneId: "ms_off_3",
                sessionId: "ses_off_a",
                turnId: "trn_off_a",
                sequence: 3,
                kind: "tool.ended",
                toolCallId: "call_1",
                toolName: "read_file",
                observedAt: t2,
                summary: "Read file completed",
              },
            },
          ],
          transcriptEntries: [
            {
              entry: {
                entryId: "ent_off_prompt",
                sessionId: "ses_off_a",
                sequence: 1,
                turnId: "trn_off_a",
                observedAt: t0,
                source: "star",
                kind: "user_prompt",
                role: "standalone",
                contentBlobHash: ticketSha,
                byteLength: Buffer.byteLength(ticketBody, "utf8"),
                completeness: "complete",
                contentText: ticketBody,
              },
            },
            {
              entry: {
                entryId: "ent_off_thought",
                sessionId: "ses_off_a",
                sequence: 2,
                turnId: "trn_off_a",
                observedAt: t0,
                source: "harness",
                kind: "thought_summary",
                role: "delta",
                byteLength: 8,
                completeness: "complete",
                contentText: "thinking",
              },
            },
            {
              entry: {
                entryId: "ent_off_dup_1",
                sessionId: "ses_off_a",
                sequence: 3,
                turnId: "trn_off_a",
                observedAt: t1,
                source: "harness",
                kind: "tool_call",
                toolCallId: "call_1",
                role: "standalone",
                contentBlobHash: sameSha,
                byteLength: Buffer.byteLength(sameText, "utf8"),
                completeness: "complete",
                contentText: sameText,
              },
            },
            {
              entry: {
                entryId: "ent_off_dup_2",
                sessionId: "ses_off_a",
                sequence: 4,
                turnId: "trn_off_a",
                observedAt: t2,
                source: "harness",
                kind: "tool_call",
                toolCallId: "call_2",
                role: "standalone",
                contentBlobHash: sameSha,
                byteLength: Buffer.byteLength(sameText, "utf8"),
                completeness: "complete",
                contentText: sameText,
              },
            },
            {
              entry: {
                entryId: "ent_off_gap",
                sessionId: "ses_off_a",
                sequence: 5,
                turnId: "trn_off_a",
                observedAt: t2,
                source: "star",
                kind: "gap",
                role: "gap",
                byteLength: 0,
                omittedBytes: 42,
                completeness: "missing_gap",
                summary: "Simulated gap",
              },
            },
            {
              entry: {
                entryId: "ent_off_att",
                sessionId: "ses_off_a",
                sequence: 6,
                turnId: "trn_off_a",
                observedAt: t3,
                source: "harness",
                kind: "attachment",
                role: "standalone",
                byteLength: attBytes.byteLength,
                completeness: "complete",
                attachment: {
                  attachmentId: "att_off_1",
                  delivery: "inline_bytes",
                  mediaType: "application/octet-stream",
                  originalName: "report.bin",
                  byteLength: attBytes.byteLength,
                  sha256: attSha,
                },
              },
            },
            {
              entry: {
                entryId: "ent_off_b_call",
                sessionId: "ses_off_b",
                sequence: 1,
                turnId: "trn_off_b",
                observedAt: t1,
                source: "harness",
                kind: "tool_call",
                toolCallId: "call_1",
                role: "standalone",
                byteLength: 6,
                completeness: "complete",
                contentText: "only-b",
              },
            },
          ],
          toolCalls: [
            // Completed arrives before started for call_1 in session A.
            {
              factId: "fct_off_a_done_000000001",
              observedAt: t2,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_off_a",
                turnId: "trn_off_a",
                toolName: "read_file",
                status: "completed",
                startedAt: t1,
                endedAt: t2,
                durationMs: 1000,
                outputEntryId: "ent_off_dup_1",
                completeness: "complete",
              },
            },
            {
              factId: "fct_off_a_start_00000001",
              observedAt: t1,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_off_a",
                turnId: "trn_off_a",
                toolName: "read_file",
                status: "started",
                startedAt: t1,
                completeness: "unknown",
              },
            },
            {
              factId: "fct_off_a_dup2_000000001",
              observedAt: t2,
              toolCall: {
                toolCallId: "call_2",
                sessionId: "ses_off_a",
                turnId: "trn_off_a",
                toolName: "read_file",
                status: "completed",
                startedAt: t2,
                endedAt: t2,
                durationMs: 0,
                outputEntryId: "ent_off_dup_2",
                completeness: "complete",
              },
            },
            {
              factId: "fct_off_b_call_000000001",
              observedAt: t1,
              toolCall: {
                toolCallId: "call_1",
                sessionId: "ses_off_b",
                turnId: "trn_off_b",
                toolName: "read_file",
                status: "failed",
                startedAt: t1,
                endedAt: t1,
                durationMs: 0,
                outputEntryId: "ent_off_b_call",
                completeness: "complete",
              },
            },
          ],
        });

        const rpc = hc<HubApi>(hub.baseUrl);
        const ingestRes = await rpc.api.v2.ingest.batch.$post(
          { json: batch },
          { headers: { authorization: `Bearer ${TEST_INGEST_TOKEN}` } },
        );
        assert.equal(ingestRes.status, 200);

        const env = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };
        const runHub = async (args: readonly string[]) => {
          const cap = createCaptureRuntime({ args, cwd, env });
          const exitCode = await runCli(cap.runtime);
          return { exitCode, stdout: cap.stdout(), stderr: cap.stderr() };
        };

        // 1. Diagnostics snapshot before reads.
        const diagBefore = JSON.parse(
          (await runHub(["diagnostics"])).stdout,
        ) as {
          readonly data: {
            readonly storage: {
              readonly transcriptEntriesCount: number;
              readonly transcriptGapsCount: number;
              readonly attachmentBytes: number;
            };
          };
        };

        // 2. logs -> transcript -> entry -> tools -> tool -> execution-events -> attachment.
        const logsSes = await runHub(["logs", "ses_off_a"]);
        assert.equal(logsSes.exitCode, 0, logsSes.stderr);
        const logFrames = logsSes.stdout
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind: string;
                readonly data?: { readonly sequence?: number };
              },
          );
        assert.deepStrictEqual(
          logFrames
            .filter((frame) => frame.kind === "record")
            .map((frame) => frame.data?.sequence),
          [1, 2, 3],
        );

        const logsTurn = await runHub(["logs", "trn_off_a"]);
        assert.equal(logsTurn.exitCode, 0, logsTurn.stderr);
        assert.equal(
          logsTurn.stdout
            .trim()
            .split("\n")
            .filter((line) => JSON.parse(line).kind === "record").length,
          2,
        );

        const tx1 = JSON.parse(
          (await runHub(["transcript", "trn_off_a", "--limit", "3"])).stdout,
        ) as {
          readonly data: {
            readonly items: readonly {
              readonly entryId: string;
              readonly sequence: number;
              readonly attachment?: { readonly attachmentId: string };
            }[];
            readonly nextCursor: string;
          };
        };
        const tx2 = JSON.parse(
          (
            await runHub([
              "transcript",
              "trn_off_a",
              "--limit",
              "3",
              "--cursor",
              tx1.data.nextCursor,
            ])
          ).stdout,
        ) as {
          readonly data: {
            readonly items: readonly {
              readonly entryId: string;
              readonly sequence: number;
              readonly attachment?: { readonly attachmentId: string };
            }[];
          };
        };
        const allTx = [...tx1.data.items, ...tx2.data.items];
        assert.deepStrictEqual(
          allTx.map((item) => [item.sequence, item.entryId]),
          [
            [1, "ent_off_prompt"],
            [2, "ent_off_thought"],
            [3, "ent_off_dup_1"],
            [4, "ent_off_dup_2"],
            [5, "ent_off_gap"],
            [6, "ent_off_att"],
          ],
        );
        // Only the explicit inline attachment carries attachment metadata.
        assert.deepStrictEqual(
          allTx
            .filter((item) => item.attachment !== undefined)
            .map((item) => item.attachment?.attachmentId),
          ["att_off_1"],
        );

        // Prompt / ticket text preserved verbatim; both duplicate tool calls readable independently.
        const promptEntry = JSON.parse(
          (await runHub(["entry", "ent_off_prompt"])).stdout,
        ) as { readonly data: { readonly contentText: string } };
        assert.equal(promptEntry.data.contentText, ticketBody);

        const dup1 = JSON.parse(
          (await runHub(["entry", "ent_off_dup_1"])).stdout,
        ) as { readonly data: { readonly contentText: string } };
        const dup2 = JSON.parse(
          (await runHub(["entry", "ent_off_dup_2"])).stdout,
        ) as { readonly data: { readonly contentText: string } };
        assert.equal(dup1.data.contentText, sameText);
        assert.equal(dup2.data.contentText, sameText);

        const toolsRes = JSON.parse(
          (await runHub(["tools", "ses_off_a"])).stdout,
        ) as {
          readonly data: {
            readonly items: readonly { readonly toolCallId: string }[];
          };
        };
        assert.deepStrictEqual(
          toolsRes.data.items.map((item) => item.toolCallId),
          ["call_1", "call_2"],
        );

        // Cross-session same toolCallId isolation and non-regressing status.
        const toolARes = toolCallDetailResponseSchema.parse(
          JSON.parse((await runHub(["tool", "ses_off_a", "call_1"])).stdout)
            .data,
        );
        const toolBRes = toolCallDetailResponseSchema.parse(
          JSON.parse((await runHub(["tool", "ses_off_b", "call_1"])).stdout)
            .data,
        );
        assert.equal(toolARes.result.status, "completed");
        assert.equal(toolARes.observationsCount, 2);
        assert.equal(toolARes.output.contentText, sameText);
        assert.equal(toolBRes.result.status, "failed");
        assert.equal(toolBRes.observationsCount, 1);
        assert.equal(toolBRes.output.contentText, "only-b");

        const histA = hubExecutionEventsPageResponseSchema.parse(
          JSON.parse(
            (
              await runHub([
                "execution-events",
                "--kind",
                "tool_call_observation",
                "--session",
                "ses_off_a",
                "--tool-call",
                "call_1",
              ])
            ).stdout,
          ).data,
        );
        assert.deepStrictEqual(
          histA.items.map((item) => item.payload.status),
          ["started", "completed"],
        );

        // Inline attachment downloaded and verified against exact bytes & sha256.
        const attPath = path.join(cwd, "report.bin");
        const attRes = await runHub([
          "attachment",
          "att_off_1",
          "--out",
          attPath,
        ]);
        assert.equal(attRes.exitCode, 0, attRes.stderr);
        assert.deepStrictEqual(readFileSync(attPath), attBytes);
        assert.equal(
          (
            JSON.parse(attRes.stdout) as {
              readonly data: { readonly sha256: string };
            }
          ).data.sha256,
          attSha,
        );

        // Repeat reads and verify counts are unchanged (zero history growth).
        await runHub(["logs", "ses_off_a"]);
        await runHub(["transcript", "trn_off_a"]);
        await runHub([
          "execution-events",
          "--kind",
          "tool_call_observation",
          "--session",
          "ses_off_a",
          "--tool-call",
          "call_1",
        ]);
        const diagAfter = JSON.parse(
          (await runHub(["diagnostics"])).stdout,
        ) as {
          readonly data: {
            readonly storage: {
              readonly transcriptEntriesCount: number;
              readonly transcriptGapsCount: number;
              readonly attachmentBytes: number;
            };
          };
        };
        assert.deepStrictEqual(diagAfter.data.storage, diagBefore.data.storage);
      } finally {
        rmSync(cwd, { recursive: true, force: true });
        await hub.stop();
      }
    },
  );
});
