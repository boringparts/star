import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  hubIngestBatchRequestSchema,
  type HubIngestBatchAck,
  type HubIngestBatchRequest,
  type RawCatalog,
} from "@star/protocol";
import { hc } from "hono/client";

import { StarStorage } from "../../src/storage/sqlite.ts";
import { OutboxSyncer } from "../../src/sync/outbox-syncer.ts";

// Compile-time verification that `hc<HubApi>` typechecks valid payloads and
// rejects invalid ones via `@star/api/rpc`.
export function verifyHubRpcCompileContract(baseUrl: string): void {
  const client = hc<HubApi>(baseUrl);
  const validPayload: HubIngestBatchRequest = {
    nodeId: "node_test",
    sentAt: "2026-01-01T00:00:00.000Z",
    blobs: [
      {
        blobHash: "abc123",
        byteLength: 2,
        encoding: "base64",
        contentBase64: "aGk=",
      },
    ],
    attachments: [],
    sessions: [],
    turns: [],
    transcriptEntries: [],
    toolCalls: [],
    milestones: [],
    usageLedger: [],
    quotaSnapshots: [],
  };
  void client.api.v1.ingest.batch.$post({ json: validPayload });

  void client.api.v1.ingest.batch.$post({
    json: {
      ...validPayload,
      // @ts-expect-error -- blobs encoding must be strictly "base64"
      blobs: [{ ...validPayload.blobs[0]!, encoding: "utf8" }],
    },
  });

  void client.api.v1.ingest.batch.$post({
    json: {
      ...validPayload,
      // @ts-expect-error -- unknown fields must fail strict HubIngestBatchRequest typing
      unexpectedField: true,
    },
  });
}

function createTempStorage(nodeId = "node-outbox-test"): {
  readonly dir: string;
  readonly storage: StarStorage;
} {
  const dir = mkdtempSync(path.join(tmpdir(), "star-outbox-unit-"));
  const storage = new StarStorage({
    dbPath: path.join(dir, "star.db"),
    stateDir: dir,
    nodeId,
  });
  return { dir, storage };
}

function createWorkspace(repoRoot: string): {
  readonly mode: "inherit";
  readonly requestedCwd: string;
  readonly effectiveCwd: string;
  readonly repoRoot: string;
  readonly dirty: {
    readonly staged: boolean;
    readonly unstaged: boolean;
    readonly untrackedProtected: boolean;
    readonly ignoredOnly: boolean;
  };
  readonly keepWorktree: false;
  readonly worktreeRetained: false;
} {
  return {
    mode: "inherit",
    requestedCwd: repoRoot,
    effectiveCwd: repoRoot,
    repoRoot,
    dirty: {
      staged: false,
      unstaged: false,
      untrackedProtected: false,
      ignoredOnly: false,
    },
    keepWorktree: false,
    worktreeRetained: false,
  };
}

void describe("Outbox storage and OutboxSyncer", () => {
  void it("never enqueues outbox rows for local_only sessions", () => {
    const { dir, storage } = createTempStorage();
    try {
      const invoked = storage.acceptInvoke({
        sessionId: "ses_local_1",
        requestHash: "req_local_1",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "local turn",
        archiveMode: "local_only",
      });
      assert.equal(invoked.kind, "accepted");

      const entry = storage.appendTranscriptEntry({
        sessionId: "ses_local_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "hello locally",
        completeness: "complete",
      });
      assert.ok(entry.entryId.length > 0);

      storage.settleTurn({
        turnId: invoked.turn.turnId,
        status: "completed",
        resultText: "done",
        nativeContextRecoverable: true,
      });

      const stats = storage.getStorageAndOutboxStats();
      assert.equal(stats.outbox.pendingCount, 0);
      assert.equal(stats.outbox.pendingBytes, 0);
      assert.equal(stats.outbox.ackedCount, 0);
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_local_1").state,
        "local_only",
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("writes all session/turn/transcript/blob/attachment/tool/milestone/usage facts atomically and tracks confirmation + locked delta folding", async () => {
    const { dir, storage } = createTempStorage("node-atomic");
    try {
      const hubUrl = "http://hub-a.test";
      const invoked = storage.acceptInvoke({
        sessionId: "ses_hub_1",
        requestHash: "req_hub_1",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "hub prompt",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invoked.kind, "accepted");

      const delta = storage.appendTranscriptEntry({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        nativeItemId: "item_1",
        role: "delta",
        contentText: "hello hub",
        completeness: "complete",
      });

      const attachmentEntry = storage.appendTranscriptEntry({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          delivery: "inline_bytes",
          mediaType: "image/png",
          originalName: "chart.png",
          bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        },
      });
      assert.ok(attachmentEntry.attachmentId !== undefined);

      storage.upsertToolCall({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_1",
        toolName: "shell",
        status: "completed",
        completeness: "complete",
      });

      storage.appendMilestone({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        kind: "turn.status_changed",
        summary: "turn done",
        turnStatus: "completed",
      });

      storage.appendUsageLedger({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        harness: "codex",
        provider: "openai",
        model: "gpt-5.4",
        observedAt: new Date().toISOString(),
        tokens: { inputTokens: 10, outputTokens: 5 },
      });

      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_1").state,
        "pending",
      );

      const batches: {
        readonly authHeader: string | null;
        readonly payload: HubIngestBatchRequest;
      }[] = [];

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        getIngestToken: () => "secret-ingest-token",
        fetchImpl: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          assert.equal(url, `${hubUrl}/api/v1/ingest/batch`);
          const headers = new Headers(init?.headers);
          const payload = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ) as HubIngestBatchRequest;
          batches.push({
            authHeader: headers.get("authorization"),
            payload,
          });
          const ack: HubIngestBatchAck = {
            acked: [
              ...payload.blobs.map((b) => ({
                factKind: "blob" as const,
                factId: b.blobHash,
                factHash: b.blobHash,
              })),
              ...payload.attachments.map((a) => ({
                factKind: "attachment" as const,
                factId: a.attachmentId,
                factHash: "att_hash",
              })),
              ...payload.sessions.map((s) => ({
                factKind: "session" as const,
                factId: s.session.sessionId,
                factHash: s.factHash,
              })),
              ...payload.turns.map((t) => ({
                factKind: "turn" as const,
                factId: t.turn.turnId,
                factHash: t.factHash,
              })),
              ...payload.toolCalls.map((tc) => ({
                factKind: "tool_call" as const,
                factId: tc.toolCall.toolCallId,
                factHash: tc.factHash,
              })),
              ...payload.transcriptEntries.map((e) => ({
                factKind: "transcript_entry" as const,
                factId: e.entry.entryId,
                factHash: e.factHash,
              })),
              ...payload.milestones.map((m) => ({
                factKind: "milestone" as const,
                factId: m.milestone.milestoneId,
                factHash: m.factHash,
              })),
              ...payload.usageLedger.map((u) => ({
                factKind: "usage_ledger" as const,
                factId: u.entry.ledgerId,
                factHash: u.factHash,
              })),
            ],
            unconfirmed: [],
            conflicts: [],
          };
          return new Response(JSON.stringify(ack), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      await syncer.flushOnce();
      assert.equal(batches.length, 1);
      assert.equal(batches[0]!.authHeader, "Bearer secret-ingest-token");
      assert.equal(batches[0]!.payload.blobs.length, 3);
      assert.equal(batches[0]!.payload.attachments.length, 1);
      assert.ok(
        batches[0]!.payload.attachments[0]!.relativeExportPath?.startsWith(
          "attachments/",
        ),
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_1").state,
        "confirmed",
      );
      assert.equal(storage.isTranscriptEntryHubConfirmed(delta.entryId), true);

      // Now an equivalent final arrives after delta was confirmed: it must NOT rewrite delta,
      // must reference the existing delta and contentBlobHash, and reuse already-acked blob.
      const eqFinal = storage.appendTranscriptEntry({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        nativeItemId: "item_1",
        role: "final",
        contentText: "hello hub",
        completeness: "complete",
      });
      assert.equal(eqFinal.collapsed, false);
      const eqRecord = storage.getTranscriptRecord(eqFinal.entryId);
      assert.deepEqual(eqRecord?.replacesEquivalentEntryIds, [delta.entryId]);
      assert.ok(eqRecord?.contentBlobHash !== undefined);
      assert.ok(storage.getTranscriptRecord(delta.entryId) !== undefined);

      await syncer.flushOnce();
      assert.equal(batches.length, 2);
      assert.equal(batches[1]!.payload.blobs.length, 0);
      assert.equal(batches[1]!.payload.transcriptEntries.length, 1);
      assert.deepEqual(
        batches[1]!.payload.transcriptEntries[0]!.entry
          .replacesEquivalentEntryIds,
        [delta.entryId],
      );

      // A differing final for another item keeps delta + differing final distinct.
      const diffDelta = storage.appendTranscriptEntry({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        nativeItemId: "item_2",
        role: "delta",
        contentText: "draft v1",
        completeness: "complete",
      });
      const diffFinal = storage.appendTranscriptEntry({
        sessionId: "ses_hub_1",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        nativeItemId: "item_2",
        role: "final",
        contentText: "revised final v2",
        completeness: "complete",
      });
      assert.equal(diffFinal.collapsed, false);
      assert.equal(
        storage.getTranscriptRecord(diffDelta.entryId)?.contentText,
        "draft v1",
      );
      assert.equal(
        storage.getTranscriptRecord(diffFinal.entryId)?.contentText,
        "revised final v2",
      );
      assert.equal(
        storage.getTranscriptRecord(diffFinal.entryId)
          ?.replacesEquivalentEntryIds,
        undefined,
      );
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("preserves pending outbox items on 401/403/500/timeout/malformed ack, isolates 409 conflicts, honors unconfirmed, and routes strictly to original target_hub_url", async () => {
    const { dir, storage } = createTempStorage("node-errors");
    try {
      const hubOld = "http://hub-old.test";
      const hubNew = "http://hub-new.test";
      const sesOld = storage.acceptInvoke({
        sessionId: "ses_old",
        requestHash: "req_old",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "for old hub",
        archiveMode: "hub",
        archiveHubUrl: hubOld,
      });
      assert.equal(sesOld.kind, "accepted");

      const entryGood = storage.appendTranscriptEntry({
        sessionId: "ses_old",
        turnId: sesOld.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "keep me safe",
        completeness: "complete",
      });

      const sesNew = storage.acceptInvoke({
        sessionId: "ses_new",
        requestHash: "req_new",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "for new hub",
        archiveMode: "hub",
        archiveHubUrl: hubNew,
      });
      assert.equal(sesNew.kind, "accepted");

      let mode:
        | "401"
        | "500"
        | "malformed"
        | "network_error"
        | "unconfirmed_then_ack"
        | "conflict_entry" = "401";
      let hubOldRequests = 0;
      let hubNewRequests = 0;

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubNew,
        }),
        getTelemetry: async () => {
          const catalog: RawCatalog = {
            nodeId: "node-errors",
            observedAt: new Date().toISOString(),
            harnesses: [],
            models: [],
          };
          return { catalog };
        },
        fetchImpl: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          const payload = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ) as HubIngestBatchRequest;

          if (url.startsWith(hubNew)) {
            hubNewRequests += 1;
            // New hub always accepts immediately, even while old hub is failing.
            return new Response(
              JSON.stringify({
                acked: [
                  ...payload.blobs.map((b) => ({
                    factKind: "blob" as const,
                    factId: b.blobHash,
                    factHash: b.blobHash,
                  })),
                  ...payload.sessions.map((s) => ({
                    factKind: "session" as const,
                    factId: s.session.sessionId,
                    factHash: s.factHash,
                  })),
                  ...payload.turns.map((t) => ({
                    factKind: "turn" as const,
                    factId: t.turn.turnId,
                    factHash: t.factHash,
                  })),
                  ...payload.transcriptEntries.map((e) => ({
                    factKind: "transcript_entry" as const,
                    factId: e.entry.entryId,
                    factHash: e.factHash,
                  })),
                  ...payload.milestones.map((m) => ({
                    factKind: "milestone" as const,
                    factId: m.milestone.milestoneId,
                    factHash: m.factHash,
                  })),
                ],
                unconfirmed: [],
                conflicts: [],
              } satisfies HubIngestBatchAck),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          assert.equal(url, `${hubOld}/api/v1/ingest/batch`);
          hubOldRequests += 1;

          if (mode === "401") {
            return new Response(
              JSON.stringify({ code: "UNAUTHORIZED", message: "bad token" }),
              { status: 401, headers: { "content-type": "application/json" } },
            );
          }
          if (mode === "500") {
            return new Response("internal fail", { status: 500 });
          }
          if (mode === "malformed") {
            return new Response(JSON.stringify({ unexpected: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (mode === "network_error") {
            throw new Error("ECONNRESET");
          }
          if (mode === "unconfirmed_then_ack") {
            // Confirm everything EXCEPT transcript_entry (simulate missing blob race), then drop?
            return new Response(
              JSON.stringify({
                acked: [
                  ...payload.sessions.map((s) => ({
                    factKind: "session" as const,
                    factId: s.session.sessionId,
                    factHash: s.factHash,
                  })),
                  ...payload.turns.map((t) => ({
                    factKind: "turn" as const,
                    factId: t.turn.turnId,
                    factHash: t.factHash,
                  })),
                ],
                unconfirmed: payload.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry" as const,
                  factId: e.entry.entryId,
                  reason: "MISSING_BLOB_OR_ATTACHMENT" as const,
                })),
                conflicts: [],
              } satisfies HubIngestBatchAck),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }

          // mode === "conflict_entry": reject entryGood with 409 if present, ack everything else
          const bad = payload.transcriptEntries.find(
            (e) => e.entry.entryId === entryGood.entryId,
          );
          if (bad !== undefined) {
            return new Response(
              JSON.stringify({
                acked: [],
                unconfirmed: [],
                conflicts: [
                  {
                    factKind: "transcript_entry",
                    factId: bad.entry.entryId,
                    existingFactHash: "hub_existing_hash",
                    incomingFactHash: bad.factHash,
                  },
                ],
              } satisfies HubIngestBatchAck),
              { status: 409, headers: { "content-type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              acked: [
                ...payload.blobs.map((b) => ({
                  factKind: "blob" as const,
                  factId: b.blobHash,
                  factHash: b.blobHash,
                })),
                ...payload.sessions.map((s) => ({
                  factKind: "session" as const,
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...payload.turns.map((t) => ({
                  factKind: "turn" as const,
                  factId: t.turn.turnId,
                  factHash: t.factHash,
                })),
                ...payload.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry" as const,
                  factId: e.entry.entryId,
                  factHash: e.factHash,
                })),
                ...payload.milestones.map((m) => ({
                  factKind: "milestone" as const,
                  factId: m.milestone.milestoneId,
                  factHash: m.factHash,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            } satisfies HubIngestBatchAck),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      const initialPending =
        storage.getStorageAndOutboxStats().outbox.pendingCount;
      for (const errMode of [
        "401",
        "500",
        "malformed",
        "network_error",
      ] as const) {
        mode = errMode;
        await syncer.flushOnce();
        // Old hub pending rows MUST remain un-deleted, while new hub synced cleanly!
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_new").state,
          "confirmed",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_old").state,
          "pending",
        );
        assert.ok(
          storage.getStorageAndOutboxStats().outbox.lastSyncError !== undefined,
        );
      }
      assert.ok(hubNewRequests >= 1);
      assert.equal(hubOldRequests, 4);
      assert.ok(initialPending >= 4);

      mode = "unconfirmed_then_ack";
      await syncer.flushOnce();
      assert.equal(
        storage.isTranscriptEntryHubConfirmed(entryGood.entryId),
        false,
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_old").state,
        "pending",
      );

      // Enqueue a second valid entry for hubOld alongside conflicted entryGood.
      storage.appendTranscriptEntry({
        sessionId: "ses_old",
        turnId: sesOld.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "healthy follow-up entry",
        completeness: "complete",
      });
      mode = "conflict_entry";
      await syncer.flushOnce();

      // entryGood was isolated (not deleted, has conflict_error), while healthy entries finished!
      const oldStatus = storage.getSessionArchiveSyncStatus("ses_old");
      assert.equal(oldStatus.state, "pending");
      assert.ok(oldStatus.lastSyncError?.includes(entryGood.entryId));
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 1);
      assert.ok(
        storage
          .getStorageAndOutboxStats()
          .outbox.lastSyncError?.includes(entryGood.entryId),
      );
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("requeues and delivers missing blobs/attachments even when requeued outbox_seq exceeds dependent entry seq, and skips missing local blob bytes without wedging", async () => {
    const { dir, storage } = createTempStorage("node-requeue-order");
    try {
      const hubUrl = "http://hub-requeue.test";
      const invoked = storage.acceptInvoke({
        sessionId: "ses_requeue",
        requestHash: "req_requeue",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "requeue test prompt",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invoked.kind, "accepted");

      const sharedContent = "shared content payload for blob ack test";
      const sharedAttachmentBytes = new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d,
      ]);

      storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: sharedContent,
        completeness: "complete",
      });

      storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          delivery: "inline_bytes",
          mediaType: "image/png",
          originalName: "seed.png",
          bytes: sharedAttachmentBytes,
        },
      });

      const hubBlobs = new Map<
        string,
        HubIngestBatchRequest["blobs"][number]
      >();
      const hubAttachments = new Set<string>();
      let batchCount = 0;

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        fetchImpl: async (_input, init) => {
          batchCount += 1;
          const payload = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ) as HubIngestBatchRequest;

          for (const blob of payload.blobs) {
            hubBlobs.set(blob.blobHash, blob);
          }

          const acked: HubIngestBatchAck["acked"][number][] = [
            ...payload.blobs.map((b) => ({
              factKind: "blob" as const,
              factId: b.blobHash,
              factHash: b.blobHash,
            })),
            ...payload.sessions.map((s) => ({
              factKind: "session" as const,
              factId: s.session.sessionId,
              factHash: s.factHash,
            })),
            ...payload.turns.map((t) => ({
              factKind: "turn" as const,
              factId: t.turn.turnId,
              factHash: t.factHash,
            })),
            ...payload.milestones.map((m) => ({
              factKind: "milestone" as const,
              factId: m.milestone.milestoneId,
              factHash: m.factHash,
            })),
          ];
          const unconfirmed: HubIngestBatchAck["unconfirmed"][number][] = [];

          for (const att of payload.attachments) {
            if (
              att.delivery === "inline_bytes" &&
              (att.blobHash === undefined || !hubBlobs.has(att.blobHash))
            ) {
              unconfirmed.push({
                factKind: "attachment",
                factId: att.attachmentId,
                reason: "MISSING_BLOB_OR_ATTACHMENT",
              });
            } else {
              hubAttachments.add(att.attachmentId);
              acked.push({
                factKind: "attachment",
                factId: att.attachmentId,
                factHash: `att_${att.attachmentId}`,
              });
            }
          }

          for (const item of payload.transcriptEntries) {
            const entry = item.entry;
            const missingBlob =
              entry.contentBlobHash !== undefined &&
              !hubBlobs.has(entry.contentBlobHash);
            const missingAtt =
              entry.attachment !== undefined &&
              !hubAttachments.has(entry.attachment.attachmentId);
            if (missingBlob || missingAtt) {
              unconfirmed.push({
                factKind: "transcript_entry",
                factId: entry.entryId,
                reason: "MISSING_BLOB_OR_ATTACHMENT",
              });
            } else {
              acked.push({
                factKind: "transcript_entry",
                factId: entry.entryId,
                factHash: item.factHash,
              });
            }
          }

          return new Response(
            JSON.stringify({
              acked,
              unconfirmed,
              conflicts: [],
            } satisfies HubIngestBatchAck),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      // Round 1: confirm initial blobs/entries so blobs enter hub_acked_blobs and leave outbox.
      await syncer.flushOnce();
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_requeue").state,
        "confirmed",
      );
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      // Simulate Hub losing previously confirmed blobs.
      hubBlobs.clear();
      hubAttachments.clear();

      // Append a new transcript_entry and a new attachment whose blobs match already-acked hashes.
      const followEntry = storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: sharedContent,
        completeness: "complete",
      });
      const followAttachment = storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          delivery: "inline_bytes",
          mediaType: "image/png",
          originalName: "reused.png",
          bytes: sharedAttachmentBytes,
        },
      });

      // Round 2: Hub rejects unconfirmed -> triggers requeue with larger outbox_seq -> must converge!
      await syncer.flushOnce();
      assert.ok(batchCount >= 3);
      assert.equal(
        storage.isTranscriptEntryHubConfirmed(followEntry.entryId),
        true,
      );
      assert.equal(
        storage.isTranscriptEntryHubConfirmed(followAttachment.entryId),
        true,
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_requeue").state,
        "confirmed",
      );
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      // Also verify maxItems=1 converges cleanly when a blob has larger outbox_seq than its entry.
      hubBlobs.clear();
      const singleBatchEntry = storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: sharedContent,
        completeness: "complete",
      });
      const singleSyncer = new OutboxSyncer({
        storage,
        batchMaxItems: 1,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        fetchImpl: async (_input, init) => {
          const payload = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ) as HubIngestBatchRequest;
          for (const blob of payload.blobs) {
            hubBlobs.set(blob.blobHash, blob);
          }
          const acked: HubIngestBatchAck["acked"][number][] = payload.blobs.map(
            (b) => ({
              factKind: "blob" as const,
              factId: b.blobHash,
              factHash: b.blobHash,
            }),
          );
          const unconfirmed: HubIngestBatchAck["unconfirmed"][number][] = [];
          for (const item of payload.transcriptEntries) {
            if (
              item.entry.contentBlobHash !== undefined &&
              !hubBlobs.has(item.entry.contentBlobHash)
            ) {
              unconfirmed.push({
                factKind: "transcript_entry",
                factId: item.entry.entryId,
                reason: "MISSING_BLOB_OR_ATTACHMENT",
              });
            } else {
              acked.push({
                factKind: "transcript_entry",
                factId: item.entry.entryId,
                factHash: item.factHash,
              });
            }
          }
          return new Response(
            JSON.stringify({
              acked,
              unconfirmed,
              conflicts: [],
            } satisfies HubIngestBatchAck),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });
      await singleSyncer.flushOnce();
      assert.equal(
        storage.isTranscriptEntryHubConfirmed(singleBatchEntry.entryId),
        true,
      );
      await singleSyncer.stop();

      // Verify missing local blob bytes on a corrupt blob row does not wedge subsequent healthy sessions.
      const broken = storage.appendTranscriptEntry({
        sessionId: "ses_requeue",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "corrupt-blob-content-to-delete",
        completeness: "complete",
      });
      const brokenRecord = storage.getTranscriptRecord(broken.entryId);
      assert.ok(brokenRecord?.contentBlobHash !== undefined);

      const rawDb = new DatabaseSync(path.join(dir, "star.db"));
      try {
        rawDb.exec("PRAGMA foreign_keys = OFF");
        rawDb
          .prepare("DELETE FROM transcript_blobs WHERE blob_hash = ?")
          .run(brokenRecord.contentBlobHash);
      } finally {
        rawDb.close();
      }

      const healthySession = storage.acceptInvoke({
        sessionId: "ses_healthy_after_corrupt",
        requestHash: "req_healthy_after_corrupt",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "healthy after missing blob",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(healthySession.kind, "accepted");

      await syncer.flushOnce();
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_healthy_after_corrupt").state,
        "confirmed",
      );
      assert.equal(storage.listPendingHubUrls().length, 0);
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("treats HTTP 409 without non-empty structured conflicts as transient error and never poisons healthy outbox rows", async () => {
    const { dir, storage } = createTempStorage("node-409-proxy");
    try {
      const hubUrl = "http://hub-409.test";
      const invoked = storage.acceptInvoke({
        sessionId: "ses_409_healthy",
        requestHash: "req_409_healthy",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "healthy prompt",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invoked.kind, "accepted");

      const entry1 = storage.appendTranscriptEntry({
        sessionId: "ses_409_healthy",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "first healthy message",
        completeness: "complete",
      });
      const entry2 = storage.appendTranscriptEntry({
        sessionId: "ses_409_healthy",
        turnId: invoked.turn.turnId,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "final",
        contentText: "second healthy message",
        completeness: "complete",
      });

      const initialPendingCount =
        storage.getStorageAndOutboxStats().outbox.pendingCount;
      assert.ok(initialPendingCount >= 5);

      let mode: "html_409" | "empty_conflicts_409" | "ok" = "html_409";
      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        fetchImpl: async (_input, init) => {
          if (mode === "html_409") {
            return new Response("<html><body>409 Conflict</body></html>", {
              status: 409,
              headers: { "content-type": "text/html" },
            });
          }
          if (mode === "empty_conflicts_409") {
            return new Response(
              JSON.stringify({
                acked: [],
                unconfirmed: [],
                conflicts: [],
              } satisfies HubIngestBatchAck),
              {
                status: 409,
                headers: { "content-type": "application/json" },
              },
            );
          }

          const payload = JSON.parse(
            typeof init?.body === "string" ? init.body : "",
          ) as HubIngestBatchRequest;
          return new Response(
            JSON.stringify({
              acked: [
                ...payload.blobs.map((b) => ({
                  factKind: "blob" as const,
                  factId: b.blobHash,
                  factHash: b.blobHash,
                })),
                ...payload.sessions.map((s) => ({
                  factKind: "session" as const,
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...payload.turns.map((t) => ({
                  factKind: "turn" as const,
                  factId: t.turn.turnId,
                  factHash: t.factHash,
                })),
                ...payload.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry" as const,
                  factId: e.entry.entryId,
                  factHash: e.factHash,
                })),
                ...payload.milestones.map((m) => ({
                  factKind: "milestone" as const,
                  factId: m.milestone.milestoneId,
                  factHash: m.factHash,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            } satisfies HubIngestBatchAck),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(
        storage.getStorageAndOutboxStats().outbox.pendingCount,
        initialPendingCount,
      );
      assert.equal(storage.listPendingHubUrls().length, 1);

      mode = "empty_conflicts_409";
      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(
        storage.getStorageAndOutboxStats().outbox.pendingCount,
        initialPendingCount,
      );
      assert.equal(storage.listPendingHubUrls().length, 1);

      mode = "ok";
      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_409_healthy").state,
        "confirmed",
      );
      assert.equal(storage.isTranscriptEntryHubConfirmed(entry1.entryId), true);
      assert.equal(storage.isTranscriptEntryHubConfirmed(entry2.entryId), true);
      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("monotonically backfills parentToolCallId on settled tool calls without altering settled fields or re-enqueueing equivalent replays", async () => {
    const { dir, storage } = createTempStorage("node-tool-backfill");
    try {
      const hubUrl = "http://hub-tool-backfill.test";
      const invoked = storage.acceptInvoke({
        sessionId: "ses_tool_backfill",
        requestHash: "req_tool_backfill",
        requestedTarget: { harness: "mcode", model: "minimax/MiniMax-M4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "tool backfill test",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invoked.kind, "accepted");

      const deliveredToolCalls: HubIngestBatchRequest["toolCalls"][number][] =
        [];
      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        fetchImpl: async (_input, init) => {
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
          deliveredToolCalls.push(...payload.toolCalls);
          const ack: HubIngestBatchAck = {
            acked: [
              ...payload.blobs.map((b) => ({
                factKind: "blob" as const,
                factId: b.blobHash,
                factHash: b.blobHash,
              })),
              ...payload.sessions.map((s) => ({
                factKind: "session" as const,
                factId: s.session.sessionId,
                factHash: s.factHash,
              })),
              ...payload.turns.map((t) => ({
                factKind: "turn" as const,
                factId: t.turn.turnId,
                factHash: t.factHash,
              })),
              ...payload.toolCalls.map((tc) => ({
                factKind: "tool_call" as const,
                factId: tc.toolCall.toolCallId,
                factHash: tc.factHash,
              })),
              ...payload.transcriptEntries.map((e) => ({
                factKind: "transcript_entry" as const,
                factId: e.entry.entryId,
                factHash: e.factHash,
              })),
              ...payload.milestones.map((m) => ({
                factKind: "milestone" as const,
                factId: m.milestone.milestoneId,
                factHash: m.factHash,
              })),
            ],
            unconfirmed: [],
            conflicts: [],
          };
          return new Response(JSON.stringify(ack), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      const t0 = "2026-12-13T10:00:00.000Z";
      const t1 = "2026-12-13T10:00:01.000Z";
      const t2 = "2026-12-13T10:00:02.000Z";

      storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        toolName: "tool",
        status: "in_progress",
        startedAt: t0,
        inputEntryId: "ent_in_1",
        completeness: "unknown",
      });

      const settled = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        toolName: "read",
        status: "completed",
        startedAt: t0,
        endedAt: t1,
        durationMs: 42,
        inputEntryId: "ent_in_2",
        outputEntryId: "ent_out_2",
        completeness: "complete",
      });
      assert.equal(settled.parentToolCallId, undefined);
      assert.equal(settled.status, "completed");

      await syncer.flushOnce();
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);
      assert.equal(deliveredToolCalls.length, 2);
      assert.equal(deliveredToolCalls[0]!.toolCall.status, "in_progress");
      assert.equal(deliveredToolCalls[1]!.toolCall.status, "completed");
      assert.equal(deliveredToolCalls[1]!.toolCall.parentToolCallId, undefined);

      // Equivalent terminal replay without new links must NOT re-enqueue into outbox.
      const eqReplayBeforeLink = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        toolName: "read",
        status: "completed",
        startedAt: t0,
        endedAt: t1,
        durationMs: 42,
        inputEntryId: "ent_in_2",
        outputEntryId: "ent_out_2",
        completeness: "complete",
      });
      assert.deepStrictEqual(eqReplayBeforeLink, settled);
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      // Late non-terminal packet must NOT regress status or enqueue outbox work.
      const lateNonTerminal = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        toolName: "bash",
        status: "in_progress",
        completeness: "unknown",
      });
      assert.deepStrictEqual(lateNonTerminal, settled);
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      // Post-terminal monotonic backfill sets parentToolCallId once while preserving all settled fields.
      const backfilled = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        parentToolCallId: "tc_parent_1",
        toolName: "bash",
        status: "failed",
        startedAt: t2,
        endedAt: t2,
        durationMs: 999,
        inputEntryId: "ent_in_tamper",
        outputEntryId: "ent_out_tamper",
        completeness: "partial_interrupted",
      });
      assert.equal(backfilled.parentToolCallId, "tc_parent_1");
      assert.equal(backfilled.toolName, "read");
      assert.equal(backfilled.status, "completed");
      assert.equal(backfilled.startedAt, t0);
      assert.equal(backfilled.endedAt, t1);
      assert.equal(backfilled.durationMs, 42);
      assert.equal(backfilled.inputEntryId, "ent_in_2");
      assert.equal(backfilled.outputEntryId, "ent_out_2");
      assert.equal(backfilled.completeness, "complete");
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 1);

      await syncer.flushOnce();
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);
      assert.equal(deliveredToolCalls.length, 3);
      assert.equal(
        deliveredToolCalls[2]!.toolCall.parentToolCallId,
        "tc_parent_1",
      );

      // Equivalent replay after backfill and attempt to overwrite parentToolCallId must both be no-ops in outbox.
      const eqReplayAfterLink = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        parentToolCallId: "tc_parent_1",
        toolName: "read",
        status: "completed",
        startedAt: t0,
        endedAt: t1,
        durationMs: 42,
        inputEntryId: "ent_in_2",
        outputEntryId: "ent_out_2",
        completeness: "complete",
      });
      assert.deepStrictEqual(eqReplayAfterLink, backfilled);
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      const parentOverwriteAttempt = storage.upsertToolCall({
        sessionId: "ses_tool_backfill",
        turnId: invoked.turn.turnId,
        toolCallId: "tc_child_1",
        parentToolCallId: "tc_parent_other",
        toolName: "read",
        status: "completed",
        completeness: "complete",
      });
      assert.equal(parentOverwriteAttempt.parentToolCallId, "tc_parent_1");
      assert.equal(storage.getStorageAndOutboxStats().outbox.pendingCount, 0);

      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
