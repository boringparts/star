import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  canonicalSha256,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  type AgentSession,
  type HubIngestBatchRequest,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "ingest-secret-token";
const READ_TOKEN = "read-secret-token";

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-tools-test",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "mcode", model: "fake/model" },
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
    nativeContextRecoverable: true,
    turnCount: 1,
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
    requestedTarget: { harness: "mcode", model: "fake/model" },
    effortSelection: "harness_default",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

function makeBatch(
  overrides: Partial<HubIngestBatchRequest>,
): HubIngestBatchRequest {
  return {
    nodeId: "node-tools-test",
    sentAt: "2026-12-16T00:00:00.000Z",
    blobs: [],
    attachments: [],
    sessions: [],
    turns: [],
    transcriptEntries: [],
    toolCalls: [],
    milestones: [],
    usageLedger: [],
    quotaSnapshots: [],
    ...overrides,
  };
}

function makeTempHub() {
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-tools-"));
  const dbPath = path.join(dir, "hub.sqlite");
  const storage = new HubStorage({ dbPath });
  const app = createHubApp({
    storage,
    ingestToken: INGEST_TOKEN,
    readToken: READ_TOKEN,
  });
  return {
    dir,
    dbPath,
    storage,
    app,
    cleanup() {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

void describe("Hub API tool calls pagination and detail routes", () => {
  void it("paginates >50 tool calls by session and turn with cross-page/cross-turn childToolCallIds, timezone ordering, and strict cursor validation", async () => {
    const hub = makeTempHub();
    try {
      const baseMs = Date.parse("2026-12-16T01:00:00.000Z");
      const session = makeSession("ses_page_1", "2026-12-16T01:00:00.000Z");
      const turn1 = makeTurn(
        "ses_page_1",
        "trn_page_1",
        1,
        "2026-12-16T01:00:00.000Z",
      );
      const turn2 = makeTurn(
        "ses_page_1",
        "trn_page_2",
        2,
        "2026-12-16T01:02:00.000Z",
      );
      const otherSession = makeSession(
        "ses_page_2",
        "2026-12-16T01:00:00.000Z",
      );

      const toolCalls: ToolCall[] = [];
      for (let i = 1; i <= 55; i += 1) {
        const turnId = i <= 52 ? "trn_page_1" : "trn_page_2";
        const tsMs = baseMs + i * 1000;
        // Mix +08:00 timezone offset on even rows to prove integer started_at_ms ordering.
        const startedAt =
          i % 2 === 0
            ? new Date(tsMs + 8 * 3600 * 1000)
                .toISOString()
                .replace("Z", "+08:00")
            : new Date(tsMs).toISOString();
        const toolCallId = `tc_${String(i).padStart(3, "0")}`;
        // tc_051 (page 2, turn 1) and tc_054 (page 2, turn 2) are children of tc_001 (page 1, turn 1).
        const parentToolCallId = i === 51 || i === 54 ? "tc_001" : undefined;
        toolCalls.push({
          toolCallId,
          sessionId: "ses_page_1",
          turnId,
          ...(parentToolCallId !== undefined ? { parentToolCallId } : {}),
          toolName: `tool_${String(i)}`,
          status: "completed",
          startedAt,
          endedAt: startedAt,
          durationMs: 10,
          completeness: "complete",
        });
      }

      const ingestRes = await hub.app.request("/api/v1/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            sessions: [
              { factHash: canonicalSha256(session), session },
              {
                factHash: canonicalSha256(otherSession),
                session: otherSession,
              },
            ],
            turns: [
              { factHash: canonicalSha256(turn1), turn: turn1 },
              { factHash: canonicalSha256(turn2), turn: turn2 },
            ],
            toolCalls: toolCalls.map((toolCall) => ({
              factHash: canonicalSha256(toolCall),
              toolCall,
            })),
          }),
        ),
      });
      assert.equal(ingestRes.status, 200);

      // Default limit = 50 on session scope.
      const page1Res = await hub.app.request(
        "/api/v1/sessions/ses_page_1/tools",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(page1Res.status, 200);
      const page1 = toolsPageResponseSchema.parse(await page1Res.json());
      assert.equal(page1.sessionId, "ses_page_1");
      assert.equal(page1.turnId, undefined);
      assert.equal(page1.items.length, 50);
      assert.ok(page1.nextCursor !== undefined);
      assert.equal(page1.items[0]?.toolCallId, "tc_001");
      // Parent on page 1 must include children from page 2 AND turn 2.
      assert.deepStrictEqual(page1.items[0]?.childToolCallIds, [
        "tc_051",
        "tc_054",
      ]);
      // List items must not inline full contentText/nativePayload.
      assert.equal("contentText" in page1.items[0], false);
      assert.equal("nativePayload" in page1.items[0], false);

      // Page 2 resumes without overlap or omission.
      const page2Res = await hub.app.request(
        `/api/v1/sessions/ses_page_1/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(page2Res.status, 200);
      const page2 = toolsPageResponseSchema.parse(await page2Res.json());
      assert.equal(page2.items.length, 5);
      assert.equal(page2.nextCursor, undefined);
      assert.deepStrictEqual(
        [...page1.items, ...page2.items].map((tc) => tc.toolCallId),
        toolCalls.map((tc) => tc.toolCallId),
      );

      // Turn-scoped pagination preserves cross-turn childToolCallIds.
      const turn1Res = await hub.app.request(
        "/api/v1/turns/trn_page_1/tools?limit=2",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turn1Res.status, 200);
      const turn1Page = toolsPageResponseSchema.parse(await turn1Res.json());
      assert.equal(turn1Page.sessionId, "ses_page_1");
      assert.equal(turn1Page.turnId, "trn_page_1");
      assert.equal(turn1Page.items.length, 2);
      assert.deepStrictEqual(turn1Page.items[0]?.childToolCallIds, [
        "tc_051",
        "tc_054",
      ]);

      // Existence check runs BEFORE cursor validation -> 404.
      const missingSessionRes = await hub.app.request(
        "/api/v1/sessions/ses_missing/tools?cursor=not-valid-cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingSessionRes.status, 404);
      assert.equal(
        ((await missingSessionRes.json()) as { code: string }).code,
        "SESSION_NOT_FOUND",
      );

      const missingTurnRes = await hub.app.request(
        "/api/v1/turns/trn_missing/tools?cursor=not-valid-cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingTurnRes.status, 404);
      assert.equal(
        ((await missingTurnRes.json()) as { code: string }).code,
        "TURN_NOT_FOUND",
      );

      // Wrong-scope cursor (ses_page_1 cursor used on ses_page_2 or trn_page_1) -> 400.
      const wrongSessionCursorRes = await hub.app.request(
        `/api/v1/sessions/ses_page_2/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(wrongSessionCursorRes.status, 400);

      const wrongScopeCursorRes = await hub.app.request(
        `/api/v1/turns/trn_page_1/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(wrongScopeCursorRes.status, 400);

      // Limit > 1000 -> 400.
      const overLimitRes = await hub.app.request(
        "/api/v1/sessions/ses_page_1/tools?limit=1001",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(overLimitRes.status, 400);
    } finally {
      hub.cleanup();
    }
  });

  void it("enforces (sessionId, toolCallId) ownership, turn mismatch 409, slash/colon IDs, and evidence-backed section states including missing Hub entries", async () => {
    const hub = makeTempHub();
    try {
      const now = "2026-12-16T02:00:00.000Z";
      const sesA = makeSession("ses_a", now);
      const sesB = makeSession("ses_b", now);
      const trnA1 = makeTurn("ses_a", "trn_a1", 1, now);
      const trnA2 = makeTurn("ses_a", "trn_a2", 2, now);
      const trnB1 = makeTurn("ses_b", "trn_b1", 1, now);

      const sharedId = "mcp/ns:exec/../shared:1";
      const entries: TranscriptRecord[] = [
        // Unlinked adjacent entry in trn_a1 (must NEVER be inferred!)
        {
          entryId: "ent_adj",
          sessionId: "ses_a",
          sequence: 1,
          turnId: "trn_a1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          role: "standalone",
          byteLength: 8,
          completeness: "complete",
          contentText: "adjacent",
        },
        {
          entryId: "ent_a_in",
          sessionId: "ses_a",
          sequence: 2,
          turnId: "trn_a1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: sharedId,
          role: "standalone",
          byteLength: 10,
          completeness: "complete",
          contentText: "input-in-a",
        },
        {
          entryId: "ent_a_out",
          sessionId: "ses_a",
          sequence: 3,
          turnId: "trn_a1",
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
          entryId: "ent_b_in",
          sessionId: "ses_b",
          sequence: 1,
          turnId: "trn_b1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: sharedId,
          role: "standalone",
          byteLength: 10,
          completeness: "complete",
          contentText: "input-in-b",
        },
        {
          entryId: "ent_b_out",
          sessionId: "ses_b",
          sequence: 2,
          turnId: "trn_b1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: sharedId,
          role: "final",
          byteLength: 11,
          omittedBytes: 4096,
          completeness: "truncated_by_harness",
          contentText: "output-in-b",
        },
        {
          entryId: "ent_partial_in",
          sessionId: "ses_a",
          sequence: 4,
          turnId: "trn_a2",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: "tc_missing_out",
          role: "standalone",
          byteLength: 6,
          completeness: "partial_interrupted",
          contentText: "part-1",
        },
        {
          entryId: "gap_a2",
          sessionId: "ses_a",
          sequence: 5,
          turnId: "trn_a2",
          observedAt: now,
          source: "star",
          kind: "gap",
          toolCallId: "tc_gapped",
          role: "gap",
          byteLength: 0,
          omittedBytes: 128,
          completeness: "missing_gap",
          summary: "Tool payload omitted",
        },
      ];

      const toolCalls: ToolCall[] = [
        {
          toolCallId: sharedId,
          sessionId: "ses_a",
          turnId: "trn_a1",
          toolName: "shell",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationMs: 11,
          inputEntryId: "ent_a_in",
          outputEntryId: "ent_a_out",
          completeness: "complete",
        },
        {
          toolCallId: sharedId,
          sessionId: "ses_b",
          turnId: "trn_b1",
          toolName: "shell",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationMs: 22,
          inputEntryId: "ent_b_in",
          outputEntryId: "ent_b_out",
          completeness: "truncated_by_harness",
        },
        // Hub has toolCall row pointing to ent_not_synced_yet which is absent in hub_transcript_entries.
        {
          toolCallId: "tc_missing_out",
          sessionId: "ses_a",
          turnId: "trn_a2",
          toolName: "fetch",
          status: "interrupted",
          startedAt: now,
          inputEntryId: "ent_partial_in",
          outputEntryId: "ent_not_synced_yet",
          completeness: "partial_interrupted",
        },
        {
          toolCallId: "tc_gapped",
          sessionId: "ses_a",
          turnId: "trn_a2",
          toolName: "write_file",
          status: "failed",
          startedAt: now,
          completeness: "missing_gap",
        },
        {
          toolCallId: "tc_unlinked",
          sessionId: "ses_a",
          turnId: "trn_a2",
          toolName: "noop",
          status: "started",
          startedAt: now,
          completeness: "unknown",
        },
      ];

      const ingestRes = await hub.app.request("/api/v1/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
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
          }),
        ),
      });
      assert.equal(ingestRes.status, 200);

      // 1. Two sessions with identical toolCallId (including `/`, `:`, `..`) stay strictly isolated.
      const detARes = await hub.app.request(
        `/api/v1/sessions/ses_a/tool?toolCallId=${encodeURIComponent(sharedId)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(detARes.status, 200);
      const detA = toolCallDetailResponseSchema.parse(await detARes.json());
      assert.equal(detA.sessionId, "ses_a");
      assert.equal(detA.turnId, "trn_a1");
      assert.equal(detA.input.state, "present");
      assert.equal(detA.input.contentText, "input-in-a");
      assert.equal(detA.output.state, "empty");
      assert.equal(detA.output.contentText, "");
      assert.deepStrictEqual(detA.transcriptEntryIds, [
        "ent_a_in",
        "ent_a_out",
      ]);

      const detBRes = await hub.app.request(
        `/api/v1/sessions/ses_b/tool?toolCallId=${encodeURIComponent(sharedId)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(detBRes.status, 200);
      const detB = toolCallDetailResponseSchema.parse(await detBRes.json());
      assert.equal(detB.sessionId, "ses_b");
      assert.equal(detB.input.contentText, "input-in-b");
      assert.equal(detB.output.state, "truncated");
      assert.equal(detB.output.omittedBytes, 4096);
      assert.equal(detB.result.hasTruncation, true);

      // 2. Same session, different turn -> 409 TOOL_CALL_TURN_MISMATCH.
      const mismatchRes = await hub.app.request(
        `/api/v1/turns/trn_a2/tool?toolCallId=${encodeURIComponent(sharedId)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(mismatchRes.status, 409);
      assert.equal(
        ((await mismatchRes.json()) as { code: string }).code,
        "TOOL_CALL_TURN_MISMATCH",
      );

      // 3. Non-existent tool call in existing turn / session -> 404 TOOL_CALL_NOT_FOUND.
      const missingInTurnRes = await hub.app.request(
        "/api/v1/turns/trn_b1/tool?toolCallId=tc_unlinked",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingInTurnRes.status, 404);
      assert.equal(
        ((await missingInTurnRes.json()) as { code: string }).code,
        "TOOL_CALL_NOT_FOUND",
      );

      // 4. Hub missing referenced output entry -> entry_not_found + partial input preserved.
      const missingEntryRes = await hub.app.request(
        "/api/v1/turns/trn_a2/tool?toolCallId=tc_missing_out",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingEntryRes.status, 200);
      const missingEntry = toolCallDetailResponseSchema.parse(
        await missingEntryRes.json(),
      );
      assert.equal(missingEntry.input.state, "partial");
      assert.equal(missingEntry.output.state, "entry_not_found");
      assert.equal(missingEntry.output.entryId, "ent_not_synced_yet");
      assert.deepStrictEqual(missingEntry.transcriptEntryIds, [
        "ent_partial_in",
      ]);

      // 5. Known gap & unlinked states.
      const gappedRes = await hub.app.request(
        "/api/v1/turns/trn_a2/tool?toolCallId=tc_gapped",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(gappedRes.status, 200);
      const gapped = toolCallDetailResponseSchema.parse(await gappedRes.json());
      assert.equal(gapped.result.hasKnownGap, true);
      assert.equal(gapped.output.state, "gap");
      assert.deepStrictEqual(gapped.transcriptEntryIds, ["gap_a2"]);

      const unlinkedRes = await hub.app.request(
        "/api/v1/turns/trn_a2/tool?toolCallId=tc_unlinked",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(unlinkedRes.status, 200);
      const unlinked = toolCallDetailResponseSchema.parse(
        await unlinkedRes.json(),
      );
      assert.equal(unlinked.input.state, "unlinked");
      assert.equal(unlinked.output.state, "unlinked");
      assert.deepStrictEqual(unlinked.transcriptEntryIds, []);
    } finally {
      hub.cleanup();
    }
  });

  void it("backfills started_at_ms on legacy Hub databases without losing existing tool call rows", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-api-legacy-tools-"));
    const dbPath = path.join(dir, "hub.sqlite");
    try {
      // Seed a legacy hub_tool_calls table lacking started_at_ms.
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE hub_sessions (
          session_id TEXT PRIMARY KEY,
          fact_hash TEXT NOT NULL,
          node_id TEXT NOT NULL,
          lifecycle TEXT NOT NULL,
          execution_target_json TEXT NOT NULL,
          effort_selection TEXT NOT NULL,
          observed_harness_version TEXT,
          observed_provider TEXT,
          observed_model TEXT,
          observed_effort TEXT,
          observed_native_session_id TEXT,
          workspace_json TEXT NOT NULL,
          archive_mode TEXT NOT NULL,
          archive_hub_url TEXT,
          native_context_recoverable INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE hub_tool_calls (
          session_id TEXT NOT NULL,
          tool_call_id TEXT NOT NULL,
          fact_hash TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          parent_tool_call_id TEXT,
          tool_name TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          input_entry_id TEXT,
          output_entry_id TEXT,
          completeness TEXT NOT NULL,
          PRIMARY KEY (session_id, tool_call_id)
        ) STRICT;
      `);
      const ses = makeSession("ses_legacy", "2026-12-16T00:00:00.000Z");
      legacy
        .prepare(
          `INSERT INTO hub_sessions (
            session_id, fact_hash, node_id, lifecycle, execution_target_json,
            effort_selection, workspace_json, archive_mode, archive_hub_url,
            native_context_recoverable, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          ses.sessionId,
          canonicalSha256(ses),
          ses.nodeId,
          ses.lifecycle,
          JSON.stringify(ses.executionTarget),
          ses.effortSelection,
          JSON.stringify(ses.workspace),
          ses.archiveMode,
          ses.archiveHubUrl ?? null,
          1,
          ses.createdAt,
          ses.updatedAt,
        );
      legacy
        .prepare(
          `INSERT INTO hub_tool_calls (
            session_id, tool_call_id, fact_hash, turn_id, tool_name, status, started_at, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_legacy",
          "tc_late_utc",
          "hash1",
          "trn_1",
          "late",
          "completed",
          "2026-12-16T01:00:05.000Z",
          "complete",
        );
      legacy
        .prepare(
          `INSERT INTO hub_tool_calls (
            session_id, tool_call_id, fact_hash, turn_id, tool_name, status, started_at, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_legacy",
          "tc_early_offset",
          "hash2",
          "trn_1",
          "early",
          "completed",
          "2026-12-16T09:00:01.000+08:00",
          "complete",
        );
      legacy.close();

      const storage = new HubStorage({ dbPath });
      try {
        const page = storage.listSessionToolCalls("ses_legacy", {});
        assert.ok(page !== undefined);
        assert.deepStrictEqual(
          page.items.map((item) => item.toolCallId),
          ["tc_early_offset", "tc_late_utc"],
        );
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
