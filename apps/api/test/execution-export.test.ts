import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  hubExecutionEventsPageResponseSchema,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  hubTurnDetailResponseSchema,
  type AgentSession,
  type ArchiveExportRecord,
  type ArchiveFact,
  type HubExecutionEventItem,
  type QuotaSnapshot,
  type ToolCall,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import { makeArchiveFact } from "./support/archive-facts.ts";

const INGEST_TOKEN = "tok_ingest_exec_export";
const READ_TOKEN = "tok_read_exec_export";
const HUB_URL = "http://127.0.0.1:4391";

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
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
      effectiveCwd: `/wt/${overrides.sessionId}`,
      repoRoot: "/repo",
      worktreePath: `/wt/${overrides.sessionId}`,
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
    createdAt: overrides.createdAt ?? "2026-12-10T09:00:00.000Z",
    updatedAt: overrides.updatedAt,
    ...(overrides.closedAt !== undefined
      ? { closedAt: overrides.closedAt }
      : {}),
  };
}

void describe("Hub v2 execution-events and export/execution", () => {
  void it("paginates two-node execution events by original observedAt, keeps offline-delayed facts, excludes non-execution facts, preserves fidelity without backfilling, and deduplicates export records", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-exec-export-"));
    const dbPath = path.join(dir, "hub-v2.sqlite");
    const storage = new HubStorage({ dbPath });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const tBefore = "2026-12-10T08:50:00.000Z";
    const tWinStart = "2026-12-10T10:00:00.000Z";
    const tMid1 = "2026-12-10T10:01:00.000Z";
    const tMid2 = "2026-12-10T10:02:00.000Z";
    const tMidDelayed = "2026-12-10T10:03:00.000Z";
    const tWinEnd = "2026-12-10T10:05:00.000Z";
    const tAfter = "2026-12-10T10:10:00.000Z";
    const tLateSent = "2026-12-10T16:00:00.000Z";

    const attBytes = Buffer.from("inline-evidence-bytes", "utf8");
    const attSha = sha256Hex(attBytes);
    const sameText = "identical payload body";
    const sameTextBytes = Buffer.from(sameText, "utf8");
    const sameTextHash = sha256Hex(sameTextBytes);
    const promptBytes = Buffer.from("do the work", "utf8");
    const promptHash = sha256Hex(promptBytes);
    const resultBytes = Buffer.from("done", "utf8");
    const resultHash = sha256Hex(resultBytes);

    // Pre-window quota snapshot referenced by an in-window usage_ledger entry.
    const priorQuota: QuotaSnapshot = {
      snapshotId: "qsn_prior_ref",
      nodeId: "node-a",
      harness: "codex",
      observedAt: tBefore,
      windows: [
        {
          scope: "account",
          windowKey: "5h",
          usedPercent: 12,
          remainingPercent: 88,
          limited: false,
        },
      ],
    };

    const sesAOpen = makeSession({
      sessionId: "ses_a_exec",
      nodeId: "node-a",
      lifecycle: "open",
      observedTarget: {
        harnessVersion: "0.99.0",
        provider: "openai",
        model: "gpt-5-session-only",
        effort: "high",
      },
      latestTurnId: "trn_a_span",
      latestTurnStatus: "running",
      updatedAt: tWinStart,
    });
    const sesAClosed = makeSession({
      sessionId: "ses_a_exec",
      nodeId: "node-a",
      lifecycle: "closed",
      observedTarget: {
        harnessVersion: "0.99.0",
        provider: "openai",
        model: "gpt-5-session-only",
        effort: "high",
      },
      latestTurnId: "trn_a_span",
      latestTurnStatus: "completed",
      updatedAt: tWinEnd,
      closedAt: tWinEnd,
    });
    const sesBOpen = makeSession({
      sessionId: "ses_b_exec",
      nodeId: "node-b",
      lifecycle: "open",
      executionTarget: { harness: "opencode", model: "prov/mod" },
      effortSelection: "harness_default",
      latestTurnId: "trn_b_1",
      latestTurnStatus: "completed",
      updatedAt: tMid1,
    });

    const toolParentStart: ToolCall = {
      toolCallId: "call_parent",
      sessionId: "ses_a_exec",
      turnId: "trn_a_span",
      toolName: "shell",
      status: "started",
      startedAt: tMid1,
      completeness: "unknown",
    };
    const toolParentDone: ToolCall = {
      toolCallId: "call_parent",
      sessionId: "ses_a_exec",
      turnId: "trn_a_span",
      toolName: "shell",
      status: "completed",
      startedAt: tMid1,
      endedAt: tMid2,
      durationMs: 60_000,
      inputEntryId: "ent_a_same_1",
      outputEntryId: "ent_a_same_2",
      completeness: "complete",
    };
    const toolChildDone: ToolCall = {
      toolCallId: "call_child",
      sessionId: "ses_a_exec",
      turnId: "trn_a_span",
      parentToolCallId: "call_parent",
      toolName: "read_file",
      status: "completed",
      startedAt: tMid1,
      endedAt: tMid2,
      durationMs: 1_000,
      completeness: "complete",
    };

    const sparseLedger: UsageLedgerEntry = {
      ledgerId: "ldg_a_sparse",
      nodeId: "node-a",
      sessionId: "ses_a_exec",
      turnId: "trn_a_span",
      harness: "codex",
      observedAt: tMid2,
      // Explicitly distinguish 0 from missing (undefined).
      tokens: {
        inputTokens: 0,
      },
      usageIncomplete: true,
      cost: {
        rawAmount: 0,
        currency: "USD",
        source: "harness_reported_actual",
      },
      quotaSnapshotId: "qsn_prior_ref",
    };

    const nodeAFacts: ArchiveFact[] = [
      makeArchiveFact({
        factId: "fct_qsn_prior",
        factType: "quota_snapshot",
        nodeId: "node-a",
        observedAt: tBefore,
        subject: { snapshotId: "qsn_prior_ref", harness: "codex" },
        payload: priorQuota,
      }),
      makeArchiveFact({
        factId: "fct_ses_a_open",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: tWinStart,
        subject: { sessionId: "ses_a_exec" },
        payload: sesAOpen,
      }),
      makeArchiveFact({
        factId: "fct_turn_a_running_1",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: tWinStart,
        subject: { sessionId: "ses_a_exec", turnId: "trn_a_span" },
        payload: {
          turnId: "trn_a_span",
          sessionId: "ses_a_exec",
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.3.0-test",
          replyDeliveryStatus: "pending",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5",
            effort: "medium",
          },
          effortSelection: "explicit",
          promptBlobHash: promptHash,
          hasTranscriptGap: false,
          startedAt: tWinStart,
        },
      }),
      // Independent duplicate observation with identical status and observedAt, distinct factId.
      makeArchiveFact({
        factId: "fct_turn_a_running_2",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: tWinStart,
        subject: { sessionId: "ses_a_exec", turnId: "trn_a_span" },
        payload: {
          turnId: "trn_a_span",
          sessionId: "ses_a_exec",
          turnSeq: 1,
          status: "running",
          daemonVersion: "0.3.0-test",
          replyDeliveryStatus: "pending",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5",
            effort: "medium",
          },
          effortSelection: "explicit",
          promptBlobHash: promptHash,
          hasTranscriptGap: false,
          startedAt: tWinStart,
        },
      }),
      makeArchiveFact({
        factId: "fct_mil_a_1",
        factType: "milestone",
        nodeId: "node-a",
        observedAt: tMid1,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          milestoneId: "mil_a_1",
        },
        payload: {
          milestoneId: "mil_a_1",
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          sequence: 1,
          kind: "turn.accepted",
          observedAt: tMid1,
          summary: "Turn accepted",
        },
      }),
      makeArchiveFact({
        factId: "fct_tc_parent_start",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: tMid1,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          toolCallId: "call_parent",
        },
        payload: toolParentStart,
      }),
      makeArchiveFact({
        factId: "fct_tc_child_done",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          toolCallId: "call_child",
        },
        payload: toolChildDone,
      }),
      makeArchiveFact({
        factId: "fct_tc_parent_done",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          toolCallId: "call_parent",
        },
        payload: toolParentDone,
      }),
      makeArchiveFact({
        factId: "fct_att_inline",
        factType: "attachment",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          attachmentId: "att_exec_inline",
        },
        payload: {
          attachmentId: "att_exec_inline",
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          delivery: "inline_bytes",
          originalName: "../escape/evidence.bin",
          byteLength: attBytes.byteLength,
          sha256: attSha,
          relativeExportPath: "transcript.jsonl",
          blobHash: attSha,
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_same_1",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: tMid1,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          entryId: "ent_a_same_1",
        },
        payload: {
          entryId: "ent_a_same_1",
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          sequence: 1,
          observedAt: tMid1,
          source: "harness",
          kind: "tool_call",
          toolCallId: "call_parent",
          role: "standalone",
          contentBlobHash: sameTextHash,
          byteLength: sameTextBytes.byteLength,
          completeness: "complete",
        },
      }),
      // Distinct observation with byte-identical text content.
      makeArchiveFact({
        factId: "fct_tx_same_2",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          entryId: "ent_a_same_2",
        },
        payload: {
          entryId: "ent_a_same_2",
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          sequence: 2,
          observedAt: tMid2,
          source: "harness",
          kind: "tool_call",
          toolCallId: "call_parent",
          role: "standalone",
          contentBlobHash: sameTextHash,
          byteLength: sameTextBytes.byteLength,
          completeness: "complete",
        },
      }),
      makeArchiveFact({
        factId: "fct_tx_att",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          entryId: "ent_a_att",
        },
        payload: {
          entryId: "ent_a_att",
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          sequence: 3,
          observedAt: tMid2,
          source: "harness",
          kind: "attachment",
          role: "standalone",
          byteLength: attBytes.byteLength,
          completeness: "complete",
          attachment: {
            attachmentId: "att_exec_inline",
            delivery: "inline_bytes",
            originalName: "../escape/evidence.bin",
            byteLength: attBytes.byteLength,
            sha256: attSha,
          },
        },
      }),
      makeArchiveFact({
        factId: "fct_ldg_a",
        factType: "usage_ledger",
        nodeId: "node-a",
        observedAt: tMid2,
        subject: {
          sessionId: "ses_a_exec",
          turnId: "trn_a_span",
          ledgerId: "ldg_a_sparse",
        },
        payload: sparseLedger,
      }),
      makeArchiveFact({
        factId: "fct_ses_a_closed",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: tWinEnd,
        subject: { sessionId: "ses_a_exec" },
        payload: sesAClosed,
      }),
      // Post-window completion of trn_a_span (outside [tWinStart, tWinEnd]).
      makeArchiveFact({
        factId: "fct_turn_a_completed_after",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: tAfter,
        subject: { sessionId: "ses_a_exec", turnId: "trn_a_span" },
        payload: {
          turnId: "trn_a_span",
          sessionId: "ses_a_exec",
          turnSeq: 1,
          status: "completed",
          daemonVersion: "0.3.0-test",
          replyDeliveryStatus: "delivered",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5",
            effort: "medium",
          },
          effortSelection: "explicit",
          promptBlobHash: promptHash,
          resultBlobHash: resultHash,
          hasTranscriptGap: false,
          startedAt: tWinStart,
          endedAt: tAfter,
        },
      }),
      makeArchiveFact({
        factId: "fct_reclaim_a",
        factType: "worktree_reclamation",
        nodeId: "node-a",
        observedAt: tWinEnd,
        subject: { sessionId: "ses_a_exec" },
        payload: {
          worktreePath: "/wt/ses_a_exec",
          repoRoot: "/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: tWinEnd,
            commitHash: "2222222222222222222222222222222222222222",
            preservedGitRef: "refs/star/sessions/ses_a_exec",
          },
        },
      }),
    ];

    const ingestARes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: tAfter,
        blobs: [
          {
            blobHash: attSha,
            byteLength: attBytes.byteLength,
            encoding: "base64",
            contentBase64: attBytes.toString("base64"),
          },
          {
            blobHash: sameTextHash,
            byteLength: sameTextBytes.byteLength,
            encoding: "base64",
            contentBase64: sameTextBytes.toString("base64"),
          },
          {
            blobHash: promptHash,
            byteLength: promptBytes.byteLength,
            encoding: "base64",
            contentBase64: promptBytes.toString("base64"),
          },
          {
            blobHash: resultHash,
            byteLength: resultBytes.byteLength,
            encoding: "base64",
            contentBase64: resultBytes.toString("base64"),
          },
        ],
        facts: nodeAFacts,
        telemetry: {
          sentAt: tAfter,
          // Later catalog must not backfill earlier turn's missing observedTarget.
          catalog: {
            nodeId: "node-a",
            observedAt: tAfter,
            observedCwd: "/repo",
            harnesses: [
              {
                harness: "codex",
                status: "ready",
                version: "1.99.9",
                observedAt: tAfter,
              },
            ],
            models: [
              {
                harness: "codex",
                provider: "later-provider",
                model: "gpt-5",
                supportedEfforts: ["medium", "high"],
                enabled: true,
                observedAt: tAfter,
              },
            ],
          },
        },
      }),
    });
    assert.equal(ingestARes.status, 200, await ingestARes.text());

    // Offline-delayed fact delivered hours later with original observedAt inside the window, plus node-b fact.
    const delayedRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: tLateSent,
        blobs: [],
        facts: [
          makeArchiveFact({
            factId: "fct_tx_delayed",
            factType: "transcript_entry",
            nodeId: "node-a",
            observedAt: tMidDelayed,
            subject: {
              sessionId: "ses_a_exec",
              turnId: "trn_a_span",
              entryId: "ent_a_delayed",
            },
            payload: {
              entryId: "ent_a_delayed",
              sessionId: "ses_a_exec",
              turnId: "trn_a_span",
              sequence: 4,
              observedAt: tMidDelayed,
              source: "harness",
              kind: "assistant_message",
              role: "final",
              contentText: "delivered after reconnect",
              byteLength: Buffer.byteLength(
                "delivered after reconnect",
                "utf8",
              ),
              completeness: "complete",
            },
          }),
        ],
      }),
    });
    assert.equal(delayedRes.status, 200, await delayedRes.text());

    const nodeBRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-b",
        sentAt: tMid1,
        blobs: [],
        facts: [
          makeArchiveFact({
            factId: "fct_ses_b_open",
            factType: "session_state",
            nodeId: "node-b",
            observedAt: tMid1,
            subject: { sessionId: "ses_b_exec" },
            payload: sesBOpen,
          }),
        ],
      }),
    });
    assert.equal(nodeBRes.status, 200, await nodeBRes.text());

    // Insert a synthetic non-execution ticket_graph_observation fact directly into hub_facts at an overlapping timestamp.
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb
        .prepare(
          `INSERT INTO hub_facts (
            fact_id, fact_type, node_id, observed_at, observed_at_ms,
            content_sha256, subject_json, payload_json, received_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "fct_ticket_overlap",
          "ticket_graph_observation",
          "node-a",
          tMid1,
          Date.parse(tMid1),
          "f".repeat(64),
          JSON.stringify({ ticketGraphId: "tg_overlap" }),
          JSON.stringify({ operation: "status" }),
          tMid1,
        );
    } finally {
      rawDb.close();
    }

    // 1. Auth & validation checks on execution-events.
    const unauth = await app.request("/api/v2/execution-events");
    assert.equal(unauth.status, 401);
    assert.equal(
      unauth.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
    const forbidden = await app.request("/api/v2/execution-events", {
      headers: readHeaders(INGEST_TOKEN),
    });
    assert.equal(forbidden.status, 403);
    const badTz = await app.request(
      "/api/v2/execution-events?from=2026-12-10T10:00:00",
      { headers: readHeaders() },
    );
    assert.equal(badTz.status, 400);
    const badCursor = await app.request(
      "/api/v2/execution-events?cursor=not_valid",
      { headers: readHeaders() },
    );
    assert.equal(badCursor.status, 400);

    // 2. Paginate execution-events across both nodes inside [tWinStart, tWinEnd] with limit=3.
    const collectedEvents: HubExecutionEventItem[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({
        from: tWinStart,
        to: tWinEnd,
        limit: "3",
        ...(cursor !== undefined ? { cursor } : {}),
      });
      const res = await app.request(
        `/api/v2/execution-events?${qs.toString()}`,
        {
          headers: readHeaders(),
        },
      );
      assert.equal(res.status, 200);
      assert.equal(
        res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const page = hubExecutionEventsPageResponseSchema.parse(await res.json());
      collectedEvents.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    const eventIds = collectedEvents.map((e) => e.factId);
    assert.equal(new Set(eventIds).size, eventIds.length);
    assert.ok(eventIds.includes("fct_tx_delayed"));
    assert.ok(eventIds.includes("fct_ses_b_open"));
    assert.ok(eventIds.includes("fct_reclaim_a"));
    assert.ok(eventIds.includes("fct_turn_a_running_1"));
    assert.ok(eventIds.includes("fct_turn_a_running_2"));
    assert.equal(eventIds.includes("fct_turn_a_completed_after"), false);
    assert.equal(eventIds.includes("fct_qsn_prior"), false);
    assert.equal(eventIds.includes("fct_att_inline"), false);
    assert.equal(eventIds.includes("fct_ticket_overlap"), false);

    // Partial turn in window can still be queried in full by original turnId.
    const fullTurnHistoryRes = await app.request(
      "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_a_span",
      { headers: readHeaders() },
    );
    assert.equal(fullTurnHistoryRes.status, 200);
    const fullTurnHistory = hubExecutionEventsPageResponseSchema.parse(
      await fullTurnHistoryRes.json(),
    );
    assert.deepStrictEqual(
      fullTurnHistory.items.map((item) => item.factId).toSorted(),
      [
        "fct_turn_a_completed_after",
        "fct_turn_a_running_1",
        "fct_turn_a_running_2",
      ],
    );

    // 3. Export execution window for node-a inside [tWinStart, tWinEnd].
    const exportQs = new URLSearchParams({
      nodeId: "node-a",
      from: tWinStart,
      to: tWinEnd,
    });
    const exportRes = await app.request(
      `/api/v2/export/execution?${exportQs.toString()}`,
      { headers: readHeaders() },
    );
    assert.equal(exportRes.status, 200);
    assert.equal(
      exportRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
    const records: ArchiveExportRecord[] = (await exportRes.text())
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));

    // No node-b records and no ticket_graph_observation leaked.
    assert.equal(
      records.some(
        (r) => r.recordType === "session_observation" && r.nodeId === "node-b",
      ),
      false,
    );
    assert.equal(
      records.some((r) => "factId" in r && r.factId === "fct_ticket_overlap"),
      false,
    );

    // Exactly one session context record, one turn context record, two tool_call context records (with child linkage).
    assert.equal(records.filter((r) => r.recordType === "session").length, 1);
    const turnRecords = records.filter((r) => r.recordType === "turn");
    assert.equal(turnRecords.length, 1);
    assert.equal(turnRecords[0]?.daemonVersion, "0.3.0-test");
    assert.deepStrictEqual(turnRecords[0]?.requestedTarget, {
      harness: "codex",
      model: "gpt-5",
      effort: "medium",
    });
    // Neither session.observedTarget nor later catalog may backfill the turn's observedTarget.
    assert.equal(turnRecords[0]?.observedTarget, undefined);

    const parentTool = records.find(
      (r) => r.recordType === "tool_call" && r.toolCallId === "call_parent",
    );
    assert.ok(
      parentTool !== undefined && parentTool.recordType === "tool_call",
    );
    assert.deepStrictEqual(parentTool.childToolCallIds, ["call_child"]);

    // Both session_state observations, worktree_reclamation, both turn_observations, delayed transcript, and tool changes are preserved.
    assert.equal(
      records.filter((r) => r.recordType === "session_observation").length,
      2,
    );
    assert.equal(
      records.filter((r) => r.recordType === "worktree_reclamation").length,
      1,
    );
    assert.deepStrictEqual(
      records
        .filter((r) => r.recordType === "turn_observation")
        .map((r) => r.factId)
        .toSorted(),
      ["fct_turn_a_running_1", "fct_turn_a_running_2"],
    );
    assert.equal(
      records.filter((r) => r.recordType === "tool_call_observation").length,
      3,
    );

    // Both byte-identical transcript entries are preserved separately; none embeds usageLedger.
    const txEntries = records.filter(
      (r) => r.recordType === "transcript_entry",
    );
    assert.equal(txEntries.length, 4);
    for (const tx of txEntries) {
      assert.equal("usageLedger" in tx, false);
    }
    const identicalA = txEntries.find((e) => e.entryId === "ent_a_same_1");
    const identicalB = txEntries.find((e) => e.entryId === "ent_a_same_2");
    assert.equal(identicalA?.contentText, sameText);
    assert.equal(identicalB?.contentText, sameText);
    assert.notEqual(identicalA?.factId, identicalB?.factId);

    // Attachment relativeExportPath is normalized to a safe attachments/* path (never transcript.jsonl).
    const attTx = txEntries.find((e) => e.entryId === "ent_a_att");
    assert.equal(
      attTx?.attachment?.relativeExportPath,
      buildSafeAttachmentExportPath(
        "att_exec_inline",
        "../escape/evidence.bin",
      ),
    );

    // Single unique usage_ledger preserves 0 vs undefined and pulls in the referenced pre-window quota_snapshot exactly once.
    const ledgers = records.filter((r) => r.recordType === "usage_ledger");
    assert.equal(ledgers.length, 1);
    assert.equal(ledgers[0]?.ledgerId, "ldg_a_sparse");
    assert.equal(ledgers[0]?.tokens?.inputTokens, 0);
    assert.equal(ledgers[0]?.tokens?.outputTokens, undefined);
    assert.equal(ledgers[0]?.cost?.rawAmount, 0);

    const quotas = records.filter((r) => r.recordType === "quota_snapshot");
    assert.equal(quotas.length, 1);
    assert.equal(quotas[0]?.snapshotId, "qsn_prior_ref");
    assert.equal(quotas[0]?.observedAt, tBefore);

    // 4. Empty window returns 0-byte 200 NDJSON stream; removed legacy route returns 404 with v2 header.
    const emptyRes = await app.request(
      `/api/v2/export/execution?from=${encodeURIComponent("2025-01-01T00:00:00Z")}&to=${encodeURIComponent("2025-01-01T01:00:00Z")}`,
      { headers: readHeaders() },
    );
    assert.equal(emptyRes.status, 200);
    assert.equal(await emptyRes.text(), "");

    const oldRoute = await app.request("/api/v2/export/jsonl", {
      headers: readHeaders(),
    });
    assert.equal(oldRoute.status, 404);
    assert.equal(
      oldRoute.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );
  });

  void it("filters execution-events by recordKind and session-scoped toolCallId, binds cursors to all filters, preserves out-of-order/dedup/restart history without regression, and removes duplicate history routes", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-exec-unified-"));
    const dbPath = path.join(dir, "hub.sqlite");
    let storage = new HubStorage({ dbPath });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    let app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    const t0 = "2026-12-11T10:00:00.000Z";
    const t1 = "2026-12-11T10:00:05.000Z";
    const t2 = "2026-12-11T10:00:10.000Z";
    const target = { harness: "codex", model: "gpt-5", effort: "medium" };

    const sesAOpen = makeSession({
      sessionId: "ses_u_a",
      nodeId: "node-a",
      lifecycle: "open",
      updatedAt: t0,
      createdAt: t0,
      turnCount: 1,
      latestTurnId: "trn_u_a",
      latestTurnStatus: "running",
    });
    const sesAClose = makeSession({
      sessionId: "ses_u_a",
      nodeId: "node-a",
      lifecycle: "closed",
      updatedAt: t1,
      createdAt: t0,
      closedAt: t1,
      turnCount: 1,
      latestTurnId: "trn_u_a",
      latestTurnStatus: "completed",
      workspace: {
        mode: "worktree",
        requestedCwd: "/repo",
        effectiveCwd: "/wt/ses_u_a",
        repoRoot: "/repo",
        worktreePath: "/wt/ses_u_a",
        baseCommit: "1111111111111111111111111111111111111111",
        keepWorktree: false,
        worktreeRetained: true,
        worktreeRetainedReason: "shared_in_use",
        worktreeRetainedDetail: "Shared reviewer active.",
      },
    });
    const sesBOpen = makeSession({
      sessionId: "ses_u_b",
      nodeId: "node-b",
      lifecycle: "open",
      updatedAt: t0,
      createdAt: t0,
      turnCount: 1,
      latestTurnId: "trn_u_b",
      latestTurnStatus: "running",
    });

    const turnCompleted: Turn = {
      turnId: "trn_u_a",
      sessionId: "ses_u_a",
      turnSeq: 1,
      status: "completed",
      replyDeliveryStatus: "delivered",
      requestedTarget: target,
      effortSelection: "explicit",
      resultText: "done",
      hasTranscriptGap: false,
      startedAt: t0,
      endedAt: t1,
    };
    const turnLateRunningA: Turn = {
      turnId: "trn_u_a",
      sessionId: "ses_u_a",
      turnSeq: 1,
      status: "running",
      replyDeliveryStatus: "pending",
      requestedTarget: target,
      effortSelection: "explicit",
      promptText: "run check",
      hasTranscriptGap: false,
      startedAt: t0,
    };
    const turnLateStoppingB: Turn = {
      turnId: "trn_u_a",
      sessionId: "ses_u_a",
      turnSeq: 1,
      status: "stopping",
      replyDeliveryStatus: "pending",
      requestedTarget: target,
      effortSelection: "explicit",
      promptText: "run check",
      hasTranscriptGap: false,
      startedAt: t0,
    };

    const makeTool = (
      sessionId: string,
      turnId: string,
      status: ToolCall["status"],
      endedAt?: string,
    ): ToolCall => ({
      toolCallId: "call_shared",
      sessionId,
      turnId,
      toolName: "shell",
      status,
      completeness: status === "started" ? "unknown" : "complete",
      startedAt: t0,
      ...(endedAt !== undefined ? { endedAt } : {}),
    });

    // Terminal observations arrive FIRST for both turn and tool call.
    const batch1Facts: ArchiveFact[] = [
      makeArchiveFact({
        factId: "fct_u_ses_a_close",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_u_a" },
        payload: sesAClose,
      }),
      makeArchiveFact({
        factId: "fct_u_reclaim_a",
        factType: "worktree_reclamation",
        nodeId: "node-a",
        observedAt: t2,
        subject: { sessionId: "ses_u_a" },
        payload: {
          worktreePath: "/wt/ses_u_a",
          repoRoot: "/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: t2,
            commitHash: "2222222222222222222222222222222222222222",
            preservedGitRef: "refs/star/sessions/ses_u_a",
          },
        },
      }),
      makeArchiveFact({
        factId: "fct_u_trn_a_done",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: { sessionId: "ses_u_a", turnId: "trn_u_a" },
        payload: turnCompleted,
      }),
      makeArchiveFact({
        factId: "fct_u_tool_a_done",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: "ses_u_a",
          turnId: "trn_u_a",
          toolCallId: "call_shared",
        },
        payload: makeTool("ses_u_a", "trn_u_a", "completed", t1),
      }),
      makeArchiveFact({
        factId: "fct_u_tx_a_tool",
        factType: "transcript_entry",
        nodeId: "node-a",
        observedAt: t1,
        subject: {
          sessionId: "ses_u_a",
          turnId: "trn_u_a",
          entryId: "ent_u_a_tool",
        },
        payload: {
          entryId: "ent_u_a_tool",
          sessionId: "ses_u_a",
          turnId: "trn_u_a",
          sequence: 1,
          observedAt: t1,
          source: "harness",
          kind: "tool_call",
          role: "standalone",
          toolCallId: "call_shared",
          completeness: "complete",
          contentText: "ok from session a",
          byteLength: Buffer.byteLength("ok from session a", "utf8"),
        },
      }),
    ];
    const ingest1 = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t2,
        blobs: [],
        facts: batch1Facts,
      }),
    });
    assert.equal(ingest1.status, 200);

    // Late intermediate observations (including two turn facts at exact same t0) arrive afterwards.
    const lateFactsA: ArchiveFact[] = [
      makeArchiveFact({
        factId: "fct_u_ses_a_open",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: "ses_u_a" },
        payload: sesAOpen,
      }),
      makeArchiveFact({
        factId: "fct_u_trn_a_stop_b",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: "ses_u_a", turnId: "trn_u_a" },
        payload: turnLateStoppingB,
      }),
      makeArchiveFact({
        factId: "fct_u_trn_a_run_a",
        factType: "turn_observation",
        nodeId: "node-a",
        observedAt: t0,
        subject: { sessionId: "ses_u_a", turnId: "trn_u_a" },
        payload: turnLateRunningA,
      }),
      makeArchiveFact({
        factId: "fct_u_tool_a_start",
        factType: "tool_call_observation",
        nodeId: "node-a",
        observedAt: t0,
        subject: {
          sessionId: "ses_u_a",
          turnId: "trn_u_a",
          toolCallId: "call_shared",
        },
        payload: makeTool("ses_u_a", "trn_u_a", "started"),
      }),
    ];
    const ingest2 = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t2,
        blobs: [],
        facts: lateFactsA,
      }),
    });
    assert.equal(ingest2.status, 200);

    // Duplicate replay must not create duplicate history entries.
    const replayRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-a",
        sentAt: t2,
        blobs: [],
        facts: [batch1Facts[2]!, lateFactsA[2]!],
      }),
    });
    assert.equal(replayRes.status, 200);
    const replayAck = hubIngestBatchAckSchema.parse(await replayRes.json());
    assert.deepStrictEqual(
      replayAck.acked.map((a) => a.disposition),
      ["duplicate_same_content", "duplicate_same_content"],
    );

    // Session B on node-b uses the exact same toolCallId ("call_shared").
    const ingestB = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: ingestHeaders(),
      body: JSON.stringify({
        nodeId: "node-b",
        sentAt: t2,
        blobs: [],
        facts: [
          makeArchiveFact({
            factId: "fct_u_ses_b_open",
            factType: "session_state",
            nodeId: "node-b",
            observedAt: t0,
            subject: { sessionId: "ses_u_b" },
            payload: sesBOpen,
          }),
          makeArchiveFact({
            factId: "fct_u_tool_b_fail",
            factType: "tool_call_observation",
            nodeId: "node-b",
            observedAt: t1,
            subject: {
              sessionId: "ses_u_b",
              turnId: "trn_u_b",
              toolCallId: "call_shared",
            },
            payload: makeTool("ses_u_b", "trn_u_b", "failed", t1),
          }),
        ],
      }),
    });
    assert.equal(ingestB.status, 200);

    // Restart Hub storage to verify persistence after source node stops.
    storage.close();
    storage = new HubStorage({ dbPath });
    app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    // Reject toolCallId without sessionId and unknown query keys.
    const missingSession = await app.request(
      "/api/v2/execution-events?toolCallId=call_shared",
      { headers: readHeaders() },
    );
    assert.equal(missingSession.status, 400);
    assert.equal(
      missingSession.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
      HUB_ARCHIVE_PROTOCOL_VERSION,
    );

    const unknownKey = await app.request(
      "/api/v2/execution-events?bogusParam=1",
      { headers: readHeaders() },
    );
    assert.equal(unknownKey.status, 400);

    // Same-timestamp turn_observation tie-break order (observed_at_ms ASC, fact_id ASC) + cursor binding.
    const trnP1Res = await app.request(
      "/api/v2/execution-events?recordKind=turn_observation&turnId=trn_u_a&limit=1",
      { headers: readHeaders() },
    );
    assert.equal(trnP1Res.status, 200);
    const trnP1 = hubExecutionEventsPageResponseSchema.parse(
      await trnP1Res.json(),
    );
    assert.deepStrictEqual(
      trnP1.items.map((i) => i.factId),
      ["fct_u_trn_a_run_a"],
    );
    assert.ok(trnP1.nextCursor !== undefined);

    // Mixing cursor across ANY altered filter must return 400.
    for (const mismatchedQuery of [
      `recordKind=session_state&turnId=trn_u_a&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&nodeId=node-a&turnId=trn_u_a&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&sessionId=ses_u_a&turnId=trn_u_a&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&turnId=trn_u_b&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&sessionId=ses_u_a&toolCallId=call_shared&turnId=trn_u_a&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&turnId=trn_u_a&from=${encodeURIComponent(t0)}&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
      `recordKind=turn_observation&turnId=trn_u_a&to=${encodeURIComponent(t2)}&cursor=${encodeURIComponent(trnP1.nextCursor)}`,
    ]) {
      const bad = await app.request(
        `/api/v2/execution-events?${mismatchedQuery}`,
        { headers: readHeaders() },
      );
      assert.equal(bad.status, 400, `Expected 400 for ${mismatchedQuery}`);
    }

    const trnAll: HubExecutionEventItem[] = [...trnP1.items];
    let cur: string | undefined = trnP1.nextCursor;
    while (cur !== undefined) {
      const nextRes = await app.request(
        `/api/v2/execution-events?recordKind=turn_observation&turnId=trn_u_a&limit=1&cursor=${encodeURIComponent(cur)}`,
        { headers: readHeaders() },
      );
      assert.equal(nextRes.status, 200);
      const nextPage = hubExecutionEventsPageResponseSchema.parse(
        await nextRes.json(),
      );
      trnAll.push(...nextPage.items);
      cur = nextPage.nextCursor;
    }
    assert.deepStrictEqual(
      trnAll.map((i) => i.factId),
      ["fct_u_trn_a_run_a", "fct_u_trn_a_stop_b", "fct_u_trn_a_done"],
    );

    // Current turn, session, and tool views must NOT regress.
    const turnDetail = hubTurnDetailResponseSchema.parse(
      await (
        await app.request("/api/v2/turns/trn_u_a", { headers: readHeaders() })
      ).json(),
    );
    assert.equal(turnDetail.turn.status, "completed");

    const sessionDetail = hubSessionDetailResponseSchema.parse(
      await (
        await app.request("/api/v2/sessions/ses_u_a", {
          headers: readHeaders(),
        })
      ).json(),
    );
    assert.equal(sessionDetail.session.lifecycle, "closed");
    assert.equal(sessionDetail.session.workspace.worktreeRetained, false);
    assert.equal(
      sessionDetail.session.workspace.reclamation?.commitHash,
      "2222222222222222222222222222222222222222",
    );

    // Session history via execution-events keeps close snapshot and reclamation separately.
    const sesEvents = hubExecutionEventsPageResponseSchema.parse(
      await (
        await app.request("/api/v2/execution-events?sessionId=ses_u_a", {
          headers: readHeaders(),
        })
      ).json(),
    );
    const closeEvt = sesEvents.items.find(
      (i) => i.factId === "fct_u_ses_a_close",
    );
    const reclaimEvt = sesEvents.items.find(
      (i) => i.factId === "fct_u_reclaim_a",
    );
    assert.ok(closeEvt !== undefined && reclaimEvt !== undefined);
    assert.equal(closeEvt.factType, "session_state");
    assert.equal(reclaimEvt.factType, "worktree_reclamation");
    assert.equal(
      (closeEvt.payload as { workspace: { worktreeRetained: boolean } })
        .workspace.worktreeRetained,
      true,
    );

    // Same toolCallId across two sessions is strictly isolated and surfaces top-level toolCallId.
    const toolAAll = hubExecutionEventsPageResponseSchema.parse(
      await (
        await app.request(
          "/api/v2/execution-events?sessionId=ses_u_a&toolCallId=call_shared",
          { headers: readHeaders() },
        )
      ).json(),
    );
    assert.deepStrictEqual(
      toolAAll.items.map((i) => [i.factId, i.factType, i.toolCallId]),
      [
        ["fct_u_tool_a_start", "tool_call_observation", "call_shared"],
        ["fct_u_tool_a_done", "tool_call_observation", "call_shared"],
        ["fct_u_tx_a_tool", "transcript_entry", "call_shared"],
      ],
    );

    const toolBObs = hubExecutionEventsPageResponseSchema.parse(
      await (
        await app.request(
          "/api/v2/execution-events?recordKind=tool_call_observation&sessionId=ses_u_b&toolCallId=call_shared",
          { headers: readHeaders() },
        )
      ).json(),
    );
    assert.deepStrictEqual(
      toolBObs.items.map((i) => [i.factId, i.sessionId, i.toolCallId]),
      [["fct_u_tool_b_fail", "ses_u_b", "call_shared"]],
    );

    // Valid no-match returns 200 empty list; single-object details return 404.
    const emptyFilter = await app.request(
      "/api/v2/execution-events?sessionId=ses_nonexistent&toolCallId=call_shared",
      { headers: readHeaders() },
    );
    assert.equal(emptyFilter.status, 200);
    assert.deepStrictEqual(
      hubExecutionEventsPageResponseSchema.parse(await emptyFilter.json()),
      { items: [] },
    );
    assert.equal(
      (
        await app.request("/api/v2/sessions/ses_nonexistent", {
          headers: readHeaders(),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request("/api/v2/turns/trn_nonexistent", {
          headers: readHeaders(),
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await app.request(
          "/api/v2/sessions/ses_u_a/tool?toolCallId=missing_call",
          { headers: readHeaders() },
        )
      ).status,
      404,
    );

    // Removed duplicate endpoints return 404 with protocol header.
    for (const removedPath of [
      "/api/v2/sessions/ses_u_a/history",
      "/api/v2/turns/trn_u_a/history",
      "/api/v2/sessions/ses_u_a/tool/history?toolCallId=call_shared",
      "/api/v2/turns/trn_u_a/tool/history?toolCallId=call_shared",
    ]) {
      const removedRes = await app.request(removedPath, {
        headers: readHeaders(),
      });
      assert.equal(removedRes.status, 404, `Expected 404 for ${removedPath}`);
      assert.equal(
        removedRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
    }
  });
});
