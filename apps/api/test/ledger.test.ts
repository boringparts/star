import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalSha256,
  ledgerPageResponseSchema,
  type AgentSession,
  type HubIngestBatchRequest,
  type QuotaSnapshot,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";
import { z } from "zod";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const errorCodeBodySchema = z.object({ code: z.string() });

const INGEST_TOKEN = "ingest-secret-token";
const READ_TOKEN = "read-secret-token";

function authHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-ledger-test",
    lifecycle: "open",
    summaryStatus: "idle",
    executionTarget: { harness: "opencode", model: "fake/model" },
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
    turnCount: 3,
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
    requestedTarget: { harness: "opencode", model: "fake/model" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

function makeBatch(
  overrides: Partial<HubIngestBatchRequest>,
): HubIngestBatchRequest {
  return {
    nodeId: "node-ledger-test",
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
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-ledger-"));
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

void describe("Hub API usage ledger pagination routes", () => {
  void it("paginates >50 ledger entries by session and turn with timezone ordering, deduplicated per-page quotaSnapshots, zero-vs-missing fidelity, and strict cursor/auth checks", async () => {
    const hub = makeTempHub();
    try {
      const baseMs = Date.parse("2026-12-16T01:00:00.000Z");
      const now = new Date(baseMs).toISOString();
      const session = makeSession("ses_ldg_1", now);
      const otherSession = makeSession("ses_ldg_other", now);
      const turn1 = makeTurn("ses_ldg_1", "trn_ldg_1", 1, now);
      const turnEmpty = makeTurn(
        "ses_ldg_1",
        "trn_ldg_empty",
        2,
        new Date(baseMs + 60_000).toISOString(),
      );
      const turn3 = makeTurn(
        "ses_ldg_1",
        "trn_ldg_3",
        3,
        new Date(baseMs + 120_000).toISOString(),
      );
      const otherTurn = makeTurn("ses_ldg_other", "trn_ldg_other", 1, now);

      const snapPage1: QuotaSnapshot = {
        snapshotId: "qta_page_1",
        nodeId: "node-ledger-test",
        harness: "opencode",
        observedAt: now,
        windows: [
          {
            scope: "provider",
            provider: "minimax",
            windowKey: "5h",
            remainingPercent: 80,
          },
        ],
      };
      const snapPage2: QuotaSnapshot = {
        snapshotId: "qta_page_2",
        nodeId: "node-ledger-test",
        harness: "opencode",
        observedAt: new Date(baseMs + 90_000).toISOString(),
        windows: [
          {
            scope: "account",
            windowKey: "daily",
            remainingPercent: 50,
          },
        ],
      };
      const snapUnlinked: QuotaSnapshot = {
        snapshotId: "qta_unlinked",
        nodeId: "node-ledger-test",
        harness: "opencode",
        observedAt: new Date(baseMs + 150_000).toISOString(),
        windows: [],
      };

      const entries: UsageLedgerEntry[] = [];
      for (let i = 1; i <= 55; i += 1) {
        const turnId = i <= 52 ? "trn_ldg_1" : "trn_ldg_3";
        // Tie timestamps on i = 10 and 11 to test deterministic ledger_id tie-breaker.
        const tsOffset = i === 11 ? 10 : i;
        const tsMs = baseMs + tsOffset * 1000;
        const observedAt =
          i % 2 === 0
            ? new Date(tsMs + 8 * 3600 * 1000)
                .toISOString()
                .replace("Z", "+08:00")
            : new Date(tsMs).toISOString();
        const ledgerId = `ldg_${String(i).padStart(3, "0")}`;
        const quotaSnapshotId =
          i === 1 || i === 2
            ? "qta_page_1"
            : i === 53
              ? "qta_page_2"
              : undefined;

        entries.push({
          ledgerId,
          nodeId: "node-ledger-test",
          sessionId: "ses_ldg_1",
          turnId,
          harness: "opencode",
          harnessVersion: "2.4.5",
          provider: "minimax",
          model: "minimax/m2",
          nativeStepId: `step_${String(i)}`,
          observedAt,
          ...(i === 1
            ? {
                tokens: {
                  inputTokens: 0,
                  cachedInputTokens: 0,
                  cacheWriteInputTokens: 0,
                  outputTokens: 0,
                  reasoningOutputTokens: 0,
                  totalTokens: 0,
                },
                usageIncomplete: false,
                cost: {
                  rawAmount: 0,
                  currency: "USD",
                  source: "harness_reported_actual" as const,
                },
              }
            : i === 2
              ? {
                  tokens: {
                    inputTokens: 15,
                    cachedInputTokens: 4,
                    reasoningOutputTokens: 3,
                  },
                  usageIncomplete: true,
                  cost: {
                    rawAmount: 0.0125,
                    currency: "USD",
                    source: "harness_reported_estimate" as const,
                  },
                }
              : i === 53
                ? {
                    // Intentionally omit tokens and cost to test missing evidence.
                    usageIncomplete: true,
                  }
                : {
                    tokens: { inputTokens: i, outputTokens: i * 2 },
                  }),
          ...(quotaSnapshotId !== undefined ? { quotaSnapshotId } : {}),
          ...(i === 1 ? { nativeUsage: { step: 1, zeroCheck: true } } : {}),
        });
      }

      const otherEntry: UsageLedgerEntry = {
        ledgerId: "ldg_other_1",
        nodeId: "node-ledger-test",
        sessionId: "ses_ldg_other",
        turnId: "trn_ldg_other",
        harness: "opencode",
        observedAt: now,
        tokens: { inputTokens: 99 },
      };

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
              { factHash: canonicalSha256(turnEmpty), turn: turnEmpty },
              { factHash: canonicalSha256(turn3), turn: turn3 },
              { factHash: canonicalSha256(otherTurn), turn: otherTurn },
            ],
            quotaSnapshots: [snapPage1, snapPage2, snapUnlinked],
            usageLedger: [
              ...entries.map((entry) => ({
                factHash: canonicalSha256(entry),
                entry,
              })),
              { factHash: canonicalSha256(otherEntry), entry: otherEntry },
            ],
          }),
        ),
      });
      assert.equal(ingestRes.status, 200, await ingestRes.text());

      // 1. Auth isolation checks.
      const unauthRes = await hub.app.request(
        "/api/v1/sessions/ses_ldg_1/ledger",
      );
      assert.equal(unauthRes.status, 401);
      const ingestTokenRes = await hub.app.request(
        "/api/v1/sessions/ses_ldg_1/ledger",
        { headers: authHeaders(INGEST_TOKEN) },
      );
      assert.equal(ingestTokenRes.status, 403);

      // 2. Default limit=50 session pagination (page 1 -> 50 items + snapPage1 deduplicated, page 2 -> 5 items + snapPage2).
      const sesP1Res = await hub.app.request(
        "/api/v1/sessions/ses_ldg_1/ledger",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(sesP1Res.status, 200);
      const sesP1 = ledgerPageResponseSchema.parse(await sesP1Res.json());
      assert.equal(sesP1.sessionId, "ses_ldg_1");
      assert.equal(sesP1.turnId, undefined);
      assert.equal(sesP1.items.length, 50);
      assert.equal(sesP1.items[0]?.ledgerId, "ldg_001");
      assert.equal(sesP1.items[0]?.tokens?.inputTokens, 0);
      assert.equal(sesP1.items[0]?.cost?.rawAmount, 0);
      assert.equal(sesP1.items[1]?.tokens?.outputTokens, undefined);
      assert.equal(sesP1.items[9]?.ledgerId, "ldg_010");
      assert.equal(sesP1.items[10]?.ledgerId, "ldg_011");
      assert.equal(sesP1.items[49]?.ledgerId, "ldg_050");
      assert.deepStrictEqual(
        sesP1.quotaSnapshots.map((q) => q.snapshotId),
        ["qta_page_1"],
      );
      assert.ok(sesP1.nextCursor !== undefined);

      const sesP2Res = await hub.app.request(
        `/api/v1/sessions/ses_ldg_1/ledger?cursor=${encodeURIComponent(sesP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(sesP2Res.status, 200);
      const sesP2 = ledgerPageResponseSchema.parse(await sesP2Res.json());
      assert.deepStrictEqual(
        sesP2.items.map((item) => item.ledgerId),
        ["ldg_051", "ldg_052", "ldg_053", "ldg_054", "ldg_055"],
      );
      assert.equal(sesP2.items[2]?.tokens, undefined);
      assert.equal(sesP2.items[2]?.cost, undefined);
      assert.deepStrictEqual(
        sesP2.quotaSnapshots.map((q) => q.snapshotId),
        ["qta_page_2"],
      );
      assert.equal(sesP2.nextCursor, undefined);

      // 3. Turn-scoped pagination (>50 in trn_ldg_1, 0 in trn_ldg_empty, custom limit in trn_ldg_3).
      const turnP1Res = await hub.app.request(
        "/api/v1/turns/trn_ldg_1/ledger",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turnP1Res.status, 200);
      const turnP1 = ledgerPageResponseSchema.parse(await turnP1Res.json());
      assert.equal(turnP1.sessionId, "ses_ldg_1");
      assert.equal(turnP1.turnId, "trn_ldg_1");
      assert.equal(turnP1.items.length, 50);
      assert.ok(turnP1.nextCursor !== undefined);

      const turnP2Res = await hub.app.request(
        `/api/v1/turns/trn_ldg_1/ledger?cursor=${encodeURIComponent(turnP1.nextCursor)}`,
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(turnP2Res.status, 200);
      const turnP2 = ledgerPageResponseSchema.parse(await turnP2Res.json());
      assert.deepStrictEqual(
        turnP2.items.map((item) => item.ledgerId),
        ["ldg_051", "ldg_052"],
      );
      assert.deepStrictEqual(turnP2.quotaSnapshots, []);
      assert.equal(turnP2.nextCursor, undefined);

      const emptyTurnRes = await hub.app.request(
        "/api/v1/turns/trn_ldg_empty/ledger",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(emptyTurnRes.status, 200);
      const emptyTurn = ledgerPageResponseSchema.parse(
        await emptyTurnRes.json(),
      );
      assert.equal(emptyTurn.sessionId, "ses_ldg_1");
      assert.equal(emptyTurn.turnId, "trn_ldg_empty");
      assert.deepStrictEqual(emptyTurn.items, []);
      assert.deepStrictEqual(emptyTurn.quotaSnapshots, []);
      assert.equal(emptyTurn.nextCursor, undefined);

      const customTurnRes = await hub.app.request(
        "/api/v1/turns/trn_ldg_3/ledger?limit=2",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(customTurnRes.status, 200);
      const customTurn = ledgerPageResponseSchema.parse(
        await customTurnRes.json(),
      );
      assert.deepStrictEqual(
        customTurn.items.map((item) => item.ledgerId),
        ["ldg_053", "ldg_054"],
      );
      assert.deepStrictEqual(
        customTurn.quotaSnapshots.map((q) => q.snapshotId),
        ["qta_page_2"],
      );
      assert.ok(customTurn.nextCursor !== undefined);

      // 4. Existence check runs before cursor check (404 over 400).
      const missingSesRes = await hub.app.request(
        "/api/v1/sessions/ses_unknown/ledger?cursor=bad_cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingSesRes.status, 404);
      assert.equal(
        errorCodeBodySchema.parse(await missingSesRes.json()).code,
        "SESSION_NOT_FOUND",
      );

      const missingTurnRes = await hub.app.request(
        "/api/v1/turns/trn_unknown/ledger?cursor=bad_cursor",
        { headers: authHeaders(READ_TOKEN) },
      );
      assert.equal(missingTurnRes.status, 404);
      assert.equal(
        errorCodeBodySchema.parse(await missingTurnRes.json()).code,
        "TURN_NOT_FOUND",
      );

      // 5. Invalid cursors, non-canonical base64url, cross-scope cursors, and bad limits return 400 VALIDATION_ERROR.
      const nonCanonicalCursor = `${sesP1.nextCursor}=`;
      const wrongKindCursor = Buffer.from(
        JSON.stringify({
          kind: "tools",
          scope: "session",
          scopeId: "ses_ldg_1",
          startedAtMs: baseMs,
          toolCallId: "tc_1",
        }),
        "utf8",
      ).toString("base64url");

      for (const pathWithQuery of [
        `/api/v1/sessions/ses_ldg_1/ledger?cursor=not-valid-json`,
        `/api/v1/sessions/ses_ldg_1/ledger?cursor=${encodeURIComponent(nonCanonicalCursor)}`,
        `/api/v1/sessions/ses_ldg_1/ledger?cursor=${encodeURIComponent(wrongKindCursor)}`,
        `/api/v1/sessions/ses_ldg_other/ledger?cursor=${encodeURIComponent(sesP1.nextCursor)}`,
        `/api/v1/turns/trn_ldg_1/ledger?cursor=${encodeURIComponent(sesP1.nextCursor)}`,
        `/api/v1/turns/trn_ldg_3/ledger?cursor=${encodeURIComponent(turnP1.nextCursor)}`,
        `/api/v1/sessions/ses_ldg_1/ledger?cursor=${encodeURIComponent(turnP1.nextCursor)}`,
        `/api/v1/sessions/ses_ldg_1/ledger?limit=0`,
        `/api/v1/sessions/ses_ldg_1/ledger?limit=1001`,
      ]) {
        const badRes = await hub.app.request(pathWithQuery, {
          headers: authHeaders(READ_TOKEN),
        });
        assert.equal(badRes.status, 400, `Expected 400 for ${pathWithQuery}`);
        assert.equal(
          errorCodeBodySchema.parse(await badRes.json()).code,
          "VALIDATION_ERROR",
        );
      }
    } finally {
      hub.cleanup();
    }
  });
});
