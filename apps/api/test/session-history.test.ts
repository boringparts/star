import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  hubSessionHistoryPageResponseSchema,
  type AgentSession,
  type ArchiveFact,
  type WorktreeReclamationFactPayload,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import { makeArchiveFact } from "./support/archive-facts.ts";

const INGEST_TOKEN = "tok_ingest_session_history";
const READ_TOKEN = "tok_read_session_history";
const HUB_URL = "http://127.0.0.1:4390";

function makeWorktreeSession(
  overrides: Partial<AgentSession> & {
    readonly sessionId: string;
    readonly lifecycle: AgentSession["lifecycle"];
    readonly updatedAt: string;
  },
): AgentSession {
  const base: AgentSession = {
    sessionId: overrides.sessionId,
    nodeId: "node-a",
    lifecycle: overrides.lifecycle,
    summaryStatus:
      overrides.lifecycle === "open" ? "idle" : overrides.lifecycle,
    executionTarget: { harness: "mcode", model: "acme/shared-model" },
    effortSelection: "harness_default",
    workspace: {
      mode: "worktree",
      requestedCwd: "/tmp/repo",
      effectiveCwd: `/tmp/wt/${overrides.sessionId}`,
      repoRoot: "/tmp/repo",
      worktreePath: `/tmp/wt/${overrides.sessionId}`,
      baseCommit: "1111111111111111111111111111111111111111",
      keepWorktree: false,
      worktreeRetained: true,
    },
    archiveMode: "hub",
    archiveHubUrl: HUB_URL,
    allowNestedDispatch: false,
    nativeContextRecoverable: false,
    turnCount: 0,
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: overrides.updatedAt,
  };
  return {
    ...base,
    ...overrides,
    workspace: overrides.workspace ?? base.workspace,
  };
}

function makeReclamationFact(options: {
  readonly factId: string;
  readonly sessionId: string;
  readonly nodeId?: string;
  readonly observedAt: string;
  readonly payload: WorktreeReclamationFactPayload;
}): ArchiveFact {
  return makeArchiveFact({
    factId: options.factId,
    factType: "worktree_reclamation",
    nodeId: options.nodeId ?? "node-a",
    observedAt: options.observedAt,
    subject: { sessionId: options.sessionId },
    payload: options.payload,
  });
}

async function postFacts(
  app: ReturnType<typeof createHubApp>,
  nodeId: string,
  sentAt: string,
  facts: readonly ArchiveFact[],
) {
  const res = await app.request("/api/v2/ingest/batch", {
    method: "POST",
    headers: {
      authorization: `Bearer ${INGEST_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ nodeId, sentAt, blobs: [], facts }),
  });
  assert.equal(
    res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
    HUB_ARCHIVE_PROTOCOL_VERSION,
  );
  return {
    status: res.status,
    ack: hubIngestBatchAckSchema.parse(await res.json()),
  };
}

void describe("Hub v2 session history events and monotonic reclamation projection", () => {
  void it("preserves open, close, and worktree_reclamation facts in order with cursor pagination, auth checks, and restart persistence", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-session-history-"));
    const dbPath = path.join(dir, "hub-v2.sqlite");
    let storage = new HubStorage({ dbPath });
    try {
      let app = createHubApp({
        storage,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });

      const sid = "ses_hist_1";
      const openFact = makeArchiveFact({
        factId: "fct_000000000000000000000101",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T10:00:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "open",
          updatedAt: "2026-12-01T10:00:00.000Z",
        }),
      });
      const closeFact = makeArchiveFact({
        factId: "fct_000000000000000000000102",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T10:05:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T10:05:00.000Z",
          closedAt: "2026-12-01T10:05:00.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${sid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${sid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: false,
            worktreeRetained: true,
            worktreeRetainedReason: "shared_in_use",
            worktreeRetainedDetail: "Still used by ses_peer.",
          },
        }),
      });
      const reclaimFact = makeReclamationFact({
        factId: "fct_000000000000000000000103",
        sessionId: sid,
        observedAt: "2026-12-01T10:10:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T10:09:59.000Z",
            commitHash: "2222222222222222222222222222222222222222",
            preservedGitRef: `refs/star/sessions/${sid}`,
          },
        },
      });

      const ingested = await postFacts(
        app,
        "node-a",
        "2026-12-01T10:10:01.000Z",
        [openFact, closeFact, reclaimFact],
      );
      assert.equal(ingested.status, 200);
      assert.equal(ingested.ack.acked.length, 3);

      // Auth & 404 guards on /api/v2/sessions/:sessionId/history.
      const unauth = await app.request(`/api/v2/sessions/${sid}/history`);
      assert.equal(unauth.status, 401);
      assert.equal(
        unauth.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      const forbidden = await app.request(`/api/v2/sessions/${sid}/history`, {
        headers: { authorization: `Bearer ${INGEST_TOKEN}` },
      });
      assert.equal(forbidden.status, 403);

      const missing = await app.request(
        "/api/v2/sessions/ses_missing/history",
        {
          headers: { authorization: `Bearer ${READ_TOKEN}` },
        },
      );
      assert.equal(missing.status, 404);
      assert.equal(
        ((await missing.json()) as { readonly code: string }).code,
        "SESSION_NOT_FOUND",
      );

      // Restart Hub storage and verify pagination + full original payloads.
      storage.close();
      storage = new HubStorage({ dbPath });
      app = createHubApp({
        storage,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });

      const collected: ArchiveFact[] = [];
      let cursor: string | undefined;
      while (true) {
        const qs = new URLSearchParams({ limit: "1" });
        if (cursor !== undefined) {
          qs.set("cursor", cursor);
        }
        const pageRes = await app.request(
          `/api/v2/sessions/${sid}/history?${qs.toString()}`,
          { headers: { authorization: `Bearer ${READ_TOKEN}` } },
        );
        assert.equal(pageRes.status, 200);
        assert.equal(
          pageRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
        const page = hubSessionHistoryPageResponseSchema.parse(
          await pageRes.json(),
        );
        collected.push(...page.items);
        if (page.nextCursor === undefined) {
          break;
        }
        // Reject reusing this session's cursor for another session.
        const badCursor = await app.request(
          `/api/v2/sessions/ses_other/history?cursor=${encodeURIComponent(page.nextCursor)}`,
          { headers: { authorization: `Bearer ${READ_TOKEN}` } },
        );
        assert.ok(badCursor.status === 400 || badCursor.status === 404);
        cursor = page.nextCursor;
      }

      assert.deepStrictEqual(
        collected.map((item) => [item.factId, item.factType]),
        [
          [openFact.factId, "session_state"],
          [closeFact.factId, "session_state"],
          [reclaimFact.factId, "worktree_reclamation"],
        ],
      );
      const closeStored = collected[1]!;
      assert.equal(closeStored.factType, "session_state");
      assert.equal(closeStored.payload.workspace.worktreeRetained, true);
      assert.equal(
        closeStored.payload.workspace.worktreeRetainedReason,
        "shared_in_use",
      );
      assert.equal(closeStored.payload.workspace.reclamation, undefined);

      // Verify current session view reflects reclamation while history keeps close snapshot intact.
      const detailRes = await app.request(`/api/v2/sessions/${sid}`, {
        headers: { authorization: `Bearer ${READ_TOKEN}` },
      });
      assert.equal(detailRes.status, 200);
      const detail = hubSessionDetailResponseSchema.parse(
        await detailRes.json(),
      );
      assert.equal(detail.session.lifecycle, "closed");
      assert.equal(detail.session.workspace.worktreeRetained, false);
      assert.equal(detail.session.workspace.worktreeRetainedReason, undefined);
      assert.deepStrictEqual(detail.session.workspace.reclamation, {
        reclaimedAt: "2026-12-01T10:09:59.000Z",
        commitHash: "2222222222222222222222222222222222222222",
        preservedGitRef: `refs/star/sessions/${sid}`,
      });

      // Cross-session cursor rejection when target session actually exists.
      const otherSid = "ses_hist_other";
      await postFacts(app, "node-a", "2026-12-01T10:11:00.000Z", [
        makeArchiveFact({
          factId: "fct_000000000000000000000109",
          factType: "session_state",
          nodeId: "node-a",
          observedAt: "2026-12-01T10:11:00.000Z",
          subject: { sessionId: otherSid },
          payload: makeWorktreeSession({
            sessionId: otherSid,
            lifecycle: "open",
            updatedAt: "2026-12-01T10:11:00.000Z",
          }),
        }),
      ]);
      const p1 = hubSessionHistoryPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}/history?limit=1`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.ok(p1.nextCursor !== undefined);
      const wrongScope = await app.request(
        `/api/v2/sessions/${otherSid}/history?cursor=${encodeURIComponent(p1.nextCursor)}`,
        { headers: { authorization: `Bearer ${READ_TOKEN}` } },
      );
      assert.equal(wrongScope.status, 400);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("keeps out-of-order reclamation non-regressive, deduplicates retries, enforces monotonicity, and rejects conflicting invariants", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-session-ooo-"));
    const dbPath = path.join(dir, "hub-v2.sqlite");
    const storage = new HubStorage({ dbPath });
    try {
      const app = createHubApp({
        storage,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });

      const sid = "ses_ooo_1";
      const reclaimFact = makeReclamationFact({
        factId: "fct_000000000000000000000203",
        sessionId: sid,
        observedAt: "2026-12-01T11:10:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T11:09:58.000Z",
            commitHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            preservedGitRef: `refs/star/sessions/${sid}`,
          },
        },
      });

      // 1. Late-emitted worktree_reclamation arrives FIRST before any session_state.
      const first = await postFacts(app, "node-a", "2026-12-01T11:10:01.000Z", [
        reclaimFact,
      ]);
      assert.equal(first.status, 200);
      assert.equal(first.ack.acked[0]?.disposition, "stored");

      // History is already queryable even without session_state.
      const earlyHist = hubSessionHistoryPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}/history`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(earlyHist.items.length, 1);
      assert.equal(earlyHist.items[0]?.factType, "worktree_reclamation");

      // Cross-node ownership conflict detected via hub_session_reclamations.
      const crossNode = await postFacts(
        app,
        "node-b",
        "2026-12-01T11:10:02.000Z",
        [
          makeArchiveFact({
            factId: "fct_000000000000000000000299",
            factType: "session_state",
            nodeId: "node-b",
            observedAt: "2026-12-01T11:05:00.000Z",
            subject: { sessionId: sid },
            payload: {
              ...makeWorktreeSession({
                sessionId: sid,
                lifecycle: "closed",
                updatedAt: "2026-12-01T11:05:00.000Z",
                closedAt: "2026-12-01T11:05:00.000Z",
              }),
              nodeId: "node-b",
            },
          }),
        ],
      );
      assert.equal(crossNode.status, 409);
      assert.equal(
        crossNode.ack.conflicts[0]?.reason,
        "NODE_OWNERSHIP_CONFLICT",
      );

      // 2. Retransmit the exact same worktree_reclamation -> idempotent ack, no duplicate row.
      const dup = await postFacts(app, "node-a", "2026-12-01T11:10:03.000Z", [
        reclaimFact,
      ]);
      assert.equal(dup.status, 200);
      assert.equal(dup.ack.acked[0]?.disposition, "duplicate_same_content");

      // 3. Earlier close snapshot arrives late (worktreeRetained: true, no reclamation).
      const lateClose = makeArchiveFact({
        factId: "fct_000000000000000000000202",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T11:05:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T11:05:00.000Z",
          closedAt: "2026-12-01T11:05:00.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${sid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${sid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: false,
            worktreeRetained: true,
            worktreeRetainedReason: "shared_in_use",
            worktreeRetainedDetail: "Still used by ses_peer.",
          },
        }),
      });
      const lateCloseRes = await postFacts(
        app,
        "node-a",
        "2026-12-01T11:10:04.000Z",
        [lateClose],
      );
      assert.equal(lateCloseRes.status, 200);

      // 4. Even earlier open snapshot and late retained fact arrive -> neither regresses current state.
      const lateOpen = makeArchiveFact({
        factId: "fct_000000000000000000000201",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T11:00:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "open",
          updatedAt: "2026-12-01T11:00:00.000Z",
        }),
      });
      const lateRetained = makeReclamationFact({
        factId: "fct_000000000000000000000200",
        sessionId: sid,
        observedAt: "2026-12-01T11:06:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "active_session",
          retentionDetail: "Earlier unconfirmed stop attempt.",
        },
      });
      const lateExtras = await postFacts(
        app,
        "node-a",
        "2026-12-01T11:10:05.000Z",
        [lateOpen, lateRetained],
      );
      assert.equal(lateExtras.status, 200);

      // 5. Same updatedAt close replay with matching raw workspace must not conflict against overlaid hub_sessions.
      const dupCloseSameTs = await postFacts(
        app,
        "node-a",
        "2026-12-01T11:10:06.000Z",
        [
          makeArchiveFact({
            factId: "fct_000000000000000000000205",
            factType: "session_state",
            nodeId: "node-a",
            observedAt: "2026-12-01T11:05:00.000Z",
            subject: { sessionId: sid },
            payload: lateClose.payload,
          }),
        ],
      );
      assert.equal(dupCloseSameTs.status, 200);

      // 6. Conflicting reclaimed commitHash / preservedGitRef must return 409 OBJECT_INVARIANT_CONFLICT.
      const badReclaim = makeReclamationFact({
        factId: "fct_000000000000000000000206",
        sessionId: sid,
        observedAt: "2026-12-01T11:12:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T11:12:00.000Z",
            commitHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            preservedGitRef: `refs/star/sessions/${sid}`,
          },
        },
      });
      const badSessionReclaim = makeArchiveFact({
        factId: "fct_000000000000000000000207",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T11:13:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T11:13:00.000Z",
          closedAt: "2026-12-01T11:05:00.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${sid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${sid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: false,
            worktreeRetained: false,
            reclamation: {
              reclaimedAt: "2026-12-01T11:13:00.000Z",
              commitHash: "cccccccccccccccccccccccccccccccccccccccc",
              preservedGitRef: `refs/star/sessions/${sid}`,
            },
          },
        }),
      });
      const conflictRes = await postFacts(
        app,
        "node-a",
        "2026-12-01T11:13:01.000Z",
        [badReclaim, badSessionReclaim],
      );
      assert.equal(conflictRes.status, 409);
      assert.deepStrictEqual(
        conflictRes.ack.conflicts.map((c) => [c.factId, c.reason]),
        [
          [badReclaim.factId, "OBJECT_INVARIANT_CONFLICT"],
          [badSessionReclaim.factId, "OBJECT_INVARIANT_CONFLICT"],
        ],
      );

      // Verify current session stays closed & reclaimed with original commitHash, and history has no duplicates/conflicts.
      const detail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(detail.session.lifecycle, "closed");
      assert.equal(detail.session.workspace.worktreeRetained, false);
      assert.equal(
        detail.session.workspace.reclamation?.commitHash,
        "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      );

      const hist = hubSessionHistoryPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}/history`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.deepStrictEqual(
        hist.items.map((item) => item.factId),
        [
          lateOpen.factId,
          lateClose.factId,
          "fct_000000000000000000000205",
          lateRetained.factId,
          reclaimFact.factId,
        ],
      );

      // 7. Retained -> reclaimed advancement preserves both facts and updates current state.
      const advSid = "ses_adv_1";
      const advRetained = makeReclamationFact({
        factId: "fct_000000000000000000000301",
        sessionId: advSid,
        observedAt: "2026-12-01T12:00:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${advSid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "dirty_workspace",
          retentionDetail: "Uncommitted edits.",
        },
      });
      const advClose = makeArchiveFact({
        factId: "fct_000000000000000000000302",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T12:00:01.000Z",
        subject: { sessionId: advSid },
        payload: makeWorktreeSession({
          sessionId: advSid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T12:00:01.000Z",
          closedAt: "2026-12-01T12:00:01.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${advSid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${advSid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: false,
            worktreeRetained: true,
          },
        }),
      });
      const advReclaimed = makeReclamationFact({
        factId: "fct_000000000000000000000303",
        sessionId: advSid,
        observedAt: "2026-12-01T12:05:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${advSid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T12:04:59.000Z",
            commitHash: "dddddddddddddddddddddddddddddddddddddddd",
            preservedGitRef: `refs/star/sessions/${advSid}`,
          },
        },
      });
      assert.equal(
        (
          await postFacts(app, "node-a", "2026-12-01T12:00:02.000Z", [
            advRetained,
            advClose,
          ])
        ).status,
        200,
      );
      const midDetail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${advSid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(midDetail.session.workspace.worktreeRetained, true);
      assert.equal(
        midDetail.session.workspace.worktreeRetainedReason,
        "dirty_workspace",
      );

      assert.equal(
        (
          await postFacts(app, "node-a", "2026-12-01T12:05:01.000Z", [
            advReclaimed,
          ])
        ).status,
        200,
      );
      const finalDetail = hubSessionDetailResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${advSid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(finalDetail.session.workspace.worktreeRetained, false);
      assert.equal(
        finalDetail.session.workspace.worktreeRetainedReason,
        undefined,
      );
      assert.equal(
        finalDetail.session.workspace.reclamation?.commitHash,
        "dddddddddddddddddddddddddddddddddddddddd",
      );
      const advHist = hubSessionHistoryPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${advSid}/history`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.deepStrictEqual(
        advHist.items.map((item) => item.factId),
        [advRetained.factId, advClose.factId, advReclaimed.factId],
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
