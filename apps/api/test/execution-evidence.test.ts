import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  hubIngestBatchAckSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubQuotasResponseSchema,
  hubTurnDetailResponseSchema,
  ledgerPageResponseSchema,
  turnsPageResponseSchema,
  type AgentSession,
  type DaemonDiagnostics,
  type QuotaSnapshot,
  type RawCatalog,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import { buildTestBatch } from "./support/archive-facts.ts";

const INGEST_TOKEN = "ingest-exec-evidence-token";
const READ_TOKEN = "read-exec-evidence-token";

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function makeTempHub(dbFileName = "hub-v2.sqlite") {
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-exec-ev-"));
  const dbPath = path.join(dir, dbFileName);
  const open = () => {
    const storage = new HubStorage({ dbPath });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    return { storage, app };
  };
  let current = open();
  return {
    dbPath,
    get app() {
      return current.app;
    },
    get storage() {
      return current.storage;
    },
    restart() {
      current.storage.close();
      current = open();
    },
    cleanup() {
      current.storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeSession(overrides: Partial<AgentSession> = {}): AgentSession {
  const now = "2026-12-20T01:00:00.000Z";
  return {
    sessionId: "ses_ev_1",
    nodeId: "node-ev-1",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: {
      harness: "opencode",
      model: "vendor/requested-model",
      effort: "high",
    },
    effortSelection: "explicit",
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
    ...overrides,
  };
}

void describe("Hub API execution evidence, sparse ledger, quotas, and node telemetry", () => {
  void it("preserves requestedTarget, effortSelection, daemonVersion, and per-turn observedTarget without backfilling missing fields or regressing settled turns", async () => {
    const hub = makeTempHub();
    try {
      const t0 = "2026-12-20T01:00:00.000Z";
      const t1 = "2026-12-20T01:01:00.000Z";
      const t2 = "2026-12-20T01:02:00.000Z";
      const t3 = "2026-12-20T01:03:00.000Z";
      const t4 = "2026-12-20T01:04:00.000Z";

      // Session carries full observedTarget from later turn 2; turn 1 only observed model.
      const session = makeSession({
        observedTarget: {
          harnessVersion: "2.9.0",
          provider: "provider-b",
          model: "vendor/observed-turn-2",
          effort: "low",
          nativeSessionId: "nat_ev_1",
        },
        latestTurnId: "trn_ev_2",
        latestTurnStatus: "completed",
        updatedAt: t3,
      });

      const turn1CompletedWithoutDaemonVersion: Turn = {
        turnId: "trn_ev_1",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: {
          harness: "opencode",
          model: "vendor/requested-model",
          effort: "high",
        },
        effortSelection: "explicit",
        observedTarget: {
          model: "vendor/observed-turn-1",
        },
        promptText: "First turn prompt",
        resultText: "First turn reply",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t1,
      };

      const turn1LateRunningWithDaemonVersion: Turn = {
        turnId: "trn_ev_1",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "running",
        replyDeliveryStatus: "pending",
        daemonVersion: "0.2.0",
        requestedTarget: {
          harness: "opencode",
          model: "vendor/requested-model",
          effort: "high",
        },
        effortSelection: "explicit",
        promptText: "First turn prompt",
        hasTranscriptGap: false,
        startedAt: t0,
      };

      const turn2Completed: Turn = {
        turnId: "trn_ev_2",
        sessionId: session.sessionId,
        turnSeq: 2,
        status: "completed",
        replyDeliveryStatus: "no_reply_body",
        daemonVersion: "0.2.1",
        requestedTarget: {
          harness: "opencode",
          model: "vendor/requested-model",
        },
        effortSelection: "harness_default",
        observedTarget: {
          harnessVersion: "2.9.0",
          provider: "provider-b",
          model: "vendor/observed-turn-2",
          effort: "low",
          nativeSessionId: "nat_ev_1",
        },
        promptText: "Second turn prompt",
        hasTranscriptGap: false,
        startedAt: t2,
        endedAt: t3,
      };

      const ingestRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId: session.nodeId,
            sentAt: t4,
            sessions: [{ session }],
            turns: [
              {
                factId: "fct_trn_ev_1_done",
                observedAt: t1,
                turn: turn1CompletedWithoutDaemonVersion,
              },
              {
                factId: "fct_trn_ev_1_late_run",
                observedAt: t0,
                turn: turn1LateRunningWithDaemonVersion,
              },
              {
                factId: "fct_trn_ev_2_done",
                observedAt: t3,
                turn: turn2Completed,
              },
            ],
            catalog: {
              nodeId: session.nodeId,
              observedAt: t4,
              harnesses: [
                {
                  harness: "opencode",
                  status: "ready",
                  version: "3.0.0",
                  observedAt: t4,
                },
              ],
              models: [
                {
                  harness: "opencode",
                  model: "vendor/later-catalog-model",
                  provider: "provider-later",
                  supportedEfforts: ["low", "high"],
                  defaultEffort: "low",
                  enabled: true,
                  observedAt: t4,
                },
              ],
            },
            diagnostics: {
              nodeId: session.nodeId,
              pid: 1234,
              startedAt: t0,
              observedAt: t4,
              tracingEnabled: false,
              workerPool: {
                hits: 0,
                misses: 1,
                evictions: 0,
                managedProcesses: [],
              },
              phaseTimingsMs: {},
              storage: { dbBytes: 1024, blobBytes: 0, capacityBlocked: false },
              outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 3 },
              harnesses: [
                {
                  harness: "opencode",
                  status: "ready",
                  version: "3.1.0",
                  observedAt: t4,
                },
              ],
              transcriptGapsCount: 0,
            },
          }),
        ),
      });
      const ingestBodyText = await ingestRes.text();
      assert.equal(ingestRes.status, 200, ingestBodyText);
      const ack = hubIngestBatchAckSchema.parse(JSON.parse(ingestBodyText));
      assert.equal(ack.acked.length, 4);
      assert.equal(ack.conflicts.length, 0);

      // Conflicting daemonVersion on same turnId must be rejected with OBJECT_INVARIANT_CONFLICT.
      const conflictRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId: session.nodeId,
            sentAt: t4,
            turns: [
              {
                factId: "fct_trn_ev_1_bad_daemon_ver",
                observedAt: t1,
                turn: {
                  ...turn1CompletedWithoutDaemonVersion,
                  daemonVersion: "9.9.9",
                },
              },
            ],
          }),
        ),
      });
      assert.equal(conflictRes.status, 409);
      const conflictAck = hubIngestBatchAckSchema.parse(
        await conflictRes.json(),
      );
      assert.equal(
        conflictAck.conflicts[0]?.reason,
        "OBJECT_INVARIANT_CONFLICT",
      );

      // Restart Hub and verify full readback without cross-turn, session, or catalog/diagnostics backfill.
      hub.restart();

      const turn1Res = await hub.app.request("/api/v2/turns/trn_ev_1", {
        headers: authHeaders(READ_TOKEN),
      });
      assert.equal(turn1Res.status, 200);
      assert.equal(turn1Res.headers.get("x-star-archive-protocol"), "2");
      const turn1Detail = hubTurnDetailResponseSchema.parse(
        await turn1Res.json(),
      );
      assert.equal(turn1Detail.turn.status, "completed");
      assert.equal(turn1Detail.turn.daemonVersion, "0.2.0");
      assert.deepStrictEqual(turn1Detail.turn.requestedTarget, {
        harness: "opencode",
        model: "vendor/requested-model",
        effort: "high",
      });
      assert.equal(turn1Detail.turn.effortSelection, "explicit");
      assert.deepStrictEqual(turn1Detail.turn.observedTarget, {
        model: "vendor/observed-turn-1",
      });

      const turnsRes = await hub.app.request(
        "/api/v2/sessions/ses_ev_1/turns",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turnsRes.status, 200);
      const turnsPage = turnsPageResponseSchema.parse(await turnsRes.json());
      assert.equal(turnsPage.items.length, 2);
      assert.equal(turnsPage.items[0]?.daemonVersion, "0.2.0");
      assert.equal(
        turnsPage.items[0]?.observedTarget?.harnessVersion,
        undefined,
      );
      assert.equal(turnsPage.items[1]?.daemonVersion, "0.2.1");
      assert.equal(turnsPage.items[1]?.effortSelection, "harness_default");
      assert.equal(turnsPage.items[1]?.observedTarget?.harnessVersion, "2.9.0");
      assert.equal(turnsPage.items[1]?.observedTarget?.provider, "provider-b");
    } finally {
      hub.cleanup();
    }
  });

  void it("serves paginated quota snapshot history via GET /api/v2/quotas ordered by observedAt ASC, snapshotId ASC with unknown scope preserved and strict auth/cursor/range validation", async () => {
    const hub = makeTempHub();
    try {
      const snaps: QuotaSnapshot[] = [
        {
          snapshotId: "qta_01_early",
          nodeId: "node-q1",
          harness: "codex",
          observedAt: "2026-12-20T01:00:00.000Z",
          windows: [
            {
              scope: "unknown",
              windowKey: "rolling-window",
              limited: false,
            },
          ],
        },
        {
          snapshotId: "qta_02_tie_a",
          nodeId: "node-q1",
          harness: "opencode",
          observedAt: "2026-12-20T09:05:00.000+08:00", // 01:05:00Z
          rateLimitError: "429 retry later",
          windows: [
            {
              scope: "provider",
              provider: "prov-x",
              windowKey: "5h",
              usedPercent: 100,
              remainingPercent: 0,
              limited: true,
              resetsAt: "2026-12-20T06:00:00.000Z",
            },
          ],
        },
        {
          snapshotId: "qta_03_tie_b",
          nodeId: "node-q1",
          harness: "codex",
          observedAt: "2026-12-20T01:05:00.000Z", // ties with qta_02_tie_a
          windows: [
            {
              scope: "account",
              windowKey: "daily",
              usedPercent: 0,
              remainingPercent: 100,
              limited: false,
            },
          ],
        },
        {
          snapshotId: "qta_04_other_node",
          nodeId: "node-q2",
          harness: "codex",
          observedAt: "2026-12-20T01:10:00.000Z",
          authError: "reauth required",
          windows: [],
        },
      ];

      for (const [nodeId, subset] of [
        ["node-q1", snaps.slice(0, 3)],
        ["node-q2", snaps.slice(3)],
      ] as const) {
        const res = await hub.app.request("/api/v2/ingest/batch", {
          method: "POST",
          headers: {
            ...authHeaders(INGEST_TOKEN),
            "content-type": "application/json",
          },
          body: JSON.stringify(
            buildTestBatch({
              nodeId,
              sentAt: "2026-12-20T01:20:00.000Z",
              quotaSnapshots: subset,
            }),
          ),
        });
        assert.equal(res.status, 200);
      }

      // Auth isolation checks.
      assert.equal((await hub.app.request("/api/v2/quotas")).status, 401);
      assert.equal(
        (
          await hub.app.request("/api/v2/quotas", {
            headers: authHeaders(INGEST_TOKEN),
          })
        ).status,
        403,
      );

      // Restart Hub and paginate across all 4 historical snapshots with limit=2.
      hub.restart();

      const page1Res = await hub.app.request("/api/v2/quotas?limit=2", {
        headers: authHeaders(READ_TOKEN),
      });
      assert.equal(page1Res.status, 200);
      assert.equal(page1Res.headers.get("x-star-archive-protocol"), "2");
      const page1 = hubQuotasResponseSchema.parse(await page1Res.json());
      assert.deepStrictEqual(
        page1.items.map((s) => s.snapshotId),
        ["qta_01_early", "qta_02_tie_a"],
      );
      assert.equal(page1.items[0]?.windows[0]?.scope, "unknown");
      assert.equal(page1.items[0]?.windows[0]?.provider, undefined);
      assert.equal(page1.items[0]?.windows[0]?.pool, undefined);
      assert.equal(page1.items[0]?.windows[0]?.resetsAt, undefined);
      assert.equal(page1.items[1]?.rateLimitError, "429 retry later");
      assert.equal(page1.items[1]?.windows[0]?.remainingPercent, 0);
      assert.ok(page1.nextCursor !== undefined);

      const page2Res = await hub.app.request(
        `/api/v2/quotas?limit=2&cursor=${encodeURIComponent(page1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(page2Res.status, 200);
      const page2 = hubQuotasResponseSchema.parse(await page2Res.json());
      assert.deepStrictEqual(
        page2.items.map((s) => s.snapshotId),
        ["qta_03_tie_b", "qta_04_other_node"],
      );
      assert.equal(page2.items[0]?.windows[0]?.usedPercent, 0);
      assert.equal(page2.items[1]?.authError, "reauth required");
      assert.equal(page2.nextCursor, undefined);

      // Node + harness + closed [from, to] filter check.
      const filteredRes = await hub.app.request(
        `/api/v2/quotas?nodeId=node-q1&harness=codex&from=${encodeURIComponent("2026-12-20T01:05:00.000Z")}&to=${encodeURIComponent("2026-12-20T01:05:00.000Z")}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(filteredRes.status, 200);
      const filtered = hubQuotasResponseSchema.parse(await filteredRes.json());
      assert.deepStrictEqual(
        filtered.items.map((s) => s.snapshotId),
        ["qta_03_tie_b"],
      );

      // Invalid range and cursor checks return 400.
      const invertedRange = await hub.app.request(
        `/api/v2/quotas?from=${encodeURIComponent("2026-12-20T02:00:00.000Z")}&to=${encodeURIComponent("2026-12-20T01:00:00.000Z")}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(invertedRange.status, 400);

      const wrongKindCursor = Buffer.from(
        JSON.stringify({ kind: "nodes", nodeId: "node-q1" }),
        "utf8",
      ).toString("base64url");
      const badCursor = await hub.app.request(
        `/api/v2/quotas?cursor=${encodeURIComponent(wrongKindCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(badCursor.status, 400);
    } finally {
      hub.cleanup();
    }
  });

  void it("preserves sparse usage ledger zero-vs-missing cost, deduplicates retries, and rejects conflicting ledger_id across different factIds", async () => {
    const hub = makeTempHub();
    try {
      const nodeId = "node-ldg-ev";
      const t0 = "2026-12-20T03:00:00.000Z";
      const t1 = "2026-12-20T03:01:00.000Z";
      const session = makeSession({
        sessionId: "ses_ldg_ev",
        nodeId,
        turnCount: 2,
        latestTurnId: "trn_ldg_ev_2",
        latestTurnStatus: "completed",
      });
      const turn1: Turn = {
        turnId: "trn_ldg_ev_1",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "completed",
        daemonVersion: "0.2.0",
        replyDeliveryStatus: "delivered",
        requestedTarget: session.executionTarget,
        effortSelection: "explicit",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t1,
      };
      const turn2: Turn = {
        turnId: "trn_ldg_ev_2",
        sessionId: session.sessionId,
        turnSeq: 2,
        status: "completed",
        daemonVersion: "0.2.0",
        replyDeliveryStatus: "delivered",
        requestedTarget: session.executionTarget,
        effortSelection: "explicit",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t1,
      };

      const entryZeroCost: UsageLedgerEntry = {
        ledgerId: "ldg_ev_cost_zero",
        nodeId,
        sessionId: session.sessionId,
        turnId: turn1.turnId,
        harness: "opencode",
        observedAt: t1,
        tokens: { inputTokens: 10 },
        cost: {
          rawAmount: 0,
          currency: "USD",
          source: "harness_reported_actual",
        },
      };
      const entryMissingCost: UsageLedgerEntry = {
        ledgerId: "ldg_ev_cost_missing",
        nodeId,
        sessionId: session.sessionId,
        turnId: turn2.turnId,
        harness: "opencode",
        observedAt: t1,
        tokens: { outputTokens: 7 },
        usageIncomplete: true,
      };

      const batch = buildTestBatch({
        nodeId,
        sentAt: t1,
        sessions: [{ session }],
        turns: [{ turn: turn1 }, { turn: turn2 }],
        transcriptEntries: [1, 2, 3].map((seq) => ({
          entry: {
            entryId: `ent_ldg_ev_${String(seq)}`,
            sessionId: session.sessionId,
            sequence: seq,
            turnId: turn1.turnId,
            observedAt: t1,
            source: "harness",
            harness: "opencode",
            kind: "assistant_message",
            role: "delta",
            byteLength: 0,
            completeness: "complete",
          },
        })),
        usageLedger: [
          { factId: "fct_ldg_zero_1", entry: entryZeroCost },
          { factId: "fct_ldg_missing_1", entry: entryMissingCost },
        ],
      });

      const firstRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(batch),
      });
      assert.equal(firstRes.status, 200);

      // Exact retry is acknowledged as duplicate_same_content without duplicating rows.
      const retryRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(batch),
      });
      assert.equal(retryRes.status, 200);
      const retryAck = hubIngestBatchAckSchema.parse(await retryRes.json());
      assert.ok(
        retryAck.acked.every(
          (item) => item.disposition === "duplicate_same_content",
        ),
      );

      // Re-using ledgerId under a different factId conflicts and preserves the original.
      const conflictRes = await hub.app.request("/api/v2/ingest/batch", {
        method: "POST",
        headers: {
          ...authHeaders(INGEST_TOKEN),
          "content-type": "application/json",
        },
        body: JSON.stringify(
          buildTestBatch({
            nodeId,
            sentAt: t1,
            usageLedger: [
              {
                factId: "fct_ldg_zero_dup_id",
                entry: {
                  ...entryZeroCost,
                  tokens: { inputTokens: 999 },
                },
              },
            ],
          }),
        ),
      });
      assert.equal(conflictRes.status, 409);
      const conflictAck = hubIngestBatchAckSchema.parse(
        await conflictRes.json(),
      );
      assert.equal(
        conflictAck.conflicts[0]?.reason,
        "OBJECT_INVARIANT_CONFLICT",
      );

      const turn1LedgerRes = await hub.app.request(
        "/api/v2/turns/trn_ldg_ev_1/ledger",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turn1LedgerRes.status, 200);
      const turn1Ledger = ledgerPageResponseSchema.parse(
        await turn1LedgerRes.json(),
      );
      assert.equal(turn1Ledger.items.length, 1);
      assert.equal(turn1Ledger.items[0]?.cost?.rawAmount, 0);
      assert.equal(turn1Ledger.items[0]?.tokens?.inputTokens, 10);
      assert.equal(turn1Ledger.items[0]?.tokens?.outputTokens, undefined);

      const turn2LedgerRes = await hub.app.request(
        "/api/v2/turns/trn_ldg_ev_2/ledger",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turn2LedgerRes.status, 200);
      const turn2Ledger = ledgerPageResponseSchema.parse(
        await turn2LedgerRes.json(),
      );
      assert.equal(turn2Ledger.items.length, 1);
      assert.equal(turn2Ledger.items[0]?.cost, undefined);
      assert.equal(turn2Ledger.items[0]?.tokens?.inputTokens, undefined);
      assert.equal(turn2Ledger.items[0]?.tokens?.outputTokens, 7);
    } finally {
      hub.cleanup();
    }
  });

  void it("advances heartbeat monotonically while rejecting stale diagnostics/catalog snapshots and allowing same-timestamp refreshes", async () => {
    const hub = makeTempHub();
    try {
      const nodeId = "node-mono-1";
      const t1 = "2026-12-20T04:01:00.000Z";
      const t2 = "2026-12-20T04:02:00.000Z";
      const t3 = "2026-12-20T04:03:00.000Z";
      const t4 = "2026-12-20T04:04:00.000Z";

      const makeDiag = (
        observedAt: string,
        dbBytes: number,
        capacityBlocked: boolean,
      ): DaemonDiagnostics => ({
        nodeId,
        pid: 100,
        startedAt: t1,
        observedAt,
        tracingEnabled: false,
        workerPool: { hits: 0, misses: 0, evictions: 0, managedProcesses: [] },
        phaseTimingsMs: {},
        storage: { dbBytes, blobBytes: 0, capacityBlocked },
        outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
        harnesses: [
          {
            harness: "codex",
            status: capacityBlocked ? "auth_failed" : "ready",
            observedAt,
          },
        ],
        transcriptGapsCount: 0,
      });

      const makeCatalog = (observedAt: string, model: string): RawCatalog => ({
        nodeId,
        observedAt,
        harnesses: [{ harness: "codex", status: "ready", observedAt }],
        models: [
          {
            harness: "codex",
            model,
            supportedEfforts: ["low"],
            enabled: true,
            observedAt,
          },
        ],
      });

      // Seed t2 catalog + t2 diagnostics.
      assert.equal(
        (
          await hub.app.request("/api/v2/ingest/batch", {
            method: "POST",
            headers: {
              ...authHeaders(INGEST_TOKEN),
              "content-type": "application/json",
            },
            body: JSON.stringify(
              buildTestBatch({
                nodeId,
                sentAt: t2,
                catalog: makeCatalog(t2, "model-v2"),
                diagnostics: makeDiag(t2, 2048, false),
              }),
            ),
          })
        ).status,
        200,
      );

      // Late stale catalog/diagnostics (t1) and older sentAt (t1) must not regress any field.
      assert.equal(
        (
          await hub.app.request("/api/v2/ingest/batch", {
            method: "POST",
            headers: {
              ...authHeaders(INGEST_TOKEN),
              "content-type": "application/json",
            },
            body: JSON.stringify(
              buildTestBatch({
                nodeId,
                sentAt: t1,
                catalog: makeCatalog(t1, "model-v1-stale"),
                diagnostics: makeDiag(t1, 1, true),
              }),
            ),
          })
        ).status,
        200,
      );

      // Pure heartbeat at t3 advances lastHeartbeatAt without clearing diagnostics or catalog.
      assert.equal(
        (
          await hub.app.request("/api/v2/ingest/batch", {
            method: "POST",
            headers: {
              ...authHeaders(INGEST_TOKEN),
              "content-type": "application/json",
            },
            body: JSON.stringify(buildTestBatch({ nodeId, sentAt: t3 })),
          })
        ).status,
        200,
      );

      // Same-timestamp catalog update at t2 (via +08:00 equivalent) is accepted (>= 0).
      const t2Offset = "2026-12-20T12:02:00.000+08:00";
      assert.equal(
        (
          await hub.app.request("/api/v2/ingest/batch", {
            method: "POST",
            headers: {
              ...authHeaders(INGEST_TOKEN),
              "content-type": "application/json",
            },
            body: JSON.stringify(
              buildTestBatch({
                nodeId,
                sentAt: t4,
                catalog: makeCatalog(t2Offset, "model-v2-same-ts"),
              }),
            ),
          })
        ).status,
        200,
      );

      hub.restart();

      const detailRes = await hub.app.request(`/api/v2/nodes/${nodeId}`, {
        headers: authHeaders(READ_TOKEN),
      });
      assert.equal(detailRes.status, 200);
      const detail = hubNodeDetailResponseSchema.parse(await detailRes.json());
      assert.equal(detail.lastHeartbeatAt, t4);
      assert.equal(detail.diagnosticsObservedAt, t2);
      assert.equal(detail.diagnostics?.storage.dbBytes, 2048);
      assert.equal(detail.diagnostics?.storage.capacityBlocked, false);
      assert.equal(detail.catalogObservedAt, t2Offset);
      assert.equal(detail.catalog?.models[0]?.model, "model-v2-same-ts");

      const nodesRes = await hub.app.request(`/api/v2/nodes?nodeId=${nodeId}`, {
        headers: authHeaders(READ_TOKEN),
      });
      const nodes = hubNodesResponseSchema.parse(await nodesRes.json());
      assert.equal(nodes.items[0]?.lastHeartbeatAt, t4);
      assert.equal(nodes.items[0]?.capacityBlocked, false);

      const modelsRes = await hub.app.request(
        `/api/v2/models?nodeId=${nodeId}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      const models = hubModelsResponseSchema.parse(await modelsRes.json());
      assert.deepStrictEqual(
        models.items.map((m) => m.model),
        ["model-v2-same-ts"],
      );
    } finally {
      hub.cleanup();
    }
  });
});
