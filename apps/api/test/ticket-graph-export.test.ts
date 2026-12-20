import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  type AgentSession,
  type ArchiveExportRecord,
  type ArchiveFact,
  type QuotaSnapshot,
  type ToolCall,
  type UsageLedgerEntry,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import { makeArchiveFact } from "./support/archive-facts.ts";

const INGEST_TOKEN = "tok_ingest_tg_export";
const READ_TOKEN = "tok_read_tg_export";
const HUB_URL = "http://127.0.0.1:4392";

function sha256Hex(value: Uint8Array | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeBlob(content: Uint8Array | string) {
  const bytes = Buffer.isBuffer(content)
    ? content
    : typeof content === "string"
      ? Buffer.from(content, "utf8")
      : Buffer.from(content);
  return {
    blobHash: sha256Hex(bytes),
    byteLength: bytes.byteLength,
    encoding: "base64" as const,
    contentBase64: bytes.toString("base64"),
  };
}

function readHeaders(token = READ_TOKEN): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function ingestHeaders(token = INGEST_TOKEN): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

function makeSession(
  overrides: Partial<AgentSession> & {
    readonly sessionId: string;
    readonly nodeId: string;
    readonly lifecycle: AgentSession["lifecycle"];
    readonly updatedAt: string;
  },
): AgentSession {
  return {
    sessionId: overrides.sessionId,
    nodeId: overrides.nodeId,
    lifecycle: overrides.lifecycle,
    summaryStatus:
      overrides.lifecycle === "open"
        ? overrides.latestTurnStatus === "completed"
          ? "idle"
          : (overrides.latestTurnStatus ?? "created")
        : overrides.lifecycle,
    executionTarget: overrides.executionTarget ?? {
      harness: "codex",
      model: "gpt-5",
      effort: "medium",
    },
    effortSelection: overrides.effortSelection ?? "explicit",
    ...(overrides.observedTarget !== undefined
      ? { observedTarget: overrides.observedTarget }
      : {}),
    workspace: overrides.workspace ?? {
      mode: "worktree",
      requestedCwd: "/repo",
      effectiveCwd: "/wt-a",
      repoRoot: "/repo",
      worktreePath: "/wt-a",
      baseCommit: "1111111111111111111111111111111111111111",
      keepWorktree: false,
      worktreeRetained: true,
    },
    archiveMode: "hub",
    archiveHubUrl: HUB_URL,
    allowNestedDispatch: overrides.allowNestedDispatch ?? false,
    nativeContextRecoverable: overrides.nativeContextRecoverable ?? true,
    turnCount: overrides.turnCount ?? 1,
    ...(overrides.latestTurnId !== undefined
      ? { latestTurnId: overrides.latestTurnId }
      : {}),
    ...(overrides.latestTurnStatus !== undefined
      ? { latestTurnStatus: overrides.latestTurnStatus }
      : {}),
    ...(overrides.dispatchOrigin !== undefined
      ? { dispatchOrigin: overrides.dispatchOrigin }
      : {}),
    createdAt: overrides.createdAt ?? "2026-12-20T01:00:00.000Z",
    updatedAt: overrides.updatedAt,
    ...(overrides.closedAt !== undefined
      ? { closedAt: overrides.closedAt }
      : {}),
  };
}

function parseArchiveNdjson(body: string): ArchiveExportRecord[] {
  const trimmed = body.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed
    .split("\n")
    .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
}

void describe("GET /api/v2/export/tickets?includeWriteTurns=true", () => {
  void it("enforces auth, protocol header, query validation, 404 (including removed route), keeps multi-replica/gap/no-origin history, excludes non-write turns strictly, and deduplicates 1-turn-writes-4-tickets evidence", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-tg-export-"));
    const storage = new HubStorage({ dbPath: path.join(dir, "hub-v2.sqlite") });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const graphA = "tg_aaaaaaaaaaaaaaaaaaaaaaaa";
    const graphB = "tg_bbbbbbbbbbbbbbbbbbbbbbbb";

    // Auth, query validation, removed route, and unknown graph checks.
    const unauth = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphA}&includeWriteTurns=true`,
    );
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );

    const forbidden = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphA}&includeWriteTurns=true`,
      { headers: readHeaders(INGEST_TOKEN) },
    );
    assert.equal(forbidden.status, 403);
    assert.equal(
      forbidden.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );

    for (const badQuery of [
      "includeWriteTurns=true",
      `ticketGraphId=${graphA}&nodeId=node-a&includeWriteTurns=true`,
      `ticketGraphId=${graphA}&from=2026-12-20T00:00:00Z&includeWriteTurns=true`,
      `ticketGraphId=${graphA}&to=2026-12-20T01:00:00Z&includeWriteTurns=true`,
      `ticketGraphId=${graphA}&includeWriteTurns=true&extra=1`,
    ]) {
      const badRes = await app.request(`/api/v2/export/tickets?${badQuery}`, {
        headers: readHeaders(),
      });
      assert.equal(badRes.status, 400, badQuery);
      assert.equal(
        badRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
    }

    const removedRoute = await app.request(
      `/api/v2/export/ticket-graph/${graphA}`,
      { headers: readHeaders() },
    );
    assert.equal(removedRoute.status, 404);
    assert.equal(
      removedRoute.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
    assert.equal(
      ((await removedRoute.json()) as { readonly code: string }).code,
      "NOT_FOUND",
    );

    const missing = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphA}&includeWriteTurns=true`,
      { headers: readHeaders() },
    );
    assert.equal(missing.status, 404);
    assert.equal(
      missing.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
    assert.equal(
      ((await missing.json()) as { readonly code: string }).code,
      "TICKET_GRAPH_NOT_FOUND",
    );

    const t0 = "2026-12-20T01:00:00.000Z";
    const t1 = "2026-12-20T01:01:00.000Z";
    const t2 = "2026-12-20T01:02:00.000Z";
    const t3 = "2026-12-20T01:03:00.000Z";
    const t4 = "2026-12-20T01:04:00.000Z";
    const t5 = "2026-12-20T01:05:00.000Z";

    const md01 = '---\nid: "01"\nstatus: "open"\n---\n\n# Ticket 01 (甲)\n';
    const md02 = '---\nid: "02"\nstatus: "open"\n---\n\n# Ticket 02 (乙)\n';
    const md03 = '---\nid: "03"\nstatus: "open"\n---\n\n# Ticket 03 (丙)\n';
    const md04 = '---\nid: "04"\nstatus: "open"\n---\n\n# Ticket 04 (丁)\n';
    const mdManual = '---\nid: "05"\nstatus: "open"\n---\n\n# Manual 05\n';
    const mdOtherGraph = '---\nid: "99"\nstatus: "open"\n---\n\n# Other\n';

    const blob01 = makeBlob(md01);
    const blob02 = makeBlob(md02);
    const blob03 = makeBlob(md03);
    const blob04 = makeBlob(md04);
    const blobManual = makeBlob(mdManual);
    const blobOtherGraph = makeBlob(mdOtherGraph);
    const promptWrite = makeBlob("Write four tickets");
    const resultWrite = makeBlob("Wrote 01, 02, 03, 04");
    const promptReview = makeBlob(
      "Read-only review mentioning 01, 02, 03, 04 in the same session and dir",
    );
    const sameTxBlob = makeBlob("identical transcript line");
    const attBytes = Buffer.from("proof-attachment-bytes", "utf8");
    const attBlob = makeBlob(attBytes);

    const quotaRef: QuotaSnapshot = {
      snapshotId: "qsn_ref_write",
      nodeId: "node-a",
      harness: "codex",
      observedAt: t0,
      windows: [
        {
          scope: "account",
          windowKey: "5h",
          usedPercent: 10,
          remainingPercent: 90,
          limited: false,
        },
      ],
    };
    const quotaOther: QuotaSnapshot = {
      snapshotId: "qsn_unrelated",
      nodeId: "node-a",
      harness: "codex",
      observedAt: t0,
      windows: [],
    };

    const sesParent = makeSession({
      sessionId: "ses_parent_disp",
      nodeId: "node-a",
      lifecycle: "open",
      allowNestedDispatch: true,
      updatedAt: t0,
    });
    const sesWriter = makeSession({
      sessionId: "ses_writer",
      nodeId: "node-a",
      lifecycle: "open",
      allowNestedDispatch: true,
      // Session carries fuller observedTarget; turn export MUST NOT backfill from it.
      observedTarget: {
        harnessVersion: "9.9.9-session-only",
        provider: "openai",
        model: "gpt-5-session-only",
        effort: "high",
      },
      dispatchOrigin: {
        sessionId: "ses_parent_disp",
        turnId: "trn_parent_disp",
      },
      turnCount: 3,
      latestTurnId: "trn_readonly_same_ses",
      latestTurnStatus: "completed",
      updatedAt: t5,
    });
    const sesChild = makeSession({
      sessionId: "ses_child_disp",
      nodeId: "node-a",
      lifecycle: "open",
      dispatchOrigin: {
        sessionId: "ses_writer",
        turnId: "trn_write_4",
      },
      updatedAt: t3,
    });
    const sesUnrelated = makeSession({
      sessionId: "ses_unrelated",
      nodeId: "node-a",
      lifecycle: "open",
      updatedAt: t2,
    });

    const toolStarted: ToolCall = {
      toolCallId: "call_write_1",
      sessionId: "ses_writer",
      turnId: "trn_write_4",
      toolName: "shell",
      status: "started",
      startedAt: t1,
      completeness: "unknown",
    };
    const toolCompleted: ToolCall = {
      toolCallId: "call_write_1",
      sessionId: "ses_writer",
      turnId: "trn_write_4",
      toolName: "shell",
      status: "completed",
      startedAt: t1,
      endedAt: t2,
      durationMs: 1000,
      completeness: "complete",
    };

    const sparseLedger: UsageLedgerEntry = {
      ledgerId: "led_write_4_only",
      nodeId: "node-a",
      sessionId: "ses_writer",
      turnId: "trn_write_4",
      harness: "codex",
      observedAt: t2,
      // Keep outputTokens=0 and omit cost to assert zero vs unknown fidelity.
      tokens: { inputTokens: 120, outputTokens: 0 },
      usageIncomplete: true,
      quotaSnapshotId: quotaRef.snapshotId,
    };

    const facts: ArchiveFact[] = [
      // Quotas
      makeArchiveFact({
        factId: "fct_qsn_ref",
        factType: "quota_snapshot",
        nodeId: "node-a",
        observedAt: t0,
        subject: { snapshotId: quotaRef.snapshotId, harness: "codex" },
        payload: quotaRef,
      }),
      makeArchiveFact({
        factId: "fct_qsn_other",
        factType: "quota_snapshot",
        nodeId: "node-a",
        observedAt: t0,
        subject: { snapshotId: quotaOther.snapshotId, harness: "codex" },
        payload: quotaOther,
      }),
      // Sessions
      makeArchiveFact({
        factId: "fct_ses_parent",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: sesParent.sessionId },
        payload: sesParent,
      }),
      makeArchiveFact({
        factId: "fct_ses_writer_open",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: sesWriter.sessionId },
        payload: sesWriter,
      }),
      makeArchiveFact({
        factId: "fct_ses_writer_reclaim",
        factType: "worktree_reclamation",
        nodeId: "node-a",
        observedAt: t5,
        subject: { sessionId: sesWriter.sessionId },
        payload: {
          worktreePath: "/wt-a",
          outcome: "retained",
          retentionReason: "explicit_keep",
          retentionDetail: "Kept for review",
        },
      }),
      makeArchiveFact({
        factId: "fct_ses_child",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t3,
        subject: { sessionId: sesChild.sessionId },
        payload: sesChild,
      }),
      makeArchiveFact({
        factId: "fct_ses_unrelated",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t2,
        subject: { sessionId: sesUnrelated.sessionId },
        payload: sesUnrelated,
      }),
      // Parent dispatch turn (must be excluded).
      makeArchiveFact({
        factId: "fct_trn_parent",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: sesParent.sessionId, turnId: "trn_parent_disp" },
        payload: {
          turnId: "trn_parent_disp",
          sessionId: sesParent.sessionId,
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t0,
          endedAt: t1,
        },
      }),
      // Golden write turn (2 observations: running & completed, delivered out of order!).
      makeArchiveFact({
        factId: "fct_trn_write_done",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_write_4" },
        payload: {
          turnId: "trn_write_4",
          sessionId: sesWriter.sessionId,
          turnSeq: 1,
          status: "completed",
          daemonVersion: "0.3.0",
          replyDeliveryStatus: "delivered",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5",
            effort: "medium",
          },
          effortSelection: "explicit",
          observedTarget: { provider: "openai", model: "gpt-5" },
          resultBlobHash: resultWrite.blobHash,
          dispatchOrigin: {
            sessionId: sesParent.sessionId,
            turnId: "trn_parent_disp",
          },
          hasTranscriptGap: false,
          startedAt: t1,
          endedAt: t2,
        },
      }),
      makeArchiveFact({
        factId: "fct_trn_write_run",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_write_4" },
        payload: {
          turnId: "trn_write_4",
          sessionId: sesWriter.sessionId,
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.3.0",
          replyDeliveryStatus: "pending",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5",
            effort: "medium",
          },
          effortSelection: "explicit",
          promptBlobHash: promptWrite.blobHash,
          dispatchOrigin: {
            sessionId: sesParent.sessionId,
            turnId: "trn_parent_disp",
          },
          hasTranscriptGap: false,
          startedAt: t1,
        },
      }),
      // Milestone, tool call (2 observations), transcript entries (inline att + external ref + 2 identical independent entries), and 1 sparse usage ledger on trn_write_4.
      makeArchiveFact({
        factId: "fct_mil_write",
        factType: "milestone",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          milestoneId: "mil_write_1",
        },
        payload: {
          milestoneId: "mil_write_1",
          sessionId: sesWriter.sessionId,
          sequence: 1,
          turnId: "trn_write_4",
          kind: "turn.accepted",
          observedAt: t1,
          summary: "Turn accepted",
        },
      }),
      makeArchiveFact({
        factId: "fct_tc_write_start",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          toolCallId: toolStarted.toolCallId,
        },
        payload: toolStarted,
      }),
      makeArchiveFact({
        factId: "fct_tc_write_done",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          toolCallId: toolCompleted.toolCallId,
        },
        payload: toolCompleted,
      }),
      makeArchiveFact({
        factId: "fct_att_inline",
        factType: "attachment",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          attachmentId: "att_write_inline",
        },
        payload: {
          attachmentId: "att_write_inline",
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          delivery: "inline_bytes",
          blobHash: attBlob.blobHash,
          mediaType: "text/plain",
          originalName: "proof.txt",
          byteLength: attBytes.byteLength,
          sha256: attBlob.blobHash,
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_same_1",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          entryId: "ent_same_1",
        },
        payload: {
          entryId: "ent_same_1",
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          sequence: 1,
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: sameTxBlob.blobHash,
          byteLength: sameTxBlob.byteLength,
          completeness: "complete",
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_same_2",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          entryId: "ent_same_2",
        },
        payload: {
          entryId: "ent_same_2",
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          sequence: 2,
          observedAt: t1,
          source: "harness",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: sameTxBlob.blobHash,
          byteLength: sameTxBlob.byteLength,
          completeness: "complete",
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_inline_att",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t2,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          entryId: "ent_inline_att",
        },
        payload: {
          entryId: "ent_inline_att",
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          sequence: 3,
          observedAt: t2,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: attBytes.byteLength,
          completeness: "complete",
          attachment: {
            attachmentId: "att_write_inline",
            delivery: "inline_bytes",
            mediaType: "text/plain",
            originalName: "proof.txt",
            byteLength: attBytes.byteLength,
            sha256: attBlob.blobHash,
          },
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_ext_att",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t2,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          entryId: "ent_ext_att",
        },
        payload: {
          entryId: "ent_ext_att",
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          sequence: 4,
          observedAt: t2,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: 0,
          completeness: "complete",
          attachment: {
            attachmentId: "att_write_ext",
            delivery: "external_reference",
            externalUri: "https://example.invalid/external",
          },
        },
      }),
      makeArchiveFact({
        factId: "fct_led_write_4",
        factType: "usage_ledger",
        nodeId: "node-a",
        observedAt: t2,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_write_4",
          ledgerId: sparseLedger.ledgerId,
        },
        payload: sparseLedger,
      }),
      // Read-only review turn in the SAME session (must be excluded from unified graph export, remain in execution-events).
      makeArchiveFact({
        factId: "fct_trn_readonly",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t3,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_readonly_same_ses",
        },
        payload: {
          turnId: "trn_readonly_same_ses",
          sessionId: sesWriter.sessionId,
          turnSeq: 2,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          promptBlobHash: promptReview.blobHash,
          hasTranscriptGap: false,
          startedAt: t3,
          endedAt: t4,
        },
      }),
      makeArchiveFact({
        factId: "fct_led_readonly",
        factType: "usage_ledger",
        nodeId: "node-a",
        observedAt: t4,
        subject: {
          sessionId: sesWriter.sessionId,
          turnId: "trn_readonly_same_ses",
          ledgerId: "led_readonly_excl",
        },
        payload: {
          ledgerId: "led_readonly_excl",
          nodeId: "node-a",
          sessionId: sesWriter.sessionId,
          turnId: "trn_readonly_same_ses",
          harness: "codex",
          observedAt: t4,
          tokens: { inputTokens: 999 },
        },
      }),
      // Failed-only ticket write turn in SAME session (file_state='failed', must be excluded).
      makeArchiveFact({
        factId: "fct_trn_failed_write",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t4,
        subject: { sessionId: sesWriter.sessionId, turnId: "trn_failed_only" },
        payload: {
          turnId: "trn_failed_only",
          sessionId: sesWriter.sessionId,
          turnSeq: 3,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t4,
          endedAt: t5,
        },
      }),
      // Child dispatched turn (must be excluded).
      makeArchiveFact({
        factId: "fct_trn_child",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t3,
        subject: { sessionId: sesChild.sessionId, turnId: "trn_child_disp" },
        payload: {
          turnId: "trn_child_disp",
          sessionId: sesChild.sessionId,
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          dispatchOrigin: {
            sessionId: sesWriter.sessionId,
            turnId: "trn_write_4",
          },
          hasTranscriptGap: false,
          startedAt: t3,
          endedAt: t4,
        },
      }),
      // Unrelated overlapping turn mentioning ticket IDs (must be excluded).
      makeArchiveFact({
        factId: "fct_trn_unrelated",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { sessionId: sesUnrelated.sessionId, turnId: "trn_unrelated" },
        payload: {
          turnId: "trn_unrelated",
          sessionId: sesUnrelated.sessionId,
          turnSeq: 1,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          promptBlobHash: promptReview.blobHash,
          hasTranscriptGap: false,
          startedAt: t2,
          endedAt: t3,
        },
      }),
      // Sync-origin turn (only appeared on file_state='observed', must be excluded).
      makeArchiveFact({
        factId: "fct_trn_sync_origin",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t3,
        subject: { sessionId: sesUnrelated.sessionId, turnId: "trn_sync_only" },
        payload: {
          turnId: "trn_sync_only",
          sessionId: sesUnrelated.sessionId,
          turnSeq: 2,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t3,
          endedAt: t4,
        },
      }),
      // Other-graph write turn (must be excluded).
      makeArchiveFact({
        factId: "fct_trn_other_graph",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: {
          sessionId: sesUnrelated.sessionId,
          turnId: "trn_other_graph",
        },
        payload: {
          turnId: "trn_other_graph",
          sessionId: sesUnrelated.sessionId,
          turnSeq: 3,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: t2,
          endedAt: t3,
        },
      }),
      // Ticket graph A observations:
      // 1) Golden 1-turn-writes-4-tickets batch
      makeArchiveFact({
        factId: "obs_tg_a_batch",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_tg_a_batch",
          operation: "status",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["done"],
          },
          completeness: "partial_write",
          ticketChangeOrigin: {
            sessionId: sesWriter.sessionId,
            turnId: "trn_write_4",
          },
          items: [
            {
              changeId: "tch_01",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob01.blobHash,
            },
            {
              changeId: "tch_02",
              seq: 2,
              ticketId: "02",
              filePath: "issues/02.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob02.blobHash,
            },
            {
              changeId: "tch_03",
              seq: 3,
              ticketId: "03",
              filePath: "issues/03.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob03.blobHash,
            },
            {
              changeId: "tch_04",
              seq: 4,
              ticketId: "04",
              filePath: "issues/04.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob04.blobHash,
            },
          ],
        },
      }),
      // 2) Manual change without ticketChangeOrigin (stays in graph, no fake turn).
      makeArchiveFact({
        factId: "obs_tg_a_manual",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_tg_a_manual",
          operation: "create",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["done"],
          },
          completeness: "partial_write",
          items: [
            {
              changeId: "tch_05_manual",
              seq: 1,
              ticketId: "05",
              filePath: "issues/05.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blobManual.blobHash,
            },
          ],
        },
      }),
      // 3) Failed write attempt with origin (must NOT pull trn_failed_only into W).
      makeArchiveFact({
        factId: "obs_tg_a_failed",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t4,
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_tg_a_failed",
          operation: "status",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          completeness: "incomplete_gap",
          gaps: [{ code: "WRITE_ERROR", message: "disk full" }],
          ticketChangeOrigin: {
            sessionId: sesWriter.sessionId,
            turnId: "trn_failed_only",
          },
          items: [
            {
              changeId: "tch_06_failed",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "failed",
              historyState: "not_attempted",
              error: { code: "ENOSPC", message: "disk full" },
            },
          ],
        },
      }),
      // 4) Sync on another node/replica with origin (file_state='observed', must NOT pull trn_sync_only into W).
      makeArchiveFact({
        factId: "obs_tg_a_sync_node_b",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t3,
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_tg_a_sync_node_b",
          operation: "sync",
          replica: { copyRoot: "/wt-b", configPath: "star-tickets.json" },
          graphConfig: {
            ticketGraphId: graphA,
            ticketsDir: "issues",
            completedStatuses: ["done"],
          },
          completeness: "complete_manifest",
          manifestTicketIds: ["01"],
          ticketChangeOrigin: {
            sessionId: sesUnrelated.sessionId,
            turnId: "trn_sync_only",
          },
          items: [
            {
              changeId: "tch_sync_b_01",
              seq: 1,
              ticketId: "01",
              filePath: "issues/01.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob01.blobHash,
            },
          ],
        },
      }),
      // 5) Delayed/unarchived write turn origin (must stay in graph without fabricating a turn).
      makeArchiveFact({
        factId: "obs_tg_a_late_turn",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t5,
        subject: { ticketGraphId: graphA },
        payload: {
          observationId: "obs_tg_a_late_turn",
          operation: "create",
          replica: { copyRoot: "/wt-a", configPath: "star-tickets.json" },
          completeness: "partial_write",
          ticketChangeOrigin: {
            sessionId: "ses_unarchived",
            turnId: "trn_unarchived_late",
          },
          items: [
            {
              changeId: "tch_late_turn",
              seq: 1,
              ticketId: "07",
              filePath: "issues/07.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blob01.blobHash,
            },
          ],
        },
      }),
      // Ticket graph B (must not appear in graph A export).
      makeArchiveFact({
        factId: "obs_tg_b_other",
        factType: "ticket_graph_observation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { ticketGraphId: graphB },
        payload: {
          observationId: "obs_tg_b_other",
          operation: "create",
          replica: { copyRoot: "/wt-other", configPath: "star-tickets.json" },
          completeness: "partial_write",
          ticketChangeOrigin: {
            sessionId: sesUnrelated.sessionId,
            turnId: "trn_other_graph",
          },
          items: [
            {
              changeId: "tch_graph_b",
              seq: 1,
              ticketId: "99",
              filePath: "issues/99.md",
              fileState: "written",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: [],
              contentBlobHash: blobOtherGraph.blobHash,
            },
          ],
        },
      }),
    ];

    const ingestRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t5,
        blobs: [
          blob01,
          blob02,
          blob03,
          blob04,
          blobManual,
          blobOtherGraph,
          promptWrite,
          resultWrite,
          promptReview,
          sameTxBlob,
          attBlob,
        ],
        facts,
      }),
    });
    assert.equal(ingestRes.status, 200, await ingestRes.text());

    // Second replica observation on node-b.
    const nodeBIngest = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-b",
        sentAt: t5,
        blobs: [blob02],
        facts: [
          makeArchiveFact({
            factId: "obs_tg_a_replica_node_b",
            factType: "ticket_graph_observation",
            nodeId: "node-b",
            observedAt: t3,
            subject: { ticketGraphId: graphA },
            payload: {
              observationId: "obs_tg_a_replica_node_b",
              operation: "sync",
              replica: {
                copyRoot: "/wt-node-b",
                configPath: "star-tickets.json",
              },
              graphConfig: {
                ticketGraphId: graphA,
                ticketsDir: "issues",
                completedStatuses: ["done"],
              },
              completeness: "complete_manifest",
              manifestTicketIds: ["02"],
              items: [
                {
                  changeId: "tch_node_b_02",
                  seq: 1,
                  ticketId: "02",
                  filePath: "issues/02.md",
                  fileState: "observed",
                  historyState: "recorded",
                  statusAfter: "open",
                  blockedByAfter: [],
                  contentBlobHash: blob02.blobHash,
                },
              ],
            },
          }),
        ],
      }),
    });
    assert.equal(nodeBIngest.status, 200, await nodeBIngest.text());

    // Execute unified ticket-graph export.
    const exportRes = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphA}&includeWriteTurns=true`,
      { headers: readHeaders() },
    );
    assert.equal(exportRes.status, 200);
    assert.equal(
      exportRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
    assert.match(
      exportRes.headers.get("content-type") ?? "",
      /^application\/x-ndjson/u,
    );

    const records = parseArchiveNdjson(await exportRes.text());

    // No graph B leakage.
    assert.equal(
      records.some(
        (r) =>
          (r.recordType === "ticket_graph_observation" ||
            r.recordType === "ticket_change") &&
          r.ticketGraphId === graphB,
      ),
      false,
    );

    // All 6 observations for graph A (both nodes & replicas, gap, manual, late turn).
    const obsRecords = records.filter(
      (r) => r.recordType === "ticket_graph_observation",
    );
    assert.deepStrictEqual(obsRecords.map((r) => r.factId).toSorted(), [
      "obs_tg_a_batch",
      "obs_tg_a_failed",
      "obs_tg_a_late_turn",
      "obs_tg_a_manual",
      "obs_tg_a_replica_node_b",
      "obs_tg_a_sync_node_b",
    ]);

    // Verify 4 written ticket_change records linked to trn_write_4 + manual + failed + sync replicas + late turn.
    const changes = records.filter((r) => r.recordType === "ticket_change");
    const fourWritten = changes.filter(
      (r) =>
        r.fileState === "written" &&
        r.ticketChangeOrigin?.turnId === "trn_write_4",
    );
    assert.equal(fourWritten.length, 4);
    assert.equal(
      changes.find((r) => r.changeId === "tch_01")?.markdownText,
      md01,
    );
    const manualChange = changes.find((r) => r.changeId === "tch_05_manual");
    assert.ok(manualChange !== undefined);
    assert.equal(manualChange.ticketChangeOrigin, undefined);
    assert.equal(manualChange.markdownText, mdManual);
    const lateChange = changes.find((r) => r.changeId === "tch_late_turn");
    assert.equal(lateChange?.ticketChangeOrigin?.turnId, "trn_unarchived_late");
    assert.ok(
      changes.some(
        (r) => r.changeId === "tch_node_b_02" && r.nodeId === "node-b",
      ),
    );

    // Strict exclusion & dedup assertions.
    const sessions = records.filter((r) => r.recordType === "session");
    assert.deepStrictEqual(
      sessions.map((s) => s.sessionId),
      ["ses_writer"],
    );
    assert.equal(
      records.filter((r) => r.recordType === "session_observation").length,
      0,
    );
    assert.equal(
      records.filter((r) => r.recordType === "worktree_reclamation").length,
      0,
    );

    const turns = records.filter((r) => r.recordType === "turn");
    assert.deepStrictEqual(
      turns.map((turn) => turn.turnId),
      ["trn_write_4"],
    );
    const writeTurn = turns[0]!;
    assert.equal(writeTurn.daemonVersion, "0.3.0");
    assert.deepStrictEqual(writeTurn.observedTarget, {
      provider: "openai",
      model: "gpt-5",
    });

    const turnObs = records.filter((r) => r.recordType === "turn_observation");
    assert.deepStrictEqual(
      turnObs.map((o) => o.status),
      ["running", "completed"],
    );

    assert.equal(records.filter((r) => r.recordType === "milestone").length, 1);
    assert.equal(records.filter((r) => r.recordType === "tool_call").length, 1);
    assert.equal(
      records.filter((r) => r.recordType === "tool_call_observation").length,
      2,
    );

    const txRecords = records.filter(
      (r) => r.recordType === "transcript_entry",
    );
    assert.deepStrictEqual(
      txRecords.map((tx) => tx.entryId),
      ["ent_same_1", "ent_same_2", "ent_inline_att", "ent_ext_att"],
    );
    assert.equal(txRecords[0]?.contentText, "identical transcript line");
    assert.equal(txRecords[1]?.contentText, "identical transcript line");
    assert.equal(
      txRecords[2]?.attachment?.relativeExportPath,
      buildSafeAttachmentExportPath("att_write_inline", "proof.txt"),
    );
    assert.equal("usageLedger" in txRecords[0]!, false);

    // Exactly 1 sparse usage_ledger (not duplicated 4x) and 1 referenced quota_snapshot.
    const ledgers = records.filter((r) => r.recordType === "usage_ledger");
    assert.equal(ledgers.length, 1);
    assert.equal(ledgers[0]?.ledgerId, "led_write_4_only");
    assert.equal(ledgers[0]?.turnId, "trn_write_4");
    assert.equal(ledgers[0]?.tokens?.inputTokens, 120);
    assert.equal(ledgers[0]?.tokens?.outputTokens, 0);
    assert.equal(ledgers[0]?.cost, undefined);

    const quotas = records.filter((r) => r.recordType === "quota_snapshot");
    assert.deepStrictEqual(
      quotas.map((q) => q.snapshotId),
      ["qsn_ref_write"],
    );

    // Verify excluded read-only review turn IS still queryable via execution-events and export/execution.
    const execEventsRes = await app.request(
      `/api/v2/execution-events?turnId=trn_readonly_same_ses`,
      { headers: readHeaders() },
    );
    assert.equal(execEventsRes.status, 200);
    const execEvents = hubExecutionEventsPageResponseSchema.parse(
      await execEventsRes.json(),
    );
    assert.ok(
      execEvents.items.some(
        (item) =>
          item.factType === "turn_observation" &&
          item.turnId === "trn_readonly_same_ses",
      ),
    );
    const execExportRes = await app.request(
      `/api/v2/export/execution?turnId=trn_readonly_same_ses`,
      { headers: readHeaders() },
    );
    assert.equal(execExportRes.status, 200);
    const execExportRecords = parseArchiveNdjson(await execExportRes.text());
    assert.ok(
      execExportRecords.some(
        (r) => r.recordType === "turn" && r.turnId === "trn_readonly_same_ses",
      ),
    );
  });

  void it("orders multiple archived write turns by startedAt ASC then turnId ASC, deduplicates shared session context, and handles graphs with zero write turns", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-tg-export-order-"));
    const storage = new HubStorage({ dbPath: path.join(dir, "hub-v2.sqlite") });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const graphMulti = "tg_cccccccccccccccccccccccc";
    const graphEmpty = "tg_dddddddddddddddddddddddd";
    const t0 = "2026-12-20T02:00:00.000Z";
    const t1 = "2026-12-20T02:01:00.000Z";
    const t1Offset = "2026-12-20T10:01:00.000+08:00"; // same instant as t1
    const md = makeBlob("# body\n");

    const ses = makeSession({
      sessionId: "ses_multi_w",
      nodeId: "node-a",
      lifecycle: "open",
      turnCount: 3,
      updatedAt: t1,
    });

    const ingestRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t1,
        blobs: [md],
        facts: [
          makeArchiveFact({
            factId: "fct_ses_mw",
            factType: "session_state",
            nodeId: "node-a",
            observedAt: t0,
            subject: { sessionId: ses.sessionId },
            payload: ses,
          }),
          makeArchiveFact({
            factId: "fct_trn_mw_b",
            factType: "turn_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { sessionId: ses.sessionId, turnId: "trn_mw_b" },
            payload: {
              turnId: "trn_mw_b",
              sessionId: ses.sessionId,
              turnSeq: 1,
              status: "completed",
              replyDeliveryStatus: "delivered",
              requestedTarget: { harness: "codex", model: "gpt-5" },
              effortSelection: "harness_default",
              hasTranscriptGap: false,
              startedAt: t1Offset,
              endedAt: t1Offset,
            },
          }),
          makeArchiveFact({
            factId: "fct_trn_mw_a",
            factType: "turn_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { sessionId: ses.sessionId, turnId: "trn_mw_a" },
            payload: {
              turnId: "trn_mw_a",
              sessionId: ses.sessionId,
              turnSeq: 2,
              status: "completed",
              replyDeliveryStatus: "delivered",
              requestedTarget: { harness: "codex", model: "gpt-5" },
              effortSelection: "harness_default",
              hasTranscriptGap: false,
              startedAt: t1,
              endedAt: t1,
            },
          }),
          makeArchiveFact({
            factId: "fct_trn_mw_0",
            factType: "turn_observation",
            nodeId: "node-a",
            observedAt: t0,
            subject: { sessionId: ses.sessionId, turnId: "trn_mw_0" },
            payload: {
              turnId: "trn_mw_0",
              sessionId: ses.sessionId,
              turnSeq: 3,
              status: "completed",
              replyDeliveryStatus: "delivered",
              requestedTarget: { harness: "codex", model: "gpt-5" },
              effortSelection: "harness_default",
              hasTranscriptGap: false,
              startedAt: t0,
              endedAt: t0,
            },
          }),
          makeArchiveFact({
            factId: "obs_mw_1",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { ticketGraphId: graphMulti },
            payload: {
              observationId: "obs_mw_1",
              operation: "create",
              replica: { copyRoot: "/wt", configPath: "star-tickets.json" },
              completeness: "partial_write",
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_mw_b",
              },
              items: [
                {
                  changeId: "tch_mw_1",
                  seq: 1,
                  ticketId: "01",
                  filePath: "issues/01.md",
                  fileState: "written",
                  historyState: "recorded",
                  statusAfter: "open",
                  blockedByAfter: [],
                  contentBlobHash: md.blobHash,
                },
              ],
            },
          }),
          makeArchiveFact({
            factId: "obs_mw_2",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { ticketGraphId: graphMulti },
            payload: {
              observationId: "obs_mw_2",
              operation: "create",
              replica: { copyRoot: "/wt", configPath: "star-tickets.json" },
              completeness: "partial_write",
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_mw_a",
              },
              items: [
                {
                  changeId: "tch_mw_2",
                  seq: 1,
                  ticketId: "02",
                  filePath: "issues/02.md",
                  fileState: "written",
                  historyState: "recorded",
                  statusAfter: "open",
                  blockedByAfter: [],
                  contentBlobHash: md.blobHash,
                },
              ],
            },
          }),
          makeArchiveFact({
            factId: "obs_mw_3",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { ticketGraphId: graphMulti },
            payload: {
              observationId: "obs_mw_3",
              operation: "create",
              replica: { copyRoot: "/wt", configPath: "star-tickets.json" },
              completeness: "partial_write",
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_mw_0",
              },
              items: [
                {
                  changeId: "tch_mw_3",
                  seq: 1,
                  ticketId: "03",
                  filePath: "issues/03.md",
                  fileState: "written",
                  historyState: "recorded",
                  statusAfter: "open",
                  blockedByAfter: [],
                  contentBlobHash: md.blobHash,
                },
              ],
            },
          }),
          makeArchiveFact({
            factId: "obs_empty_init",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t0,
            subject: { ticketGraphId: graphEmpty },
            payload: {
              observationId: "obs_empty_init",
              operation: "init",
              replica: { copyRoot: "/wt", configPath: "star-tickets.json" },
              graphConfig: {
                ticketGraphId: graphEmpty,
                ticketsDir: "issues",
                completedStatuses: ["done"],
              },
              completeness: "complete_manifest",
              manifestTicketIds: [],
              items: [],
            },
          }),
        ],
      }),
    });
    assert.equal(ingestRes.status, 200, await ingestRes.text());

    const multiRes = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphMulti}&includeWriteTurns=true`,
      { headers: readHeaders() },
    );
    assert.equal(multiRes.status, 200);
    const multiRecords = parseArchiveNdjson(await multiRes.text());
    assert.deepStrictEqual(
      multiRecords
        .filter((r) => r.recordType === "session")
        .map((s) => s.sessionId),
      ["ses_multi_w"],
    );
    assert.deepStrictEqual(
      multiRecords
        .filter((r) => r.recordType === "turn")
        .map((turn) => turn.turnId),
      ["trn_mw_0", "trn_mw_a", "trn_mw_b"],
    );

    const emptyRes = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphEmpty}&includeWriteTurns=true`,
      { headers: readHeaders() },
    );
    assert.equal(emptyRes.status, 200);
    const emptyRecords = parseArchiveNdjson(await emptyRes.text());
    assert.deepStrictEqual(
      emptyRecords.map((r) => r.recordType),
      ["ticket_graph_observation"],
    );

    const badParamRes = await app.request(
      "/api/v2/export/tickets?ticketGraphId=not-a-valid-graph&includeWriteTurns=true",
      { headers: readHeaders() },
    );
    assert.equal(badParamRes.status, 400);
  });

  void it("includes only turns with written items using init/status/deps/sync facts and excludes unchanged, failed, not_attempted, and sync-only origins", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-tg-export-scope-"));
    const storage = new HubStorage({ dbPath: path.join(dir, "hub-v2.sqlite") });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const graphId = "tg_121212121212121212121212";
    const t0 = "2026-12-20T03:00:00.000Z";
    const t1 = "2026-12-20T03:01:00.000Z";
    const t2 = "2026-12-20T03:02:00.000Z";
    const t3 = "2026-12-20T03:03:00.000Z";
    const md01 = makeBlob('---\nid: "01"\nstatus: "in-progress"\n---\n# 01\n');
    const md02 = makeBlob('---\nid: "02"\nstatus: "open"\n---\n# 02\n');

    const ses = makeSession({
      sessionId: "ses_scope_1",
      nodeId: "node-a",
      lifecycle: "open",
      turnCount: 3,
      updatedAt: t3,
    });

    const makeTurnFact = (turnId: string, turnSeq: number, at: string) =>
      makeArchiveFact({
        factId: `fct_${turnId}`,
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: at,
        subject: { sessionId: ses.sessionId, turnId },
        payload: {
          turnId,
          sessionId: ses.sessionId,
          turnSeq,
          status: "completed",
          replyDeliveryStatus: "delivered",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          hasTranscriptGap: false,
          startedAt: at,
          endedAt: at,
        },
      });

    const ingestRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t3,
        blobs: [md01, md02],
        facts: [
          makeArchiveFact({
            factId: "fct_ses_scope_1",
            factType: "session_state",
            nodeId: "node-a",
            observedAt: t0,
            subject: { sessionId: ses.sessionId },
            payload: ses,
          }),
          makeTurnFact("trn_scope_write", 1, t1),
          makeTurnFact("trn_scope_nowrite", 2, t2),
          makeTurnFact("trn_scope_sync", 3, t3),
          // init uses partial_write with no manifestTicketIds.
          makeArchiveFact({
            factId: "obs_scope_init",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t0,
            subject: { ticketGraphId: graphId },
            payload: {
              observationId: "obs_scope_init",
              operation: "init",
              replica: { copyRoot: "/wt-s", configPath: "star-tickets.json" },
              graphConfig: {
                ticketGraphId: graphId,
                ticketsDir: "issues",
                completedStatuses: ["done"],
              },
              completeness: "partial_write",
              items: [],
            },
          }),
          // status batch where only 01 is written; 02 observed, 03 failed, 04 not_attempted.
          makeArchiveFact({
            factId: "obs_scope_status",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t1,
            subject: { ticketGraphId: graphId },
            payload: {
              observationId: "obs_scope_status",
              operation: "status",
              replica: { copyRoot: "/wt-s", configPath: "star-tickets.json" },
              completeness: "incomplete_gap",
              gaps: [{ code: "WRITE_ERROR", message: "disk full" }],
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_scope_write",
              },
              items: [
                {
                  changeId: "tch_scope_01",
                  seq: 1,
                  ticketId: "01",
                  filePath: "issues/01.md",
                  fileState: "written",
                  historyState: "recorded",
                  statusBefore: "open",
                  statusAfter: "in-progress",
                  blockedByBefore: [],
                  blockedByAfter: [],
                  contentBlobHash: md01.blobHash,
                },
                {
                  changeId: "tch_scope_02",
                  seq: 2,
                  ticketId: "02",
                  filePath: "issues/02.md",
                  fileState: "observed",
                  historyState: "recorded",
                  statusBefore: "open",
                  statusAfter: "open",
                  contentBlobHash: md02.blobHash,
                },
                {
                  changeId: "tch_scope_03",
                  seq: 3,
                  ticketId: "03",
                  filePath: "issues/03.md",
                  fileState: "failed",
                  historyState: "not_attempted",
                  error: { code: "ENOSPC", message: "disk full" },
                },
                {
                  changeId: "tch_scope_04",
                  seq: 4,
                  ticketId: "04",
                  filePath: "issues/04.md",
                  fileState: "not_attempted",
                  historyState: "not_attempted",
                },
              ],
            },
          }),
          // deps batch with zero written items must NOT pull trn_scope_nowrite.
          makeArchiveFact({
            factId: "obs_scope_deps_nowrite",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t2,
            subject: { ticketGraphId: graphId },
            payload: {
              observationId: "obs_scope_deps_nowrite",
              operation: "deps",
              replica: { copyRoot: "/wt-s", configPath: "star-tickets.json" },
              completeness: "incomplete_gap",
              gaps: [{ code: "WRITE_ERROR", message: "aborted" }],
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_scope_nowrite",
              },
              items: [
                {
                  changeId: "tch_scope_deps_obs",
                  seq: 1,
                  ticketId: "02",
                  filePath: "issues/02.md",
                  fileState: "observed",
                  historyState: "recorded",
                  blockedByBefore: [],
                  blockedByAfter: [],
                  contentBlobHash: md02.blobHash,
                },
                {
                  changeId: "tch_scope_deps_fail",
                  seq: 2,
                  ticketId: "03",
                  filePath: "issues/03.md",
                  fileState: "failed",
                  historyState: "not_attempted",
                  error: { code: "EIO", message: "failed" },
                },
                {
                  changeId: "tch_scope_deps_skip",
                  seq: 3,
                  ticketId: "04",
                  filePath: "issues/04.md",
                  fileState: "not_attempted",
                  historyState: "not_attempted",
                },
              ],
            },
          }),
          // sync after manual edit must NOT pull trn_scope_sync.
          makeArchiveFact({
            factId: "obs_scope_sync",
            factType: "ticket_graph_observation",
            nodeId: "node-a",
            observedAt: t3,
            subject: { ticketGraphId: graphId },
            payload: {
              observationId: "obs_scope_sync",
              operation: "sync",
              replica: { copyRoot: "/wt-s", configPath: "star-tickets.json" },
              graphConfig: {
                ticketGraphId: graphId,
                ticketsDir: "issues",
                completedStatuses: ["done"],
              },
              completeness: "complete_manifest",
              manifestTicketIds: ["01", "02"],
              ticketChangeOrigin: {
                sessionId: ses.sessionId,
                turnId: "trn_scope_sync",
              },
              items: [
                {
                  changeId: "tch_scope_sync_02",
                  seq: 1,
                  ticketId: "02",
                  filePath: "issues/02.md",
                  fileState: "observed",
                  historyState: "recorded",
                  statusAfter: "open",
                  blockedByAfter: [],
                  contentBlobHash: md02.blobHash,
                },
              ],
            },
          }),
        ],
      }),
    });
    assert.equal(ingestRes.status, 200, await ingestRes.text());

    // Default (includeWriteTurns omitted) emits ticket records only.
    const defaultRes = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphId}`,
      { headers: readHeaders() },
    );
    assert.equal(defaultRes.status, 200);
    const defaultRecords = parseArchiveNdjson(await defaultRes.text());
    assert.equal(
      defaultRecords.every(
        (r) =>
          r.recordType === "ticket_graph_observation" ||
          r.recordType === "ticket_change",
      ),
      true,
    );

    // includeWriteTurns=true pulls ONLY trn_scope_write.
    const jointRes = await app.request(
      `/api/v2/export/tickets?ticketGraphId=${graphId}&includeWriteTurns=true`,
      { headers: readHeaders() },
    );
    assert.equal(jointRes.status, 200);
    const jointRecords = parseArchiveNdjson(await jointRes.text());
    assert.deepStrictEqual(
      jointRecords.filter((r) => r.recordType === "turn").map((r) => r.turnId),
      ["trn_scope_write"],
    );
  });
});
