import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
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

void describe("Hub v2 monotonic session reclamation projection", () => {
  void it("keeps out-of-order reclamation non-regressive, deduplicates retries, enforces monotonicity, and rejects conflicting invariants", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-session-ooo-"));
    const dbPath = path.join(dir, "hub-v3.sqlite");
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

      // Events are already queryable via execution-events even without session_state.
      const earlyHist = hubExecutionEventsPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/execution-events?sessionId=${sid}`, {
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

      const hist = hubExecutionEventsPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/execution-events?sessionId=${sid}`, {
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
      const advHist = hubExecutionEventsPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/execution-events?sessionId=${advSid}`, {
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

  void it("treats final explicit_keep as terminal rank 2, prevents non-final regression, deduplicates retries, and rejects mutually exclusive terminal conflicts", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-session-final-keep-"));
    const dbPath = path.join(dir, "hub-v3.sqlite");
    const storage = new HubStorage({ dbPath });
    try {
      const app = createHubApp({
        storage,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });

      const sid = "ses_final_keep_1";
      const nonFinalDirty = makeReclamationFact({
        factId: "fct_000000000000000000000401",
        sessionId: sid,
        observedAt: "2026-12-01T13:00:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "dirty_workspace",
          retentionDetail: "Pending dirty edits.",
        },
      });
      const finalKeep = makeReclamationFact({
        factId: "fct_000000000000000000000402",
        sessionId: sid,
        observedAt: "2026-12-01T13:05:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "explicit_keep",
          retentionDetail: "Retained explicitly by operator.",
          final: true,
        },
      });
      const closeSession = makeArchiveFact({
        factId: "fct_000000000000000000000403",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T13:05:00.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T13:05:00.000Z",
          closedAt: "2026-12-01T13:05:00.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${sid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${sid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: true,
            worktreeRetained: true,
          },
        }),
      });
      const lateNonFinal = makeReclamationFact({
        factId: "fct_000000000000000000000404",
        sessionId: sid,
        observedAt: "2026-12-01T13:10:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "active_session",
          retentionDetail: "Late non-final observation.",
        },
      });

      assert.equal(
        (
          await postFacts(app, "node-a", "2026-12-01T13:00:01.000Z", [
            nonFinalDirty,
            closeSession,
          ])
        ).status,
        200,
      );
      const beforeFinal = hubSessionDetailResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(beforeFinal.session.workspace.worktreeRetained, true);
      assert.equal(
        beforeFinal.session.workspace.worktreeRetainedFinal,
        undefined,
      );
      assert.equal(
        beforeFinal.session.workspace.worktreeRetainedReason,
        "dirty_workspace",
      );

      // Advance to terminal final explicit_keep and verify idempotent retry.
      const adv = await postFacts(app, "node-a", "2026-12-01T13:05:01.000Z", [
        finalKeep,
      ]);
      assert.equal(adv.status, 200);
      assert.equal(adv.ack.acked[0]?.disposition, "stored");
      const dup = await postFacts(app, "node-a", "2026-12-01T13:05:02.000Z", [
        finalKeep,
      ]);
      assert.equal(dup.status, 200);
      assert.equal(dup.ack.acked[0]?.disposition, "duplicate_same_content");

      // Late non-final retained fact (even newer observedAt) must not regress terminal projection.
      const late = await postFacts(app, "node-a", "2026-12-01T13:10:01.000Z", [
        lateNonFinal,
      ]);
      assert.equal(late.status, 200);
      const afterFinal = hubSessionDetailResponseSchema.parse(
        await (
          await app.request(`/api/v2/sessions/${sid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.equal(afterFinal.session.workspace.worktreeRetained, true);
      assert.equal(afterFinal.session.workspace.worktreeRetainedFinal, true);
      assert.equal(
        afterFinal.session.workspace.worktreeRetainedReason,
        "explicit_keep",
      );
      assert.equal(afterFinal.session.workspace.reclamation, undefined);

      // Mutually exclusive terminal conflict: final retained -> reclaimed and session_state reclaimed.
      const conflictReclaim = makeReclamationFact({
        factId: "fct_000000000000000000000405",
        sessionId: sid,
        observedAt: "2026-12-01T13:12:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${sid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T13:12:00.000Z",
            commitHash: "9999999999999999999999999999999999999999",
            preservedGitRef: `refs/star/sessions/${sid}`,
          },
        },
      });
      const conflictSessionState = makeArchiveFact({
        factId: "fct_000000000000000000000406",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T13:12:01.000Z",
        subject: { sessionId: sid },
        payload: makeWorktreeSession({
          sessionId: sid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T13:12:01.000Z",
          closedAt: "2026-12-01T13:05:00.000Z",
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
              reclaimedAt: "2026-12-01T13:12:00.000Z",
              commitHash: "9999999999999999999999999999999999999999",
              preservedGitRef: `refs/star/sessions/${sid}`,
            },
          },
        }),
      });
      const conflictRes = await postFacts(
        app,
        "node-a",
        "2026-12-01T13:12:02.000Z",
        [conflictReclaim, conflictSessionState],
      );
      assert.equal(conflictRes.status, 409);
      assert.deepStrictEqual(
        conflictRes.ack.conflicts.map((c) => [c.factId, c.reason]),
        [
          [conflictReclaim.factId, "OBJECT_INVARIANT_CONFLICT"],
          [conflictSessionState.factId, "OBJECT_INVARIANT_CONFLICT"],
        ],
      );

      // Reverse mutually exclusive terminal conflict: reclaimed -> final retained.
      const revSid = "ses_final_rev_1";
      const revReclaimed = makeReclamationFact({
        factId: "fct_000000000000000000000411",
        sessionId: revSid,
        observedAt: "2026-12-01T14:00:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${revSid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "reclaimed",
          reclamation: {
            reclaimedAt: "2026-12-01T14:00:00.000Z",
            commitHash: "8888888888888888888888888888888888888888",
            preservedGitRef: `refs/star/sessions/${revSid}`,
          },
        },
      });
      const revFinalKeep = makeReclamationFact({
        factId: "fct_000000000000000000000412",
        sessionId: revSid,
        observedAt: "2026-12-01T14:01:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${revSid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "explicit_keep",
          retentionDetail: "Contradicts reclaimed terminal state.",
          final: true,
        },
      });
      assert.equal(
        (
          await postFacts(app, "node-a", "2026-12-01T14:00:01.000Z", [
            revReclaimed,
          ])
        ).status,
        200,
      );
      const revConflict = await postFacts(
        app,
        "node-a",
        "2026-12-01T14:01:01.000Z",
        [revFinalKeep],
      );
      assert.equal(revConflict.status, 409);
      assert.equal(
        revConflict.ack.conflicts[0]?.reason,
        "OBJECT_INVARIANT_CONFLICT",
      );

      // Reverse via session_state with reclamation only (no hub_session_reclamations row yet).
      const ssOnlySid = "ses_final_ss_only_1";
      const ssOnlyReclaimed = makeArchiveFact({
        factId: "fct_000000000000000000000421",
        factType: "session_state",
        nodeId: "node-a",
        observedAt: "2026-12-01T15:00:00.000Z",
        subject: { sessionId: ssOnlySid },
        payload: makeWorktreeSession({
          sessionId: ssOnlySid,
          lifecycle: "closed",
          updatedAt: "2026-12-01T15:00:00.000Z",
          closedAt: "2026-12-01T15:00:00.000Z",
          workspace: {
            mode: "worktree",
            requestedCwd: "/tmp/repo",
            effectiveCwd: `/tmp/wt/${ssOnlySid}`,
            repoRoot: "/tmp/repo",
            worktreePath: `/tmp/wt/${ssOnlySid}`,
            baseCommit: "1111111111111111111111111111111111111111",
            keepWorktree: false,
            worktreeRetained: false,
            reclamation: {
              reclaimedAt: "2026-12-01T15:00:00.000Z",
              commitHash: "7777777777777777777777777777777777777777",
              preservedGitRef: `refs/star/sessions/${ssOnlySid}`,
            },
          },
        }),
      });
      const ssOnlyFinalKeep = makeReclamationFact({
        factId: "fct_000000000000000000000422",
        sessionId: ssOnlySid,
        observedAt: "2026-12-01T15:01:00.000Z",
        payload: {
          worktreePath: `/tmp/wt/${ssOnlySid}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "explicit_keep",
          retentionDetail: "Contradicts session_state reclamation.",
          final: true,
        },
      });
      assert.equal(
        (
          await postFacts(app, "node-a", "2026-12-01T15:00:01.000Z", [
            ssOnlyReclaimed,
          ])
        ).status,
        200,
      );
      const ssOnlyConflict = await postFacts(
        app,
        "node-a",
        "2026-12-01T15:01:01.000Z",
        [ssOnlyFinalKeep],
      );
      assert.equal(ssOnlyConflict.status, 409);
      assert.equal(
        ssOnlyConflict.ack.conflicts[0]?.reason,
        "OBJECT_INVARIANT_CONFLICT",
      );

      // History preserves non-final, final, and late non-final facts in observation order without duplicates.
      const hist = hubExecutionEventsPageResponseSchema.parse(
        await (
          await app.request(`/api/v2/execution-events?sessionId=${sid}`, {
            headers: { authorization: `Bearer ${READ_TOKEN}` },
          })
        ).json(),
      );
      assert.deepStrictEqual(
        hist.items.map((item) => item.factId),
        [
          nonFinalDirty.factId,
          finalKeep.factId,
          closeSession.factId,
          lateNonFinal.factId,
        ],
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
