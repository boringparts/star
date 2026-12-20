import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalSha256,
  archiveExportRecordSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  type AgentSession,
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

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

const INGEST_TOKEN = "ingest-secret-token";
const READ_TOKEN = "read-secret-token";

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-tx-test",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "codex", model: "gpt-5.3-codex" },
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
    requestedTarget: { harness: "codex", model: "gpt-5.3-codex" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

function makeBatch(overrides: Partial<TestBatchInput>): HubIngestBatchRequest {
  return buildTestBatch({
    nodeId: "node-tx-test",
    sentAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  });
}

function makeTempHub() {
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-tx-"));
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

void describe("Hub API transcript pagination routes", () => {
  void it("paginates >50 entries across turns, preserves deltas/equivalence/gaps/tools/attachments, matches export JSONL, and rejects invalid/cross-scope cursors", async () => {
    const hub = makeTempHub();
    try {
      const now = "2026-12-16T02:00:00.000Z";
      const session = makeSession("ses_tx_page_1", now);
      const turn1 = makeTurn("ses_tx_page_1", "trn_tx_page_1", 1, now);
      const turn2 = makeTurn("ses_tx_page_1", "trn_tx_page_2", 2, now);
      const emptySession = makeSession("ses_tx_empty", now);
      const emptyTurn = makeTurn("ses_tx_empty", "trn_tx_empty", 1, now);

      const attBytes = Buffer.from("HUB_ATTACHMENT_BYTES", "utf8");
      const attSha = sha256Hex(attBytes);
      const attBlobHash = attSha;
      const text1 = "Hello ";
      const text2 = "world!";
      const finalText = "Hello world!";
      const blobMap = new Map<string, string>();
      const registerBlob = (content: string): string => {
        const hash = sha256Hex(Buffer.from(content, "utf8"));
        blobMap.set(hash, content);
        return hash;
      };

      const entries: TranscriptRecord[] = [];
      // Build 58 entries across turn1 (interleaved sequences), turn2 (including sequence jumps), and session-level gap.
      for (let seq = 1; seq <= 58; seq += 1) {
        if (seq === 1) {
          const content = text1;
          entries.push({
            entryId: "ent_001",
            sessionId: "ses_tx_page_1",
            sequence: seq,
            turnId: "trn_tx_page_1",
            observedAt: now,
            source: "harness",
            harness: "codex",
            harnessVersion: "0.177.0",
            kind: "assistant_message",
            nativeType: "agent_message_delta",
            nativeItemId: "msg_eq_1",
            role: "delta",
            contentBlobHash: registerBlob(content),
            byteLength: Buffer.byteLength(content, "utf8"),
            completeness: "unknown",
            contentText: content,
            nativePayload: { seq, chunk: 1 },
          });
          continue;
        }
        if (seq === 2) {
          const content = text2;
          entries.push({
            entryId: "ent_002",
            sessionId: "ses_tx_page_1",
            sequence: seq,
            turnId: "trn_tx_page_1",
            observedAt: now,
            source: "harness",
            harness: "codex",
            harnessVersion: "0.177.0",
            kind: "assistant_message",
            nativeType: "agent_message_delta",
            nativeItemId: "msg_eq_1",
            role: "delta",
            contentBlobHash: registerBlob(content),
            byteLength: Buffer.byteLength(content, "utf8"),
            completeness: "unknown",
            contentText: content,
            nativePayload: { seq, chunk: 2 },
          });
          continue;
        }
        if (seq === 3) {
          const content = finalText;
          entries.push({
            entryId: "ent_003",
            sessionId: "ses_tx_page_1",
            sequence: seq,
            turnId: "trn_tx_page_1",
            observedAt: now,
            source: "harness",
            harness: "codex",
            harnessVersion: "0.177.0",
            kind: "assistant_message",
            nativeType: "agent_message",
            nativeItemId: "msg_eq_1",
            role: "final",
            contentBlobHash: registerBlob(content),
            replacesEquivalentEntryIds: ["ent_001", "ent_002"],
            byteLength: Buffer.byteLength(content, "utf8"),
            completeness: "complete",
            contentText: content,
            nativePayload: { seq, final: true },
          });
          continue;
        }
        if (seq === 4) {
          entries.push({
            entryId: "ent_004",
            sessionId: "ses_tx_page_1",
            sequence: seq,
            turnId: "trn_tx_page_1",
            observedAt: now,
            source: "harness",
            kind: "attachment",
            toolCallId: "tc_page_1",
            role: "standalone",
            byteLength: attBytes.byteLength,
            completeness: "complete",
            attachment: {
              attachmentId: "att_tx_1",
              delivery: "inline_bytes",
              mediaType: "text/plain",
              originalName: "artifact.txt",
              byteLength: attBytes.byteLength,
              sha256: attSha,
            },
          });
          continue;
        }
        if (seq === 11 || seq === 13 || seq >= 55) {
          // Turn 2 has interleaved sequences (11, 13, 55..58) plus delta-only interrupted entry and explicit gap.
          if (seq === 56) {
            entries.push({
              entryId: "ent_056",
              sessionId: "ses_tx_page_1",
              sequence: seq,
              turnId: "trn_tx_page_2",
              observedAt: now,
              source: "harness",
              kind: "assistant_message",
              nativeItemId: "msg_interrupted",
              role: "delta",
              contentBlobHash: registerBlob("partial before interrupt"),
              byteLength: Buffer.byteLength("partial before interrupt", "utf8"),
              completeness: "partial_interrupted",
              contentText: "partial before interrupt",
            });
            continue;
          }
          if (seq === 57) {
            entries.push({
              entryId: "ent_057",
              sessionId: "ses_tx_page_1",
              sequence: seq,
              turnId: "trn_tx_page_2",
              observedAt: now,
              source: "star",
              kind: "gap",
              role: "gap",
              byteLength: 0,
              omittedBytes: 128,
              completeness: "missing_gap",
              summary: "Turn 2 stream gap before settlement",
            });
            continue;
          }
          const content = `turn2-entry-${String(seq)}`;
          entries.push({
            entryId: `ent_${String(seq).padStart(3, "0")}`,
            sessionId: "ses_tx_page_1",
            sequence: seq,
            turnId: "trn_tx_page_2",
            observedAt: now,
            source: "harness",
            kind: "thought",
            role: "standalone",
            contentBlobHash: registerBlob(content),
            byteLength: Buffer.byteLength(content, "utf8"),
            completeness: "complete",
            contentText: content,
          });
          continue;
        }
        if (seq === 52) {
          // Session-level gap without turnId.
          entries.push({
            entryId: "ent_052",
            sessionId: "ses_tx_page_1",
            sequence: seq,
            observedAt: now,
            source: "star",
            kind: "gap",
            role: "gap",
            byteLength: 0,
            completeness: "missing_gap",
            summary: "Session-level observation gap",
          });
          continue;
        }
        const content = `turn1-entry-${String(seq)}`;
        entries.push({
          entryId: `ent_${String(seq).padStart(3, "0")}`,
          sessionId: "ses_tx_page_1",
          sequence: seq,
          turnId: "trn_tx_page_1",
          observedAt: now,
          source: "harness",
          kind: "thought",
          role: "standalone",
          contentBlobHash: registerBlob(content),
          byteLength: Buffer.byteLength(content, "utf8"),
          completeness: "complete",
          contentText: content,
        });
      }

      const toolCalls: ToolCall[] = [
        {
          toolCallId: "tc_page_1",
          sessionId: "ses_tx_page_1",
          turnId: "trn_tx_page_1",
          toolName: "read_file",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationMs: 5,
          inputEntryId: "ent_004",
          completeness: "complete",
        },
        {
          toolCallId: "tc_page_2",
          sessionId: "ses_tx_page_1",
          turnId: "trn_tx_page_1",
          toolName: "write_file",
          status: "completed",
          startedAt: "2026-12-16T02:00:01.000Z",
          endedAt: "2026-12-16T02:00:01.000Z",
          durationMs: 3,
          completeness: "complete",
        },
      ];

      const blobs = [...blobMap.entries()].map(([blobHash, content]) => ({
        blobHash,
        byteLength: Buffer.byteLength(content, "utf8"),
        encoding: "base64" as const,
        contentBase64: Buffer.from(content, "utf8").toString("base64"),
      }));
      blobs.push({
        blobHash: attBlobHash,
        byteLength: attBytes.byteLength,
        encoding: "base64" as const,
        contentBase64: attBytes.toString("base64"),
      });

      const ingestRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          makeBatch({
            blobs,
            attachments: [
              {
                attachmentId: "att_tx_1",
                sessionId: "ses_tx_page_1",
                turnId: "trn_tx_page_1",
                delivery: "inline_bytes",
                mediaType: "text/plain",
                originalName: "artifact.txt",
                byteLength: attBytes.byteLength,
                sha256: attSha,
                blobHash: attBlobHash,
              },
            ],
            sessions: [
              { factHash: canonicalSha256(session), session },
              {
                factHash: canonicalSha256(emptySession),
                session: emptySession,
              },
            ],
            turns: [
              { factHash: canonicalSha256(turn1), turn: turn1 },
              { factHash: canonicalSha256(turn2), turn: turn2 },
              { factHash: canonicalSha256(emptyTurn), turn: emptyTurn },
            ],
            toolCalls: toolCalls.map((toolCall) => ({
              factHash: canonicalSha256(toolCall),
              toolCall,
            })),
            transcriptEntries: entries.map((entry) => ({
              factHash: canonicalSha256(entry),
              entry,
            })),
          }),
        ),
      });
      assert.equal(ingestRes.status, 200);

      // Auth checks on new transcript routes.
      assert.equal(
        (await hub.app.request("/api/v2/sessions/ses_tx_page_1/transcript"))
          .status,
        401,
      );
      assert.equal(
        (
          await hub.app.request("/api/v2/turns/trn_tx_page_1/transcript", {
            headers: authHeaders(INGEST_TOKEN),
          })
        ).status,
        403,
      );

      // Empty session & empty turn return empty items and no nextCursor.
      const emptySessionRes = await hub.app.request(
        "/api/v2/sessions/ses_tx_empty/transcript",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(emptySessionRes.status, 200);
      const emptySessionBody = transcriptPageResponseSchema.parse(
        await emptySessionRes.json(),
      );
      assert.deepStrictEqual(emptySessionBody, {
        sessionId: "ses_tx_empty",
        items: [],
      });
      const emptyTurnRes = await hub.app.request(
        "/api/v2/turns/trn_tx_empty/transcript",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(emptyTurnRes.status, 200);
      assert.deepStrictEqual(
        transcriptPageResponseSchema.parse(await emptyTurnRes.json()),
        {
          sessionId: "ses_tx_empty",
          turnId: "trn_tx_empty",
          items: [],
        },
      );

      // Default limit 50 -> page 1 has 50 entries, page 2 has remaining 8.
      const p1Res = await hub.app.request(
        "/api/v2/sessions/ses_tx_page_1/transcript",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(p1Res.status, 200);
      const p1Raw = (await p1Res.json()) as Record<string, unknown>;
      for (const forbiddenKey of [
        "turns",
        "toolCalls",
        "milestones",
        "usageLedger",
        "uniqueBlobCount",
        "totalBlobBytes",
      ]) {
        assert.equal(
          forbiddenKey in p1Raw,
          false,
          `Unexpected ${forbiddenKey}`,
        );
      }
      const p1 = transcriptPageResponseSchema.parse(p1Raw);
      assert.equal(p1.items.length, 50);
      assert.ok(p1.nextCursor !== undefined);
      for (const item of p1.items) {
        assert.equal("contentText" in item, false);
        assert.equal("nativePayload" in item, false);
      }

      const p2Res = await hub.app.request(
        `/api/v2/sessions/ses_tx_page_1/transcript?cursor=${encodeURIComponent(p1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(p2Res.status, 200);
      const p2 = transcriptPageResponseSchema.parse(await p2Res.json());
      assert.equal(p2.items.length, 8);
      assert.equal(p2.nextCursor, undefined);

      const allPagedItems = [...p1.items, ...p2.items];
      assert.deepStrictEqual(
        allPagedItems.map((i) => i.sequence),
        Array.from({ length: 58 }, (_, idx) => idx + 1),
      );
      // Deltas + final equivalence preserved verbatim in sequence order.
      assert.equal(allPagedItems[0]?.role, "delta");
      assert.equal(allPagedItems[1]?.role, "delta");
      assert.equal(allPagedItems[2]?.role, "final");
      assert.deepStrictEqual(allPagedItems[2]?.replacesEquivalentEntryIds, [
        "ent_001",
        "ent_002",
      ]);
      // Session-level gap, interrupted partial delta, and turn2 gap preserved.
      assert.equal(allPagedItems[51]?.kind, "gap");
      assert.equal(allPagedItems[51]?.turnId, undefined);
      assert.equal(allPagedItems[55]?.completeness, "partial_interrupted");
      assert.equal(allPagedItems[56]?.kind, "gap");
      assert.equal(allPagedItems[56]?.omittedBytes, 128);

      // Turn 2 query preserves non-contiguous sequence jumps [11, 13, 55, 56, 57, 58] without inventing gaps.
      const t2P1Res = await hub.app.request(
        "/api/v2/turns/trn_tx_page_2/transcript?limit=3",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(t2P1Res.status, 200);
      const t2P1 = transcriptPageResponseSchema.parse(await t2P1Res.json());
      assert.deepStrictEqual(
        t2P1.items.map((i) => i.sequence),
        [11, 13, 55],
      );
      assert.ok(t2P1.nextCursor !== undefined);
      const t2P2Res = await hub.app.request(
        `/api/v2/turns/trn_tx_page_2/transcript?limit=3&cursor=${encodeURIComponent(t2P1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(t2P2Res.status, 200);
      const t2P2 = transcriptPageResponseSchema.parse(await t2P2Res.json());
      assert.deepStrictEqual(
        t2P2.items.map((i) => i.sequence),
        [56, 57, 58],
      );
      assert.equal(t2P2.nextCursor, undefined);

      // Export JSONL parity check: paged entries match exported transcript entries 1:1.
      const exportRes = await hub.app.request(
        "/api/v2/export/execution?sessionId=ses_tx_page_1",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(exportRes.status, 200);
      const exportedRecords = (await exportRes.text())
        .trim()
        .split("\n")
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
        .filter((r) => r.recordType === "transcript_entry")
        .toSorted((left, right) => left.sequence - right.sequence);
      assert.deepStrictEqual(
        exportedRecords.map((r) => ({
          entryId: r.entryId,
          sequence: r.sequence,
          turnId: r.turnId,
          kind: r.kind,
          role: r.role,
          completeness: r.completeness,
          replacesEquivalentEntryIds: r.replacesEquivalentEntryIds,
        })),
        allPagedItems.map((i) => ({
          entryId: i.entryId,
          sequence: i.sequence,
          turnId: i.turnId,
          kind: i.kind,
          role: i.role,
          completeness: i.completeness,
          replacesEquivalentEntryIds: i.replacesEquivalentEntryIds,
        })),
      );

      // Drill-down to entry & attachment works from paged item IDs.
      const finalEntryRes = await hub.app.request(
        `/api/v2/transcript-entries/${allPagedItems[2].entryId}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(finalEntryRes.status, 200);
      const finalEntry = transcriptRecordSchema.parse(
        await finalEntryRes.json(),
      );
      assert.equal(finalEntry.contentText, finalText);

      // Existence checked before cursor validation: missing session/turn with bad cursor => 404.
      assert.equal(
        (
          await hub.app.request(
            "/api/v2/sessions/ses_missing_404/transcript?cursor=not-valid!!!",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).status,
        404,
      );
      assert.equal(
        (
          await hub.app.request(
            "/api/v2/turns/trn_missing_404/transcript?cursor=not-valid!!!",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).status,
        404,
      );

      // Cross-scope, cross-session, cross-turn, non-canonical, and tools cursors => 400 VALIDATION_ERROR.
      const toolsPage = (await (
        await hub.app.request("/api/v2/sessions/ses_tx_page_1/tools?limit=1", {
          headers: authHeaders(READ_TOKEN),
        })
      ).json()) as { readonly nextCursor?: string };
      assert.ok(toolsPage.nextCursor !== undefined);
      const nonCanonicalCursor = `${p1.nextCursor}=`;
      for (const badReq of [
        `/api/v2/sessions/ses_tx_page_1/transcript?cursor=${encodeURIComponent(nonCanonicalCursor)}`,
        "/api/v2/sessions/ses_tx_page_1/transcript?cursor=invalid-cursor",
        `/api/v2/sessions/ses_tx_page_1/transcript?cursor=${encodeURIComponent(toolsPage.nextCursor)}`,
        `/api/v2/sessions/ses_tx_empty/transcript?cursor=${encodeURIComponent(p1.nextCursor)}`,
        `/api/v2/turns/trn_tx_page_2/transcript?cursor=${encodeURIComponent(p1.nextCursor)}`,
        `/api/v2/sessions/ses_tx_page_1/transcript?cursor=${encodeURIComponent(t2P1.nextCursor)}`,
        `/api/v2/turns/trn_tx_empty/transcript?cursor=${encodeURIComponent(t2P1.nextCursor)}`,
        "/api/v2/sessions/ses_tx_page_1/transcript?limit=1001",
        "/api/v2/turns/trn_tx_page_2/transcript?limit=0",
      ]) {
        const res = await hub.app.request(badReq, {
          headers: authHeaders(READ_TOKEN),
        });
        assert.equal(res.status, 400, `Expected 400 for ${badReq}`);
        const errBody = (await res.json()) as { readonly code?: string };
        assert.equal(errBody.code, "VALIDATION_ERROR");
      }
    } finally {
      hub.cleanup();
    }
  });

  void it("preserves byte-identical independent entries, ticket text verbatim, inline vs reference/mention boundaries, and keeps reads side-effect free", async () => {
    const hub = makeTempHub();
    try {
      const t0 = "2026-12-16T05:00:00.000Z";
      const t1 = "2026-12-16T05:00:01.000Z";
      const t2 = "2026-12-16T05:00:02.000Z";
      const session = makeSession("ses_tx_dup", t0);
      const turn = makeTurn("ses_tx_dup", "trn_tx_dup", 1, t0);

      const identicalBody = "IDENTICAL_TOOL_OUTPUT_BODY";
      const identicalHash = sha256Hex(Buffer.from(identicalBody, "utf8"));
      const ticketTextWithRefs =
        "Ticket 18 body:\nPath: /tmp/not-attached.md\nURL: https://example.invalid/doc\nCommit: 483ff368710af338f3cab1e2b88d15af926bc111";
      const ticketTextHash = sha256Hex(Buffer.from(ticketTextWithRefs, "utf8"));
      const attBytes = Buffer.from("REAL_INLINE_ATTACHMENT_BYTES", "utf8");
      const attHash = sha256Hex(attBytes);

      const entries: TranscriptRecord[] = [
        {
          entryId: "ent_dup_prompt",
          sessionId: "ses_tx_dup",
          sequence: 1,
          turnId: "trn_tx_dup",
          observedAt: t0,
          source: "star",
          kind: "user_prompt",
          role: "standalone",
          contentBlobHash: ticketTextHash,
          byteLength: Buffer.byteLength(ticketTextWithRefs, "utf8"),
          completeness: "complete",
          contentText: ticketTextWithRefs,
        },
        {
          entryId: "ent_dup_thought",
          sessionId: "ses_tx_dup",
          sequence: 2,
          turnId: "trn_tx_dup",
          observedAt: t0,
          source: "harness",
          kind: "thought_summary",
          role: "standalone",
          byteLength: 16,
          completeness: "complete",
          contentText: "checking ticket.",
        },
        {
          entryId: "ent_dup_call_1",
          sessionId: "ses_tx_dup",
          sequence: 3,
          turnId: "trn_tx_dup",
          observedAt: t1,
          source: "harness",
          kind: "tool_call",
          toolCallId: "read_1",
          role: "standalone",
          contentBlobHash: identicalHash,
          byteLength: Buffer.byteLength(identicalBody, "utf8"),
          completeness: "complete",
          contentText: identicalBody,
        },
        {
          entryId: "ent_dup_call_2",
          sessionId: "ses_tx_dup",
          sequence: 4,
          turnId: "trn_tx_dup",
          observedAt: t2,
          source: "harness",
          kind: "tool_call",
          toolCallId: "read_2",
          role: "standalone",
          contentBlobHash: identicalHash,
          byteLength: Buffer.byteLength(identicalBody, "utf8"),
          completeness: "complete",
          contentText: identicalBody,
        },
        {
          entryId: "ent_dup_ticket_output",
          sessionId: "ses_tx_dup",
          sequence: 5,
          turnId: "trn_tx_dup",
          observedAt: t2,
          source: "harness",
          kind: "tool_call",
          toolCallId: "read_ticket",
          role: "standalone",
          contentBlobHash: ticketTextHash,
          byteLength: Buffer.byteLength(ticketTextWithRefs, "utf8"),
          completeness: "complete",
          contentText: ticketTextWithRefs,
        },
        {
          entryId: "ent_dup_att",
          sessionId: "ses_tx_dup",
          sequence: 6,
          turnId: "trn_tx_dup",
          observedAt: t2,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: attBytes.byteLength,
          completeness: "complete",
          attachment: {
            attachmentId: "att_dup_inline",
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: "evidence.bin",
            byteLength: attBytes.byteLength,
            sha256: attHash,
          },
        },
        {
          entryId: "ent_dup_ext",
          sessionId: "ses_tx_dup",
          sequence: 7,
          turnId: "trn_tx_dup",
          observedAt: t2,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: 0,
          completeness: "complete",
          attachment: {
            attachmentId: "att_dup_ext",
            delivery: "external_reference",
            externalUri: "https://example.invalid/external.bin",
          },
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
            blobs: [
              {
                blobHash: identicalHash,
                byteLength: Buffer.byteLength(identicalBody, "utf8"),
                encoding: "base64",
                contentBase64: Buffer.from(identicalBody, "utf8").toString(
                  "base64",
                ),
              },
              {
                blobHash: ticketTextHash,
                byteLength: Buffer.byteLength(ticketTextWithRefs, "utf8"),
                encoding: "base64",
                contentBase64: Buffer.from(ticketTextWithRefs, "utf8").toString(
                  "base64",
                ),
              },
              {
                blobHash: attHash,
                byteLength: attBytes.byteLength,
                encoding: "base64",
                contentBase64: attBytes.toString("base64"),
              },
            ],
            attachments: [
              {
                attachmentId: "att_dup_inline",
                sessionId: "ses_tx_dup",
                turnId: "trn_tx_dup",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "evidence.bin",
                byteLength: attBytes.byteLength,
                sha256: attHash,
                blobHash: attHash,
              },
              {
                attachmentId: "att_dup_ext",
                sessionId: "ses_tx_dup",
                turnId: "trn_tx_dup",
                delivery: "external_reference",
                externalUri: "https://example.invalid/external.bin",
              },
            ],
            sessions: [{ session }],
            turns: [{ turn }],
            toolCalls: [
              {
                toolCall: {
                  toolCallId: "read_1",
                  sessionId: "ses_tx_dup",
                  turnId: "trn_tx_dup",
                  toolName: "read_file",
                  status: "completed",
                  startedAt: t1,
                  endedAt: t1,
                  outputEntryId: "ent_dup_call_1",
                  completeness: "complete",
                },
              },
              {
                toolCall: {
                  toolCallId: "read_2",
                  sessionId: "ses_tx_dup",
                  turnId: "trn_tx_dup",
                  toolName: "read_file",
                  status: "completed",
                  startedAt: t2,
                  endedAt: t2,
                  outputEntryId: "ent_dup_call_2",
                  completeness: "complete",
                },
              },
              {
                toolCall: {
                  toolCallId: "read_ticket",
                  sessionId: "ses_tx_dup",
                  turnId: "trn_tx_dup",
                  toolName: "read_file",
                  status: "completed",
                  startedAt: t2,
                  endedAt: t2,
                  outputEntryId: "ent_dup_ticket_output",
                  completeness: "complete",
                },
              },
            ],
            transcriptEntries: entries.map((entry) => ({ entry })),
          }),
        ),
      });
      assert.equal(ingestRes.status, 200);

      const beforeDiag = hub.storage.getDiagnostics();

      // Both byte-identical independent calls stay separate and retrievable.
      const page = transcriptPageResponseSchema.parse(
        await (
          await hub.app.request("/api/v2/turns/trn_tx_dup/transcript", {
            headers: authHeaders(READ_TOKEN),
          })
        ).json(),
      );
      assert.deepStrictEqual(
        page.items.map((item) => item.entryId),
        entries.map((entry) => entry.entryId),
      );
      // Only the 2 explicitly declared attachment entries carry attachment metadata; mentioned path/URL/commit hash do not.
      assert.deepStrictEqual(
        page.items
          .filter((item) => item.attachment !== undefined)
          .map((item) => item.attachment?.attachmentId),
        ["att_dup_inline", "att_dup_ext"],
      );

      for (const entryId of ["ent_dup_call_1", "ent_dup_call_2"]) {
        const rec = transcriptRecordSchema.parse(
          await (
            await hub.app.request(`/api/v2/transcript-entries/${entryId}`, {
              headers: authHeaders(READ_TOKEN),
            })
          ).json(),
        );
        assert.equal(rec.contentText, identicalBody);
      }

      // Ticket text returned by harness tool output is preserved verbatim.
      const ticketRec = transcriptRecordSchema.parse(
        await (
          await hub.app.request(
            "/api/v2/transcript-entries/ent_dup_ticket_output",
            { headers: authHeaders(READ_TOKEN) },
          )
        ).json(),
      );
      assert.equal(ticketRec.contentText, ticketTextWithRefs);

      // Inline attachment returns exact bytes + SHA-256; external reference returns 422.
      const attRes = await hub.app.request(
        "/api/v2/attachments/att_dup_inline",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(attRes.status, 200);
      assert.equal(attRes.headers.get("x-content-sha256"), attHash);
      assert.deepStrictEqual(Buffer.from(await attRes.arrayBuffer()), attBytes);

      const extRes = await hub.app.request("/api/v2/attachments/att_dup_ext", {
        headers: authHeaders(READ_TOKEN),
      });
      assert.equal(extRes.status, 422);

      // Repeated reads create no new history.
      const afterDiag = hub.storage.getDiagnostics();
      assert.equal(
        afterDiag.storage.transcriptEntriesCount,
        beforeDiag.storage.transcriptEntriesCount,
      );
      assert.equal(
        afterDiag.storage.attachmentBytes,
        beforeDiag.storage.attachmentBytes,
      );
    } finally {
      hub.cleanup();
    }
  });
});
