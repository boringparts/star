import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalSha256,
  computeArchiveFactContentSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  type AgentSession,
  type ArchiveFact,
  type HubIngestBatchRequest,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import {
  buildTestBatch,
  type TestBatchInput,
} from "./support/archive-facts.ts";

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
    allowNestedDispatch: false,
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
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

function makeBatch(overrides: Partial<TestBatchInput>): HubIngestBatchRequest {
  return buildTestBatch({
    nodeId: "node-tools-test",
    sentAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  });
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

      const ingestRes = await hub.app.request("/api/v2/ingest/batch", {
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
        "/api/v2/sessions/ses_page_1/tools",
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
        `/api/v2/sessions/ses_page_1/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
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
        "/api/v2/turns/trn_page_1/tools?limit=2",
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
        "/api/v2/sessions/ses_missing/tools?cursor=not-valid-cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingSessionRes.status, 404);
      assert.equal(
        ((await missingSessionRes.json()) as { code: string }).code,
        "SESSION_NOT_FOUND",
      );

      const missingTurnRes = await hub.app.request(
        "/api/v2/turns/trn_missing/tools?cursor=not-valid-cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingTurnRes.status, 404);
      assert.equal(
        ((await missingTurnRes.json()) as { code: string }).code,
        "TURN_NOT_FOUND",
      );

      // Wrong-scope cursor (ses_page_1 cursor used on ses_page_2 or trn_page_1) -> 400.
      const wrongSessionCursorRes = await hub.app.request(
        `/api/v2/sessions/ses_page_2/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(wrongSessionCursorRes.status, 400);

      const wrongScopeCursorRes = await hub.app.request(
        `/api/v2/turns/trn_page_1/tools?cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(wrongScopeCursorRes.status, 400);

      // Limit > 1000 -> 400.
      const overLimitRes = await hub.app.request(
        "/api/v2/sessions/ses_page_1/tools?limit=1001",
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

      const ingestRes = await hub.app.request("/api/v2/ingest/batch", {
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
        `/api/v2/sessions/ses_a/tool?toolCallId=${encodeURIComponent(sharedId)}`,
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
        `/api/v2/sessions/ses_b/tool?toolCallId=${encodeURIComponent(sharedId)}`,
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
        `/api/v2/turns/trn_a2/tool?toolCallId=${encodeURIComponent(sharedId)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(mismatchRes.status, 409);
      assert.equal(
        ((await mismatchRes.json()) as { code: string }).code,
        "TOOL_CALL_TURN_MISMATCH",
      );

      // 3. Non-existent tool call in existing turn / session -> 404 TOOL_CALL_NOT_FOUND.
      const missingInTurnRes = await hub.app.request(
        "/api/v2/turns/trn_b1/tool?toolCallId=tc_unlinked",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingInTurnRes.status, 404);
      assert.equal(
        ((await missingInTurnRes.json()) as { code: string }).code,
        "TOOL_CALL_NOT_FOUND",
      );

      // 4. Hub missing referenced output entry -> entry_not_found + partial input preserved.
      const missingEntryRes = await hub.app.request(
        "/api/v2/turns/trn_a2/tool?toolCallId=tc_missing_out",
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
        "/api/v2/turns/trn_a2/tool?toolCallId=tc_gapped",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(gappedRes.status, 200);
      const gapped = toolCallDetailResponseSchema.parse(await gappedRes.json());
      assert.equal(gapped.result.hasKnownGap, true);
      assert.equal(gapped.output.state, "gap");
      assert.deepStrictEqual(gapped.transcriptEntryIds, ["gap_a2"]);

      const unlinkedRes = await hub.app.request(
        "/api/v2/turns/trn_a2/tool?toolCallId=tc_unlinked",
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

  void it("records every tool_call_observation, preserves terminal state with COALESCE backfill on late started frames, rejects conflicting terminals, isolates same toolCallId across sessions, and paginates execution-events", async () => {
    const hub = makeTempHub();
    try {
      const t0 = "2026-12-16T03:00:00.000Z";
      const t1 = "2026-12-16T03:00:02.000Z";
      const t2 = "2026-12-16T03:00:05.000Z";
      const sesA = makeSession("ses_hist_a", t0);
      const sesB = makeSession("ses_hist_b", t0);
      const trnA1 = makeTurn("ses_hist_a", "trn_hist_a1", 1, t0);
      const trnA2 = makeTurn("ses_hist_a", "trn_hist_a2", 2, t2);
      const trnB1 = makeTurn("ses_hist_b", "trn_hist_b1", 1, t0);

      const parentCallA: ToolCall = {
        toolCallId: "parent_1",
        sessionId: "ses_hist_a",
        turnId: "trn_hist_a1",
        toolName: "shell",
        status: "completed",
        startedAt: t0,
        endedAt: t2,
        durationMs: 5000,
        completeness: "complete",
      };
      // Completed arrives FIRST and intentionally omits parentToolCallId and inputEntryId.
      const completedFirst: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_hist_a",
        turnId: "trn_hist_a1",
        toolName: "read_file",
        status: "completed",
        startedAt: t0,
        endedAt: t2,
        durationMs: 5000,
        outputEntryId: "ent_hist_a_out",
        completeness: "complete",
      };
      // Late started frame carries parentToolCallId and inputEntryId -> must backfill without regressing status.
      const startedLate: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_hist_a",
        turnId: "trn_hist_a1",
        parentToolCallId: "parent_1",
        toolName: "read_file",
        status: "started",
        startedAt: t0,
        inputEntryId: "ent_hist_a_in",
        completeness: "unknown",
      };
      // Same session, middle observation arriving out of order with timezone offset.
      const inProgressMiddle: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_hist_a",
        turnId: "trn_hist_a1",
        parentToolCallId: "parent_1",
        toolName: "read_file",
        status: "in_progress",
        startedAt: t0,
        inputEntryId: "ent_hist_a_in",
        completeness: "unknown",
      };
      // Conflicting second terminal state -> must yield OBJECT_INVARIANT_CONFLICT and stay out of history.
      const conflictingTerminal: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_hist_a",
        turnId: "trn_hist_a1",
        parentToolCallId: "parent_1",
        toolName: "read_file",
        status: "failed",
        startedAt: t0,
        endedAt: t2,
        durationMs: 5000,
        completeness: "partial_interrupted",
      };
      // Same toolCallId "call_1" in session B -> completely isolated.
      const sesBCall: ToolCall = {
        toolCallId: "call_1",
        sessionId: "ses_hist_b",
        turnId: "trn_hist_b1",
        toolName: "write_file",
        status: "failed",
        startedAt: t0,
        endedAt: t1,
        durationMs: 2000,
        inputEntryId: "ent_hist_b_in",
        completeness: "partial_interrupted",
      };

      const entries: TranscriptRecord[] = [
        {
          entryId: "ent_hist_a_in",
          sessionId: "ses_hist_a",
          sequence: 1,
          turnId: "trn_hist_a1",
          observedAt: t0,
          source: "harness",
          kind: "tool_call",
          toolCallId: "call_1",
          parentToolCallId: "parent_1",
          role: "standalone",
          byteLength: 10,
          completeness: "complete",
          contentText: "a-input-ok",
        },
        {
          entryId: "ent_hist_a_out",
          sessionId: "ses_hist_a",
          sequence: 2,
          turnId: "trn_hist_a1",
          observedAt: t2,
          source: "harness",
          kind: "tool_call",
          toolCallId: "call_1",
          parentToolCallId: "parent_1",
          role: "final",
          byteLength: 11,
          completeness: "complete",
          contentText: "a-output-ok",
        },
        {
          entryId: "ent_hist_b_in",
          sessionId: "ses_hist_b",
          sequence: 1,
          turnId: "trn_hist_b1",
          observedAt: t0,
          source: "harness",
          kind: "tool_call",
          toolCallId: "call_1",
          role: "standalone",
          byteLength: 10,
          completeness: "complete",
          contentText: "b-input-ok",
        },
      ];

      const makeToolFact = (
        factId: string,
        observedAt: string,
        toolCall: ToolCall,
      ): ArchiveFact => {
        const base = {
          factId,
          factType: "tool_call_observation" as const,
          nodeId: "node-tools-test",
          observedAt,
          subject: {
            sessionId: toolCall.sessionId,
            turnId: toolCall.turnId,
            toolCallId: toolCall.toolCallId,
          },
          payload: toolCall,
        };
        return {
          ...base,
          contentSha256: computeArchiveFactContentSha256(base),
        };
      };

      const firstIngest = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            sessions: [{ session: sesA }, { session: sesB }],
            turns: [{ turn: trnA1 }, { turn: trnA2 }, { turn: trnB1 }],
            transcriptEntries: entries.map((entry) => ({ entry })),
            extraFacts: [
              makeToolFact("fct_hist_parent_0000000001", t2, parentCallA),
              makeToolFact("fct_hist_a_done_0000000001", t2, completedFirst),
              makeToolFact("fct_hist_b_fail_0000000001", t1, sesBCall),
            ],
          }),
        ),
      });
      assert.equal(firstIngest.status, 200);

      // Second batch delivers late started + middle in_progress (+08:00 offset) + conflicting failed terminal.
      const secondIngest = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            extraFacts: [
              makeToolFact("fct_hist_a_start_000000001", t0, startedLate),
              makeToolFact(
                "fct_hist_a_mid_00000000001",
                "2026-12-16T11:00:02.000+08:00",
                inProgressMiddle,
              ),
              makeToolFact(
                "fct_hist_a_conflict_000001",
                "2026-12-16T03:00:06.000Z",
                conflictingTerminal,
              ),
            ],
          }),
        ),
      });
      assert.equal(secondIngest.status, 409);
      const secondAck = (await secondIngest.json()) as {
        readonly acked: readonly { readonly factId: string }[];
        readonly conflicts: readonly {
          readonly factId: string;
          readonly reason: string;
        }[];
      };
      assert.deepStrictEqual(
        secondAck.acked.map((item) => item.factId).toSorted(),
        ["fct_hist_a_mid_00000000001", "fct_hist_a_start_000000001"],
      );
      assert.deepStrictEqual(
        secondAck.conflicts.map((c) => [c.factId, c.reason]),
        [["fct_hist_a_conflict_000001", "OBJECT_INVARIANT_CONFLICT"]],
      );

      // Tool detail retains completed state while backfilling parentToolCallId and inputEntryId.
      const detailARes = await hub.app.request(
        "/api/v2/sessions/ses_hist_a/tool?toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(detailARes.status, 200);
      const detailA = toolCallDetailResponseSchema.parse(
        await detailARes.json(),
      );
      assert.equal(detailA.observationsCount, 3);
      assert.equal(detailA.result.status, "completed");
      assert.equal(detailA.result.endedAt, t2);
      assert.equal(detailA.result.durationMs, 5000);
      assert.equal(detailA.toolCall.parentToolCallId, "parent_1");
      assert.equal(detailA.input.state, "present");
      assert.equal(detailA.input.contentText, "a-input-ok");
      assert.equal(detailA.output.state, "present");
      assert.equal(detailA.output.contentText, "a-output-ok");

      // Parent's childToolCallIds updated strictly within session A.
      const parentDetailRes = await hub.app.request(
        "/api/v2/sessions/ses_hist_a/tool?toolCallId=parent_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(parentDetailRes.status, 200);
      const parentDetail = (await parentDetailRes.json()) as {
        readonly toolCall: { readonly childToolCallIds: string[] };
      };
      assert.deepStrictEqual(parentDetail.toolCall.childToolCallIds, [
        "call_1",
      ]);

      // Paginate session-scoped tool_call_observation events in (observed_at_ms ASC, fact_id ASC) order.
      const histP1Res = await hub.app.request(
        "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=call_1&limit=2",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(histP1Res.status, 200);
      assert.equal(
        histP1Res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const histP1 = hubExecutionEventsPageResponseSchema.parse(
        await histP1Res.json(),
      );
      assert.deepStrictEqual(
        histP1.items.map((item) => [
          item.factId,
          item.sessionId,
          item.toolCallId,
          item.payload.status,
        ]),
        [
          ["fct_hist_a_start_000000001", "ses_hist_a", "call_1", "started"],
          ["fct_hist_a_mid_00000000001", "ses_hist_a", "call_1", "in_progress"],
        ],
      );
      assert.ok(histP1.nextCursor !== undefined);

      const histP2Res = await hub.app.request(
        `/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=call_1&limit=2&cursor=${encodeURIComponent(histP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(histP2Res.status, 200);
      const histP2 = hubExecutionEventsPageResponseSchema.parse(
        await histP2Res.json(),
      );
      assert.deepStrictEqual(
        histP2.items.map((item) => [item.factId, item.payload.status]),
        [["fct_hist_a_done_0000000001", "completed"]],
      );
      assert.equal(histP2.nextCursor, undefined);

      // Session B same toolCallId history is strictly isolated.
      const histBRes = await hub.app.request(
        "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_b&toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(histBRes.status, 200);
      const histB = hubExecutionEventsPageResponseSchema.parse(
        await histBRes.json(),
      );
      assert.deepStrictEqual(
        histB.items.map((item) => [
          item.factId,
          item.sessionId,
          item.toolCallId,
          item.payload.status,
        ]),
        [["fct_hist_b_fail_0000000001", "ses_hist_b", "call_1", "failed"]],
      );

      // Filtering by turnId works; mismatched turn returns empty list while detail endpoint stays 409; cross-filter cursors return 400.
      const histTurnRes = await hub.app.request(
        "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&turnId=trn_hist_a1&toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(histTurnRes.status, 200);
      assert.equal(
        hubExecutionEventsPageResponseSchema.parse(await histTurnRes.json())
          .items[0]?.turnId,
        "trn_hist_a1",
      );

      const mismatchFilterRes = await hub.app.request(
        "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&turnId=trn_hist_a2&toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(mismatchFilterRes.status, 200);
      assert.deepStrictEqual(
        hubExecutionEventsPageResponseSchema.parse(
          await mismatchFilterRes.json(),
        ),
        { items: [] },
      );

      const mismatchDetailRes = await hub.app.request(
        "/api/v2/turns/trn_hist_a2/tool?toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(mismatchDetailRes.status, 409);
      assert.equal(
        ((await mismatchDetailRes.json()) as { readonly code: string }).code,
        "TOOL_CALL_TURN_MISMATCH",
      );

      for (const badPath of [
        `/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_b&toolCallId=call_1&cursor=${encodeURIComponent(histP1.nextCursor)}`,
        `/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=parent_1&cursor=${encodeURIComponent(histP1.nextCursor)}`,
        `/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&turnId=trn_hist_a1&toolCallId=call_1&cursor=${encodeURIComponent(histP1.nextCursor)}`,
      ]) {
        const badRes = await hub.app.request(badPath, {
          headers: authHeaders(READ_TOKEN),
        });
        assert.equal(badRes.status, 400, `Expected 400 for ${badPath}`);
      }

      // Missing toolCallId filter without sessionId fails 400; valid no-match returns 200 empty list.
      assert.equal(
        (
          await hub.app.request("/api/v2/execution-events?toolCallId=call_1", {
            headers: authHeaders(READ_TOKEN),
          })
        ).status,
        400,
      );
      assert.deepStrictEqual(
        hubExecutionEventsPageResponseSchema.parse(
          await (
            await hub.app.request(
              "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=missing_call",
              { headers: authHeaders(READ_TOKEN) },
            )
          ).json(),
        ),
        { items: [] },
      );
      assert.equal(
        (
          await hub.app.request(
            "/api/v2/sessions/ses_hist_a/tool?toolCallId=missing_call",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).status,
        404,
      );

      // Auth guards: missing token -> 401, ingest token -> 403.
      assert.equal(
        (
          await hub.app.request(
            "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=call_1",
          )
        ).status,
        401,
      );
      assert.equal(
        (
          await hub.app.request(
            "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=call_1",
            { headers: authHeaders(INGEST_TOKEN) },
          )
        ).status,
        403,
      );

      // Repeated read-only queries must never append facts or observations.
      const beforeDiag = hub.storage.getDiagnostics();
      const beforeObs = (await (
        await hub.app.request(
          "/api/v2/sessions/ses_hist_a/tool?toolCallId=call_1",
          { headers: authHeaders(READ_TOKEN) },
        )
      ).json()) as { readonly observationsCount?: number };
      assert.equal(beforeObs.observationsCount, 3);
      await hub.app.request(
        "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_hist_a&toolCallId=call_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      const afterDiag = hub.storage.getDiagnostics();
      assert.equal(
        afterDiag.storage.transcriptEntriesCount,
        beforeDiag.storage.transcriptEntriesCount,
      );
      assert.equal(
        afterDiag.storage.sessionsCount,
        beforeDiag.storage.sessionsCount,
      );
    } finally {
      hub.cleanup();
    }
  });

  void it("keeps monotonic rank ordering for unknown/in_progress/started, rejects late parentToolCallId mismatch, and enforces node ownership via tool_call_observations", async () => {
    const hub = makeTempHub();
    try {
      const t0 = "2026-12-16T04:00:00.000Z";
      const t1 = "2026-12-16T04:00:01.000Z";
      const t2 = "2026-12-16T04:00:02.000Z";
      const t3 = "2026-12-16T04:00:03.000Z";
      const makeToolFact = (
        nodeId: string,
        factId: string,
        observedAt: string,
        toolCall: ToolCall,
      ): ArchiveFact => {
        const base = {
          factId,
          factType: "tool_call_observation" as const,
          nodeId,
          observedAt,
          subject: {
            sessionId: toolCall.sessionId,
            turnId: toolCall.turnId,
            toolCallId: toolCall.toolCallId,
          },
          payload: toolCall,
        };
        return {
          ...base,
          contentSha256: computeArchiveFactContentSha256(base),
        };
      };

      const ses = makeSession("ses_mono_1", t0);
      const trn = makeTurn("ses_mono_1", "trn_mono_1", 1, t0);
      const entryIn: TranscriptRecord = {
        entryId: "ent_mono_in",
        sessionId: "ses_mono_1",
        sequence: 1,
        turnId: "trn_mono_1",
        observedAt: t0,
        source: "harness",
        kind: "tool_call",
        toolCallId: "call_mono",
        role: "standalone",
        byteLength: 2,
        completeness: "complete",
        contentText: "in",
      };

      // First batch sends tool_call_observation BEFORE session_state: unknown (rank 3) arrives first.
      const res1 = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            extraFacts: [
              makeToolFact("node-tools-test", "fct_mono_unk_00000000001", t2, {
                toolCallId: "call_mono",
                sessionId: "ses_mono_1",
                turnId: "trn_mono_1",
                toolName: "exec",
                status: "unknown",
                startedAt: t0,
                completeness: "unknown",
              }),
            ],
          }),
        ),
      });
      assert.equal(res1.status, 200);

      // Different node claiming same sessionId via tool_call_observation -> NODE_OWNERSHIP_CONFLICT.
      const foreignRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-foreign",
          sentAt: t3,
          blobs: [],
          facts: [
            makeToolFact("node-foreign", "fct_mono_foreign_0000001", t3, {
              toolCallId: "call_other",
              sessionId: "ses_mono_1",
              turnId: "trn_mono_1",
              toolName: "exec",
              status: "started",
              startedAt: t0,
              completeness: "unknown",
            }),
          ],
        }),
      });
      assert.equal(foreignRes.status, 409);
      const foreignAck = (await foreignRes.json()) as {
        readonly conflicts: readonly { readonly reason: string }[];
      };
      assert.equal(foreignAck.conflicts[0]?.reason, "NODE_OWNERSHIP_CONFLICT");

      // Late started (rank 1) + in_progress (rank 2) keep status=unknown while backfilling inputEntryId & parentToolCallId.
      const res2 = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            sessions: [{ session: ses }],
            turns: [{ turn: trn }],
            transcriptEntries: [{ entry: entryIn }],
            extraFacts: [
              makeToolFact("node-tools-test", "fct_mono_start_000000001", t0, {
                toolCallId: "call_mono",
                sessionId: "ses_mono_1",
                turnId: "trn_mono_1",
                parentToolCallId: "parent_locked",
                toolName: "exec",
                status: "started",
                startedAt: t0,
                inputEntryId: "ent_mono_in",
                completeness: "unknown",
              }),
              makeToolFact("node-tools-test", "fct_mono_prog_0000000001", t1, {
                toolCallId: "call_mono",
                sessionId: "ses_mono_1",
                turnId: "trn_mono_1",
                toolName: "exec",
                status: "in_progress",
                startedAt: t0,
                completeness: "unknown",
              }),
            ],
          }),
        ),
      });
      assert.equal(res2.status, 200);

      const midDet = toolCallDetailResponseSchema.parse(
        await (
          await hub.app.request(
            "/api/v2/sessions/ses_mono_1/tool?toolCallId=call_mono",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).json(),
      );
      assert.equal(midDet.result.status, "unknown");
      assert.equal(midDet.toolCall.parentToolCallId, "parent_locked");
      assert.equal(midDet.input.entryId, "ent_mono_in");
      assert.equal(midDet.observationsCount, 3);

      // Completed (rank 4) advances status, while conflicting parentToolCallId is rejected.
      const res3 = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            extraFacts: [
              makeToolFact("node-tools-test", "fct_mono_done_0000000001", t3, {
                toolCallId: "call_mono",
                sessionId: "ses_mono_1",
                turnId: "trn_mono_1",
                toolName: "exec",
                status: "completed",
                startedAt: t0,
                endedAt: t3,
                durationMs: 3000,
                completeness: "complete",
              }),
              makeToolFact("node-tools-test", "fct_mono_bad_parent_0001", t0, {
                toolCallId: "call_mono",
                sessionId: "ses_mono_1",
                turnId: "trn_mono_1",
                parentToolCallId: "parent_other",
                toolName: "exec",
                status: "started",
                startedAt: t0,
                completeness: "unknown",
              }),
            ],
          }),
        ),
      });
      assert.equal(res3.status, 409);
      const res3Ack = (await res3.json()) as {
        readonly acked: readonly { readonly factId: string }[];
        readonly conflicts: readonly {
          readonly factId: string;
          readonly reason: string;
        }[];
      };
      assert.deepStrictEqual(
        res3Ack.acked.map((item) => item.factId),
        ["fct_mono_done_0000000001"],
      );
      assert.deepStrictEqual(
        res3Ack.conflicts.map((item) => [item.factId, item.reason]),
        [["fct_mono_bad_parent_0001", "OBJECT_INVARIANT_CONFLICT"]],
      );

      const finalHist = hubExecutionEventsPageResponseSchema.parse(
        await (
          await hub.app.request(
            "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_mono_1&toolCallId=call_mono",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).json(),
      );
      assert.deepStrictEqual(
        finalHist.items.map((item) => item.payload.status),
        ["started", "in_progress", "unknown", "completed"],
      );
    } finally {
      hub.cleanup();
    }
  });
});
