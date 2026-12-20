import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  configApplyResponseSchema,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubIngestBatchAckSchema,
  hubIngestBatchRequestSchema,
  type HubIngestBatchAck,
  type HubIngestBatchRequest,
  type RawCatalog,
} from "@star/protocol";
import { hc } from "hono/client";

import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import {
  buildCallerArchiveIntent,
  normalizeHubUrl,
  resolveArchiveConfig,
} from "../../src/shared/env.ts";
import {
  fingerprintToken,
  summarizeDaemonConfig,
  writeNodeConfigAtomic,
} from "../../src/shared/node-config.ts";
import { inspectHubWorkReadOnly } from "../../src/shared/state-generation.ts";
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
  void client.api.v2.ingest.batch.$post({ json: validPayload });

  void client.api.v2.ingest.batch.$post({
    json: {
      ...validPayload,
      // @ts-expect-error -- blobs encoding must be strictly "base64"
      blobs: [{ ...validPayload.blobs[0]!, encoding: "utf8" }],
    },
  });

  void client.api.v2.ingest.batch.$post({
    json: {
      ...validPayload,
      // @ts-expect-error -- unknown fields must fail strict HubIngestBatchRequest typing
      unexpectedField: true,
    },
  });

  // @ts-expect-error -- /api/v1 routes were removed in Hub archive protocol v2
  void client.api.v1.ingest.batch.$post({ json: validPayload });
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
  readonly keepWorktree: false;
  readonly worktreeRetained: false;
} {
  return {
    mode: "inherit",
    requestedCwd: repoRoot,
    effectiveCwd: repoRoot,
    repoRoot,
    keepWorktree: false,
    worktreeRetained: false,
  };
}

void describe("Outbox storage and OutboxSyncer", () => {
  void it("canonicalizes hub URLs and rejects embedded credentials, queries, and fragments", () => {
    assert.deepStrictEqual(normalizeHubUrl("http://127.0.0.1:4310/"), {
      ok: true,
      hubUrl: "http://127.0.0.1:4310",
    });
    assert.deepStrictEqual(
      normalizeHubUrl("  https://HUB.Example.com:8443/api///  "),
      {
        ok: true,
        hubUrl: "https://hub.example.com:8443/api",
      },
    );
    assert.deepStrictEqual(normalizeHubUrl("HTTP://LOCALHOST:80/"), {
      ok: true,
      hubUrl: "http://localhost",
    });

    for (const badUrl of [
      "",
      "   ",
      "ftp://hub.example.com",
      "http://user:pass@127.0.0.1:4310",
      "http://user@127.0.0.1:4310",
      "http://127.0.0.1:4310?token=leak",
      "http://127.0.0.1:4310?",
      "http://127.0.0.1:4310#frag",
      "http://127.0.0.1:4310/#",
    ]) {
      const normalized = normalizeHubUrl(badUrl);
      assert.equal(normalized.ok, false, `Expected failure for '${badUrl}'`);
      assert.equal(normalized.code, "INVALID_HUB_URL");
    }

    const secretSensitiveInputs: readonly {
      readonly input: string;
      readonly secrets: readonly string[];
    }[] = [
      {
        input: "http://secret-user:secret-pass@127.0.0.1:4310",
        secrets: ["secret-user", "secret-pass"],
      },
      {
        input: "http://secret-only-user@127.0.0.1:4310",
        secrets: ["secret-only-user"],
      },
      {
        input: "http://127.0.0.1:4310?token=secret-query-tok",
        secrets: ["secret-query-tok", "token="],
      },
      {
        input: "http://127.0.0.1:4310#secret-frag-tok",
        secrets: ["secret-frag-tok"],
      },
      {
        input:
          "ftp://u:secret-ftp-pass@127.0.0.1:4310?token=secret-ftp-q#secret-ftp-f",
        secrets: ["secret-ftp-pass", "secret-ftp-q", "secret-ftp-f"],
      },
      {
        input: "not a url?token=secret-unparsed-q#secret-unparsed-f",
        secrets: ["secret-unparsed-q", "secret-unparsed-f"],
      },
      {
        input: "http://u:secret-malformed-pass@[::1",
        secrets: ["secret-malformed-pass"],
      },
      {
        input: "secret-bare-token-accidentally-in-url",
        secrets: ["secret-bare-token-accidentally-in-url"],
      },
    ];
    for (const testCase of secretSensitiveInputs) {
      const normalized = normalizeHubUrl(testCase.input);
      assert.equal(normalized.ok, false);
      if (!normalized.ok) {
        for (const secret of testCase.secrets) {
          assert.equal(
            normalized.message.includes(secret),
            false,
            `normalizeHubUrl error must not echo '${secret}'`,
          );
        }
      }
      const archiveCfg = resolveArchiveConfig({
        STAR_HUB_INGEST_URL: testCase.input,
      });
      assert.equal(archiveCfg.ok, false);
      if (!archiveCfg.ok) {
        for (const secret of testCase.secrets) {
          assert.equal(
            archiveCfg.message.includes(secret),
            false,
            `resolveArchiveConfig error must not echo '${secret}'`,
          );
        }
      }
    }

    assert.deepStrictEqual(resolveArchiveConfig({}), {
      ok: true,
      archiveMode: "local_only",
    });
    assert.deepStrictEqual(
      resolveArchiveConfig({
        STAR_HUB_INGEST_URL: "http://127.0.0.1:4310/",
        STAR_HUB_INGEST_TOKEN: "tok_test_env",
      }),
      {
        ok: true,
        archiveMode: "hub",
        archiveHubUrl: "http://127.0.0.1:4310",
      },
    );
    assert.equal(
      resolveArchiveConfig({
        STAR_HUB_INGEST_URL: "http://127.0.0.1:4310?a=1",
      }).ok,
      false,
    );
  });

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
        resolveHubAuth: (url) =>
          url === hubUrl
            ? { token: "secret-ingest-token", source: "ephemeral" }
            : { token: null, source: "none" },
        fetchImpl: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          assert.equal(url, `${hubUrl}/api/v2/ingest/batch`);
          const headers = new Headers(init?.headers);
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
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
            headers: {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            },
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
      let activeHubUrl = hubOld;
      let hubOldRequests = 0;
      let hubNewRequests = 0;

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: activeHubUrl,
        }),
        resolveHubAuth: (url) =>
          url === hubOld
            ? { token: "old-token", source: "ephemeral" }
            : url === hubNew
              ? { token: "new-token", source: "ephemeral" }
              : { token: null, source: "none" },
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
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );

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
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          }

          assert.equal(url, `${hubOld}/api/v2/ingest/batch`);
          hubOldRequests += 1;

          if (mode === "401") {
            return new Response(
              JSON.stringify({ code: "UNAUTHORIZED", message: "bad token" }),
              {
                status: 401,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          }
          if (mode === "500") {
            return new Response("internal fail", {
              status: 500,
              headers: {
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            });
          }
          if (mode === "malformed") {
            return new Response(JSON.stringify({ unexpected: true }), {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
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
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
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
              {
                status: 409,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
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
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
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
        // Single-hub syncer keeps both Hub Old and inactive Hub New pending with zero traffic to Hub New.
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_new").state,
          "pending",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_old").state,
          "pending",
        );
        assert.ok(
          storage.getStorageAndOutboxStats().outbox.lastSyncError !== undefined,
        );
      }
      assert.equal(hubNewRequests, 0);
      assert.equal(hubOldRequests, 4);
      assert.ok(initialPending >= 4);

      // Switching the sole active Hub to hubNew syncs ses_new cleanly without touching hubOld.
      activeHubUrl = hubNew;
      await syncer.flushOnce();
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_new").state,
        "confirmed",
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_old").state,
        "pending",
      );
      assert.equal(hubNewRequests, 1);
      assert.equal(hubOldRequests, 4);

      activeHubUrl = hubOld;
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
        resolveHubAuth: () => ({ token: "test-token", source: "ephemeral" }),
        fetchImpl: async (_input, init) => {
          batchCount += 1;
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );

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
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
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
        resolveHubAuth: () => ({ token: "requeue-token", source: "ephemeral" }),
        fetchImpl: async (_input, init) => {
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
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
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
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
      assert.equal(storage.hasPendingOutboxForHub(hubUrl), false);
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
        resolveHubAuth: () => ({ token: "test-token", source: "ephemeral" }),
        fetchImpl: async (_input, init) => {
          if (mode === "html_409") {
            return new Response("<html><body>409 Conflict</body></html>", {
              status: 409,
              headers: {
                "content-type": "text/html",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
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
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          }

          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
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
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
          );
        },
      });

      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(
        storage.getStorageAndOutboxStats().outbox.pendingCount,
        initialPendingCount,
      );
      assert.equal(storage.hasPendingOutboxForHub(hubUrl), true);

      mode = "empty_conflicts_409";
      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(
        storage.getStorageAndOutboxStats().outbox.pendingCount,
        initialPendingCount,
      );
      assert.equal(storage.hasPendingOutboxForHub(hubUrl), true);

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
        resolveHubAuth: () => ({ token: "test-token", source: "ephemeral" }),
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
            headers: {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            },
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

  void it("migrates legacy hub_sync_state, separates heartbeat from fact ack, isolates per-hub sync states, and scopes turn archive status", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-outbox-migrate-"));
    const dbPath = path.join(dir, "legacy.sqlite");
    const hubA = "http://hub-a.test";
    const hubB = "http://hub-b.test";
    try {
      // Seed a generation-2 hub_sync_state table without last_fact_ack_at, last_heartbeat_at, or auth_state.
      const legacyDb = new DatabaseSync(dbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
          INSERT INTO node_meta (key, value) VALUES ('storage_generation', '2'), ('schema_version', '2');
          CREATE TABLE hub_sync_state (
            target_hub_url TEXT PRIMARY KEY,
            acked_count INTEGER NOT NULL DEFAULT 0,
            last_sync_at TEXT,
            last_sync_error TEXT
          ) STRICT;
          INSERT INTO hub_sync_state (target_hub_url, acked_count, last_sync_at, last_sync_error)
          VALUES ('${hubA}', 5, '2026-12-01T00:00:00.000Z', NULL);
        `);
      } finally {
        legacyDb.close();
      }

      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-migrate",
      });
      try {
        const migratedState = storage.getHubSyncContext()?.status;
        assert.ok(migratedState !== undefined);
        assert.equal(migratedState.hubUrl, hubA);
        assert.equal(migratedState.ackedCount, 5);
        assert.equal(migratedState.authState, "ok");
        assert.equal(migratedState.lastFactAckAt, undefined);
        assert.equal(migratedState.lastHeartbeatAt, undefined);

        // Create session on Hub B: heartbeat on Hub B must NOT mark session confirmed or populate lastFactAckAt!
        const invokedB = storage.acceptInvoke({
          sessionId: "ses_hb_only",
          requestHash: "req_hb_only",
          requestedTarget: { harness: "codex", model: "gpt-5.4" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "turn 1 prompt",
          archiveMode: "hub",
          archiveHubUrl: `${hubB}/`,
        });
        assert.equal(invokedB.kind, "accepted");
        if (invokedB.kind !== "accepted") return;

        const hbAt = "2026-12-14T01:00:00.000Z";
        storage.recordHubTelemetrySynced(hubB, hbAt);

        // Node-level quota_snapshot acks advance heartbeat contact time, never archive lastFactAckAt.
        const savedQuota = storage.saveQuotaSnapshot(
          {
            harness: "codex",
            observedAt: "2026-12-14T01:00:30.000Z",
            windows: [],
          },
          { targetHubUrl: hubB },
        );
        const quotaBatch = storage.readPendingOutboxBatch({
          targetHubUrl: hubB,
        });
        assert.ok(quotaBatch !== undefined);
        const quotaRows = quotaBatch.sentRows.filter(
          (r) => r.factKind === "quota_snapshot",
        );
        assert.equal(quotaRows.length, 1);
        storage.applyHubBatchAck({
          targetHubUrl: hubB,
          sentRows: quotaRows,
          ack: {
            acked: [
              {
                factKind: "quota_snapshot",
                factId: savedQuota.snapshotId,
                factHash: quotaRows[0]!.factHash,
              },
            ],
            unconfirmed: [],
            conflicts: [],
          },
          syncedAt: "2026-12-14T01:00:45.000Z",
          hadTelemetry: false,
        });

        const sesBStatusBeforeAck =
          storage.getSessionArchiveSyncStatus("ses_hb_only");
        assert.equal(sesBStatusBeforeAck.archiveHubUrl, hubB);
        assert.equal(sesBStatusBeforeAck.state, "pending");
        assert.equal(sesBStatusBeforeAck.lastFactAckAt, undefined);
        assert.equal(sesBStatusBeforeAck.lastSyncAt, undefined);
        assert.equal(
          sesBStatusBeforeAck.lastHeartbeatAt,
          "2026-12-14T01:00:45.000Z",
        );

        // Even with unconfirmed ack (deletedCount=0) and hadTelemetry=true, lastFactAckAt stays undefined!
        const batchBeforeAck = storage.readPendingOutboxBatch({
          targetHubUrl: hubB,
        });
        assert.ok(batchBeforeAck !== undefined);
        storage.applyHubBatchAck({
          targetHubUrl: hubB,
          sentRows: batchBeforeAck.sentRows,
          ack: {
            acked: [],
            unconfirmed: [
              {
                factKind: "turn",
                factId: invokedB.turn.turnId,
                reason: "UNCONFIRMED",
              },
            ],
            conflicts: [],
          },
          syncedAt: "2026-12-14T01:01:00.000Z",
          hadTelemetry: true,
        });
        const afterUnconfirmed =
          storage.getSessionArchiveSyncStatus("ses_hb_only");
        assert.equal(afterUnconfirmed.state, "pending");
        assert.equal(afterUnconfirmed.lastFactAckAt, undefined);
        assert.equal(
          afterUnconfirmed.lastHeartbeatAt,
          "2026-12-14T01:01:00.000Z",
        );

        // Settle Turn 1 and ack all pending facts for Turn 1 on Hub B -> confirmed, lastFactAckAt advances!
        storage.settleTurn({
          turnId: invokedB.turn.turnId,
          status: "completed",
          resultText: "turn 1 done",
          observedTarget: { nativeSessionId: "nat_hb_1" },
          nativeContextRecoverable: true,
        });
        const batchAck = storage.readPendingOutboxBatch({ targetHubUrl: hubB });
        assert.ok(batchAck !== undefined);
        const factAckAt = "2026-12-14T01:02:00.000Z";
        storage.applyHubBatchAck({
          targetHubUrl: hubB,
          sentRows: batchAck.sentRows,
          ack: {
            acked: batchAck.sentRows.map((r) => ({
              factKind: r.factKind,
              factId: r.factId,
              factHash: r.factHash,
            })),
            unconfirmed: [],
            conflicts: [],
          },
          syncedAt: factAckAt,
          hadTelemetry: false,
        });
        const turn1Id = invokedB.turn.turnId;
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_hb_only").state,
          "confirmed",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_hb_only").lastFactAckAt,
          factAckAt,
        );

        // Later heartbeat advances lastHeartbeatAt without changing lastFactAckAt.
        const laterHb = "2026-12-14T01:03:00.000Z";
        storage.recordHubTelemetrySynced(hubB, laterHb);
        const afterLaterHb = storage.getSessionArchiveSyncStatus("ses_hb_only");
        assert.equal(afterLaterHb.lastFactAckAt, factAckAt);
        assert.equal(afterLaterHb.lastSyncAt, factAckAt);
        assert.equal(afterLaterHb.lastHeartbeatAt, laterHb);

        // Add Turn 2 while offline: Turn 1 remains confirmed, Turn 2 and session are pending!
        const send2 = storage.acceptSend({
          sessionId: "ses_hb_only",
          requestHash: "req_hb_turn2",
          prompt: "turn 2 prompt",
        });
        assert.equal(send2.kind, "accepted");
        if (send2.kind !== "accepted") return;

        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_hb_only").state,
          "pending",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_hb_only", {
            turnId: turn1Id,
          }).state,
          "confirmed",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus("ses_hb_only", {
            turnId: send2.turn.turnId,
          }).state,
          "pending",
        );

        // Record missing_token error on Hub A and check per-hub isolation in getHubSyncContext().
        storage.recordHubSyncError(
          hubA,
          "Missing ingest token for http://hub-a.test",
          { authState: "missing_token" },
        );
        const stateA = storage.getHubSyncContext(hubA)?.status;
        const stateB = storage.getHubSyncContext(hubB)?.status;
        assert.equal(stateA?.authState, "missing_token");
        assert.equal(
          stateA?.lastSyncError,
          "Missing ingest token for http://hub-a.test",
        );
        assert.equal(stateB?.authState, "ok");
        assert.equal(stateB?.lastFactAckAt, factAckAt);
        assert.equal(stateB?.lastHeartbeatAt, laterHb);
        assert.ok((stateB?.pendingCount ?? 0) > 0);
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("syncs strictly to the single active Hub without concurrent multi-hub retry, pauses on missing_token/401/paused, and resumes cleanly", async () => {
    const { dir, storage } = createTempStorage("node-single-hub-auth");
    try {
      const hubA = "http://hub-a.test";
      const hubB = "http://hub-b.test";
      const tokenA = "secret-ingest-a";
      const tokenB = "secret-ingest-b";

      const sesA = storage.acceptInvoke({
        sessionId: "ses_hub_a",
        requestHash: "req_hub_a",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "prompt for hub A",
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(sesA.kind, "accepted");

      const sesB = storage.acceptInvoke({
        sessionId: "ses_hub_b",
        requestHash: "req_hub_b",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "prompt for hub B",
        archiveMode: "hub",
        archiveHubUrl: hubB,
      });
      assert.equal(sesB.kind, "accepted");

      let activeHubUrl = hubB;
      let paused = false;
      const tokensByHub = new Map<string, string>([[hubB, tokenB]]);
      let rejectHubA = false;
      const seenAuthByHub = new Map<string, (string | null)[]>();
      const telemetryUrls: string[] = [];

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: activeHubUrl,
        }),
        getTargetHubUrl: () => activeHubUrl,
        isPaused: () => paused,
        resolveHubAuth: (url) => {
          const token = tokensByHub.get(url) ?? null;
          return token !== null
            ? { token, source: "ephemeral" }
            : { token: null, source: "none" };
        },
        getTelemetrySnapshot: () => ({
          catalog: {
            nodeId: "node-single-hub-auth",
            observedAt: new Date().toISOString(),
            harnesses: [],
            models: [],
          },
        }),
        fetchImpl: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          const base = url.replace(/\/api\/v2\/ingest\/batch$/u, "");
          const authHeader = new Headers(init?.headers).get("authorization");
          const list = seenAuthByHub.get(base) ?? [];
          list.push(authHeader);
          seenAuthByHub.set(base, list);

          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
          if (
            payload.catalog !== undefined ||
            payload.diagnostics !== undefined
          ) {
            telemetryUrls.push(base);
          }

          if (
            base === hubA &&
            (rejectHubA || authHeader !== `Bearer ${tokenA}`)
          ) {
            return new Response(
              JSON.stringify({ code: "UNAUTHORIZED", message: "bad token A" }),
              {
                status: 401,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          }
          if (base === hubB && authHeader !== `Bearer ${tokenB}`) {
            return new Response(
              JSON.stringify({ code: "UNAUTHORIZED", message: "bad token B" }),
              {
                status: 401,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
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
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
          );
        },
      });

      // Phase 1: Active Hub is B -> only Hub B is synced; Hub A receives zero requests.
      await syncer.flushOnce({ includeTelemetry: true });
      assert.equal(seenAuthByHub.get(hubA), undefined);
      assert.deepStrictEqual(seenAuthByHub.get(hubB), [`Bearer ${tokenB}`]);
      assert.deepStrictEqual(telemetryUrls, [hubB]);
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_b").state,
        "confirmed",
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_a").state,
        "pending",
      );

      // Phase 2: Switch active Hub to A with missing token -> Hub A enters missing_token without leaking tokenB.
      activeHubUrl = hubA;
      await syncer.flushOnce({ includeTelemetry: true, respectBackoff: false });
      assert.equal(seenAuthByHub.get(hubA), undefined);
      const stateA1 = storage.getHubSyncContext(hubA)?.status;
      assert.equal(stateA1?.authState, "missing_token");
      assert.ok((stateA1?.pendingCount ?? 0) > 0);
      assert.equal(stateA1?.lastSyncError?.includes(tokenB), false);

      // Phase 3: Provide wrong token for Hub A -> 401 -> authState = 'rejected'.
      tokensByHub.set(hubA, "wrong-token-for-a");
      rejectHubA = true;
      await syncer.flushOnce({ includeTelemetry: true, respectBackoff: false });
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_a").state,
        "pending",
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_a").authState,
        "rejected",
      );

      // Phase 4: Pause -> flushOnce sends zero requests even with valid token.
      rejectHubA = false;
      tokensByHub.set(hubA, tokenA);
      paused = true;
      const hubAAttemptsWhileRejected = seenAuthByHub.get(hubA)?.length ?? 0;
      await syncer.flushOnce({ includeTelemetry: true, respectBackoff: false });
      assert.equal(
        seenAuthByHub.get(hubA)?.length ?? 0,
        hubAAttemptsWhileRejected,
      );

      // Phase 5: Unpause -> backlog drains to Hub A with tokenA only!
      paused = false;
      syncer.notifyAuthUpdated();
      await syncer.flushOnce({ respectBackoff: false });
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_a").state,
        "confirmed",
      );
      assert.equal(
        storage.getSessionArchiveSyncStatus("ses_hub_a").authState,
        "ok",
      );
      assert.equal(
        seenAuthByHub.get(hubA)?.includes(`Bearer ${tokenB}`),
        false,
      );
      assert.equal(
        seenAuthByHub.get(hubB)?.includes(`Bearer ${tokenA}`),
        false,
      );

      await syncer.stop();
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("tracks ephemeral per-hub env tokens in DaemonCoordinator without persisting them and exposes per-hub diagnostics", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-coord-per-hub-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:19991";
    const hubB = "http://127.0.0.1:19992";
    const tokenA = "ephemeral-secret-token-a";
    const tokenB = "ephemeral-secret-token-b";
    try {
      // 1. Start coordinator with Hub A trailing slash + tokenA, create a pending session, then shut down.
      const storage1 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-coord-per-hub",
      });
      const coord1 = new DaemonCoordinator({
        storage: storage1,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: `${hubA}/`,
          STAR_HUB_INGEST_TOKEN: tokenA,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        assert.deepStrictEqual(coord1.resolveHubAuth(`${hubA}/`), {
          token: tokenA,
          source: "ephemeral",
        });
        assert.deepStrictEqual(coord1.resolveHubAuth(hubB), {
          token: null,
          source: "none",
        });
        const accepted = storage1.acceptInvoke({
          sessionId: "ses_coord_a",
          requestHash: "req_coord_a",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "queued for A",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });
        assert.equal(accepted.kind, "accepted");
      } finally {
        await coord1.shutdown();
      }

      // 2. Restart coordinator with Hub B + tokenB -> tokenA must NOT be persisted anywhere!
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-coord-per-hub",
      });
      const coord2 = new DaemonCoordinator({
        storage: storage2,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        assert.deepStrictEqual(coord2.resolveHubAuth(hubA), {
          token: null,
          source: "none",
        });
        assert.deepStrictEqual(coord2.resolveHubAuth(hubB), {
          token: tokenB,
          source: "ephemeral",
        });

        const diag = await coord2.getDiagnostics({
          cwd: dir,
          refreshHarnesses: false,
        });
        assert.equal(diag.outbox.configuredHubUrl, hubB);
        assert.equal(diag.outbox.sync?.hubUrl, hubB);
        assert.equal(diag.outbox.sync?.authAvailable, true);
        assert.equal(diag.outbox.sync?.authSource, "ephemeral");
        assert.ok(diag.outbox.pendingCount > 0);

        const sesAStatus = await coord2.getSessionStatusLive("ses_coord_a");
        assert.equal(sesAStatus?.archiveSync?.authState, "missing_token");
        assert.equal(sesAStatus?.archiveSync?.state, "pending");

        // Neither token may appear in diagnostics or session status JSON.
        const serialized = JSON.stringify({ diag, sesAStatus });
        assert.equal(serialized.includes(tokenA), false);
        assert.equal(serialized.includes(tokenB), false);
      } finally {
        await coord2.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("normalizes targetHubUrl at StarStorage entry points without duplicating hub_sync_state rows", () => {
    const { dir, storage } = createTempStorage("node-normalize-storage");
    try {
      const canonicalHub = "http://hub-norm.test";
      const unnormalizedHubA = "HTTP://HUB-NORM.test:80/";
      const unnormalizedHubB = "  http://hub-norm.test///  ";

      const accepted = storage.acceptInvoke({
        sessionId: "ses_norm_1",
        requestHash: "req_norm_1",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "normalize test",
        archiveMode: "hub",
        archiveHubUrl: unnormalizedHubA,
      });
      assert.equal(accepted.kind, "accepted");

      storage.recordHubSyncError(unnormalizedHubA, "transient network error");
      storage.recordHubTelemetrySynced(
        unnormalizedHubB,
        "2026-12-14T00:00:01.000Z",
      );

      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: unnormalizedHubB,
      });
      assert.ok(batch !== undefined);
      assert.equal(batch.targetHubUrl, canonicalHub);
      assert.ok(batch.sentRows.length > 0);

      const sessionRow = batch.sentRows.find((r) => r.factKind === "session");
      assert.ok(sessionRow !== undefined);
      const conflictsMarked = storage.recordHubBatchConflicts({
        targetHubUrl: unnormalizedHubA,
        sentRows: [sessionRow],
        conflicts: [
          {
            factKind: "session",
            factId: sessionRow.factId,
            existingFactHash: "other_hash",
            incomingFactHash: sessionRow.factHash,
          },
        ],
        errorMessage: "409 conflict on session",
        syncedAt: "2026-12-14T00:00:02.000Z",
      });
      assert.equal(conflictsMarked, 1);

      const remaining = batch.sentRows.filter((r) => r.factKind !== "session");
      const acked = storage.applyHubBatchAck({
        targetHubUrl: unnormalizedHubA,
        sentRows: remaining,
        ack: {
          acked: remaining.map((r) => ({
            factKind: r.factKind,
            factId: r.factId,
            factHash: r.factHash,
          })),
          unconfirmed: [],
          conflicts: [],
        },
        syncedAt: "2026-12-14T00:00:03.000Z",
      });
      assert.equal(acked.deletedCount, remaining.length);

      const state = storage.getHubSyncContext()?.status;
      assert.ok(state !== undefined);
      assert.equal(state.hubUrl, canonicalHub);
      assert.equal(state.ackedCount, remaining.length);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("does not mark retired hubs or closed confirmed sessions as missing_token when switching hubs without the old token", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-retired-hub-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:19993";
    const hubB = "http://127.0.0.1:19994";
    const tokenB = "ephemeral-secret-b";
    let retiredTurnId = "";

    try {
      // 1. Seed a closed, 100%-confirmed session on Hub A (pendingCount === 0),
      //    plus simulate a stale missing_token row left on Hub A while it was default.
      const storage1 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-retired-hub",
      });
      try {
        const accepted = storage1.acceptInvoke({
          sessionId: "ses_retired_a",
          requestHash: "req_retired_a",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "retired prompt",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });
        assert.equal(accepted.kind, "accepted");
        if (accepted.kind !== "accepted") return;
        retiredTurnId = accepted.turn.turnId;

        storage1.settleTurn({
          turnId: retiredTurnId,
          status: "completed",
          resultText: "done",
          nativeContextRecoverable: true,
        });
        storage1.closeSession("ses_retired_a");

        const batch = storage1.readPendingOutboxBatch({ targetHubUrl: hubA });
        assert.ok(batch !== undefined);
        storage1.applyHubBatchAck({
          targetHubUrl: hubA,
          sentRows: batch.sentRows,
          ack: {
            acked: batch.sentRows.map((r) => ({
              factKind: r.factKind,
              factId: r.factId,
              factHash: r.factHash,
            })),
            unconfirmed: [],
            conflicts: [],
          },
          syncedAt: "2026-12-14T02:00:00.000Z",
        });
        assert.equal(storage1.hasPendingOutboxForHub(hubA), false);
      } finally {
        storage1.close();
      }

      // 2a. Restart on Hub B (with tokenB, NO tokenA) -> retired Hub A must report authState="ok" without error!
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-retired-hub",
      });
      const coordB = new DaemonCoordinator({
        storage: storage2,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const diagB = await coordB.getDiagnostics({
          cwd: dir,
          refreshHarnesses: false,
        });
        assert.equal(diagB.outbox.configuredHubUrl, hubB);
        assert.equal(diagB.outbox.sync?.hubUrl, hubB);
        assert.equal(diagB.outbox.sync?.authState, "ok");

        const sesStatusLive =
          await coordB.getSessionStatusLive("ses_retired_a");
        assert.equal(sesStatusLive?.archiveSync?.state, "confirmed");
        assert.equal(sesStatusLive?.archiveSync?.authState, "ok");
        assert.equal(sesStatusLive?.archiveSync?.pendingCount, 0);
        assert.equal(sesStatusLive?.archiveSync?.lastSyncError, undefined);

        const turnStatusLive = await coordB.getTurnStatusLive(retiredTurnId);
        assert.equal(turnStatusLive?.archiveSync?.state, "confirmed");
        assert.equal(turnStatusLive?.archiveSync?.authState, "ok");
        assert.equal(turnStatusLive?.archiveSync?.pendingCount, 0);
        assert.equal(turnStatusLive?.archiveSync?.lastSyncError, undefined);

        // 2b. Even if Hub A previously had a stale missing_token row (e.g. from being default without a token),
        //     switching to local_only or Hub B must not report missing_token or leak the pause error.
        storage2.recordHubSyncError(
          hubA,
          `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
          { authState: "missing_token" },
        );
        const sesAfterStale =
          await coordB.getSessionStatusLive("ses_retired_a");
        assert.equal(sesAfterStale?.archiveSync?.state, "confirmed");
        assert.equal(sesAfterStale?.archiveSync?.authState, "ok");
        assert.equal(sesAfterStale?.archiveSync?.lastSyncError, undefined);
      } finally {
        await coordB.shutdown();
      }

      // 2c. Restart in local_only mode (no STAR_HUB_INGEST_URL) with stale missing_token row on retired Hub A:
      //     single-hub diagnostics clear stale retired missing_token error.
      const storageLocal = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-retired-hub",
      });
      const coordLocal = new DaemonCoordinator({
        storage: storageLocal,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const diagLocal = await coordLocal.getDiagnostics({
          cwd: dir,
          refreshHarnesses: false,
        });
        assert.equal(diagLocal.outbox.lastSyncError, undefined);
        assert.equal(diagLocal.outbox.sync?.authState, "ok");
      } finally {
        await coordLocal.shutdown();
      }

      // 3. Contrast: If an OPEN session on Hub A still exists (even with pendingCount === 0),
      //    Hub A still requires auth when switched to Hub B without tokenA.
      const storageOpen = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-retired-hub",
      });
      const openAccepted = storageOpen.acceptInvoke({
        sessionId: "ses_open_a",
        requestHash: "req_open_a",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "open prompt",
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(openAccepted.kind, "accepted");
      if (openAccepted.kind !== "accepted") return;
      storageOpen.settleTurn({
        turnId: openAccepted.turn.turnId,
        status: "completed",
        resultText: "open turn 1 done",
        nativeContextRecoverable: true,
      });
      const openBatch = storageOpen.readPendingOutboxBatch({
        targetHubUrl: hubA,
      });
      assert.ok(openBatch !== undefined);
      storageOpen.applyHubBatchAck({
        targetHubUrl: hubA,
        sentRows: openBatch.sentRows,
        ack: {
          acked: openBatch.sentRows.map((r) => ({
            factKind: r.factKind,
            factId: r.factId,
            factHash: r.factHash,
          })),
          unconfirmed: [],
          conflicts: [],
        },
        syncedAt: "2026-12-14T02:01:00.000Z",
      });
      assert.equal(storageOpen.hasPendingOutboxForHub(hubA), false);

      const coordWithOpen = new DaemonCoordinator({
        storage: storageOpen,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const openStatus =
          await coordWithOpen.getSessionStatusLive("ses_open_a");
        assert.equal(openStatus?.archiveSync?.authState, "missing_token");
        // Closed & confirmed historical session on the same hub still does not carry missing_token!
        const closedStatus =
          await coordWithOpen.getSessionStatusLive("ses_retired_a");
        assert.equal(closedStatus?.archiveSync?.state, "confirmed");
        assert.equal(closedStatus?.archiveSync?.authState, "ok");
        assert.equal(closedStatus?.archiveSync?.lastSyncError, undefined);
      } finally {
        await coordWithOpen.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("clears stale missing_token state and error when valid auth is provided, while preserving real rejected and network errors until HTTP sync succeeds", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-clear-missing-token-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:19995";
    const hubB = "http://127.0.0.1:19996";
    const tokenA = "restored-token-a";
    const tokenB = "active-token-b";

    try {
      // 1. Create an open session on Hub A with Turn 1 confirmed (pendingCount === 0)
      //    and seed hub_sync_state with missing_token + missing token error.
      const storage1 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-clear-missing",
      });
      let turnAId = "";
      try {
        const acceptedA = storage1.acceptInvoke({
          sessionId: "ses_clear_a",
          requestHash: "req_clear_a",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "turn 1 on A",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });
        assert.equal(acceptedA.kind, "accepted");
        if (acceptedA.kind !== "accepted") return;
        turnAId = acceptedA.turn.turnId;

        storage1.settleTurn({
          turnId: turnAId,
          status: "completed",
          resultText: "done",
          nativeContextRecoverable: true,
        });
        const batch = storage1.readPendingOutboxBatch({ targetHubUrl: hubA });
        assert.ok(batch !== undefined);
        storage1.applyHubBatchAck({
          targetHubUrl: hubA,
          sentRows: batch.sentRows,
          ack: {
            acked: batch.sentRows.map((r) => ({
              factKind: r.factKind,
              factId: r.factId,
              factHash: r.factHash,
            })),
            unconfirmed: [],
            conflicts: [],
          },
          syncedAt: "2026-12-14T02:10:00.000Z",
        });

        storage1.recordHubSyncError(
          hubA,
          `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
          { authState: "missing_token" },
        );
      } finally {
        storage1.close();
      }

      // 2. Start coordinator on Hub B (no tokenA yet) -> open session on Hub A reports missing_token.
      //    Then provide tokenA via setEphemeralHubToken (with pendingCount === 0, no HTTP request will fire):
      //    SQLite hub_sync_state, diagnostics, session detail, and turn detail must ALL clear missing_token immediately!
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-clear-missing",
      });
      const coord = new DaemonCoordinator({
        storage: storage2,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const sesBefore = await coord.getSessionStatusLive("ses_clear_a");
        assert.equal(sesBefore?.archiveSync?.authState, "missing_token");
        assert.ok(
          sesBefore?.archiveSync?.lastSyncError?.includes(
            "Missing ingest token",
          ),
        );

        coord.setEphemeralHubToken(hubA, tokenA);

        const sesStatusAfter = await coord.getSessionStatusLive("ses_clear_a");
        assert.equal(sesStatusAfter?.archiveSync?.authState, "ok");
        assert.equal(sesStatusAfter?.archiveSync?.lastSyncError, undefined);

        const turnStatusAfter = await coord.getTurnStatusLive(turnAId);
        assert.equal(turnStatusAfter?.archiveSync?.authState, "ok");
        assert.equal(turnStatusAfter?.archiveSync?.lastSyncError, undefined);

        // 3. Contrast: Genuine 401/403 'rejected' and network errors must NOT be cleared by setEphemeralHubToken alone.
        storage2.recordHubSyncError(hubA, "Hub ingest HTTP 401: Unauthorized", {
          authState: "rejected",
        });
        coord.setEphemeralHubToken(hubA, "updated-token-not-yet-synced");

        const sesRejected = await coord.getSessionStatusLive("ses_clear_a");
        assert.equal(sesRejected?.archiveSync?.authState, "rejected");
        assert.equal(
          sesRejected?.archiveSync?.lastSyncError,
          "Hub ingest HTTP 401: Unauthorized",
        );

        storage2.recordHubSyncError(hubA, "Hub sync failed: ECONNREFUSED", {
          authState: "ok",
        });
        coord.setEphemeralHubToken(hubA, tokenA);
        const sesNet = await coord.getSessionStatusLive("ses_clear_a");
        assert.equal(sesNet?.archiveSync?.authState, "ok");
        assert.equal(
          sesNet?.archiveSync?.lastSyncError,
          "Hub sync failed: ECONNREFUSED",
        );
      } finally {
        await coord.shutdown();
      }

      // 4. Dynamic resolvePersistedHubAuth returning a token without setEphemeralHubToken
      //    must also immediately read as authState="ok" without missing-token error, while
      //    preserving any 409 conflictError on outbox rows.
      const storage3 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-clear-missing",
      });
      storage3.recordHubSyncError(
        hubA,
        `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
        { authState: "missing_token" },
      );
      let dynamicPersistedToken: string | null = null;
      const coordPersisted = new DaemonCoordinator({
        storage: storage3,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
        resolvePersistedHubAuth: (url) =>
          url === hubA && dynamicPersistedToken !== null
            ? { token: dynamicPersistedToken, source: "persisted" }
            : { token: null, source: "none" },
      });
      try {
        dynamicPersistedToken = "persisted-token-a";
        const sesPersisted =
          await coordPersisted.getSessionStatusLive("ses_clear_a");
        assert.equal(sesPersisted?.archiveSync?.authState, "ok");
        assert.equal(sesPersisted?.archiveSync?.lastSyncError, undefined);

        // If an outbox row also has a 409 conflict_error, clearing missing_token must preserve it!
        const sendConflict = storage3.acceptInvoke({
          sessionId: "ses_clear_conflict",
          requestHash: "req_clear_conflict",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "turn conflict",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });
        assert.equal(sendConflict.kind, "accepted");
        const conflictBatch = storage3.readPendingOutboxBatch({
          targetHubUrl: hubA,
        });
        assert.ok(
          conflictBatch !== undefined && conflictBatch.sentRows.length > 0,
        );
        const targetRow = conflictBatch.sentRows[0]!;
        storage3.recordHubBatchConflicts({
          targetHubUrl: hubA,
          sentRows: [targetRow],
          conflicts: [
            {
              factKind: targetRow.factKind,
              factId: targetRow.factId,
              existingFactHash: "other_hash",
              incomingFactHash: targetRow.factHash,
            },
          ],
          errorMessage: "409 conflict message",
          syncedAt: "2026-12-14T02:11:00.000Z",
        });
        storage3.recordHubSyncError(
          hubA,
          `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
          { authState: "missing_token" },
        );
        const ctxConflict = storage3.getHubSyncContext(hubA);
        assert.ok(ctxConflict?.conflictError?.includes("Hub 409 conflict"));
      } finally {
        await coordPersisted.shutdown();
      }

      // 5. Startup reconciliation & OutboxSyncer.notifyAuthUpdated() also clear stale missing_token in SQLite.
      const dbPathStartup = path.join(dir, "star-startup.sqlite");
      const storageStartup = new StarStorage({
        dbPath: dbPathStartup,
        stateDir: dir,
        nodeId: "node-clear-missing",
      });
      storageStartup.recordHubSyncError(
        hubA,
        `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
        { authState: "missing_token" },
      );
      const coordStartup = new DaemonCoordinator({
        storage: storageStartup,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: tokenA,
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const rawStartup = storageStartup.getHubSyncContext(hubA)?.status;
        assert.equal(rawStartup?.authState, "ok");
        assert.equal(rawStartup?.lastSyncError, undefined);
      } finally {
        await coordStartup.shutdown();
      }

      const storageSyncer = new StarStorage({
        dbPath: dbPathStartup,
        stateDir: dir,
        nodeId: "node-clear-missing",
      });
      try {
        storageSyncer.recordHubSyncError(
          hubA,
          `Missing ingest token for hub '${hubA}'; outbox sync is paused until credentials are provided.`,
          { authState: "missing_token" },
        );
        let syncerTokenA: string | null = null;
        const syncer = new OutboxSyncer({
          storage: storageSyncer,
          getArchiveConfig: () => ({
            ok: true,
            archiveMode: "hub",
            archiveHubUrl: hubA,
          }),
          resolveHubAuth: (url) =>
            url === hubA && syncerTokenA !== null
              ? { token: syncerTokenA, source: "ephemeral" }
              : { token: null, source: "none" },
          heartbeatIntervalMs: 60_000,
        });
        syncerTokenA = tokenA;
        syncer.notifyAuthUpdated();
        const stateAfterNotify = storageSyncer.getHubSyncContext(hubA)?.status;
        assert.equal(stateAfterNotify?.authState, "ok");
        assert.equal(stateAfterNotify?.lastSyncError, undefined);
        await syncer.stop();
      } finally {
        storageSyncer.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("treats deferred disk-full writes on an empty outbox as requiring auth when token is absent", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-deferred-auth-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:19997";
    const hubB = "http://127.0.0.1:19998";
    try {
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-deferred-auth",
      });
      const accepted = storage.acceptInvoke({
        sessionId: "ses_def_a",
        requestHash: "req_def_a",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "deferred test",
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(accepted.kind, "accepted");
      if (accepted.kind !== "accepted") return;

      storage.settleTurn({
        turnId: accepted.turn.turnId,
        status: "completed",
        resultText: "done",
        nativeContextRecoverable: true,
      });
      storage.closeSession("ses_def_a");

      const batch = storage.readPendingOutboxBatch({ targetHubUrl: hubA });
      assert.ok(batch !== undefined);
      storage.applyHubBatchAck({
        targetHubUrl: hubA,
        sentRows: batch.sentRows,
        ack: {
          acked: batch.sentRows.map((r) => ({
            factKind: r.factKind,
            factId: r.factId,
            factHash: r.factHash,
          })),
          unconfirmed: [],
          conflicts: [],
        },
        syncedAt: "2026-12-14T02:20:00.000Z",
      });
      assert.equal(storage.hasPendingOutboxForHub(hubA), false);

      // Force a SQLITE_FULL error on transcript_entries insert so #pendingDeferredGaps holds a deferred write for Hub A.
      const trigDb = new DatabaseSync(dbPath);
      try {
        trigDb.exec(
          "CREATE TRIGGER tr_def_gap_full BEFORE INSERT ON transcript_entries BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;",
        );
      } finally {
        trigDb.close();
      }
      storage.appendTranscriptEntry({
        sessionId: "ses_def_a",
        turnId: accepted.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "assistant_message",
        role: "final",
        contentText: "deferred gap on full disk",
        completeness: "complete",
      });

      const coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: "tok-b",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const sesDetail = await coord.getSessionStatusLive("ses_def_a");
        assert.equal(sesDetail?.archiveSync?.state, "pending");
        assert.equal(sesDetail?.archiveSync?.authState, "missing_token");
      } finally {
        await coord.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("reports session-wide archiveSync on getSessionStatusLive and getTurnStatusLive when earlier turns are acked but later turns or close remain pending", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-turn-scope-sync-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:19999";
    const hubB = "http://127.0.0.1:20000";
    try {
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-turn-scope",
      });
      const invoked = storage.acceptInvoke({
        sessionId: "ses_turn_scope",
        requestHash: "req_turn_scope_1",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "turn 1 prompt",
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(invoked.kind, "accepted");
      if (invoked.kind !== "accepted") return;
      const turn1Id = invoked.turn.turnId;

      storage.settleTurn({
        turnId: turn1Id,
        status: "completed",
        resultText: "turn 1 result",
        observedTarget: { nativeSessionId: "nat_scope_1" },
        nativeContextRecoverable: true,
      });

      const batch1 = storage.readPendingOutboxBatch({ targetHubUrl: hubA });
      assert.ok(batch1 !== undefined);
      storage.applyHubBatchAck({
        targetHubUrl: hubA,
        sentRows: batch1.sentRows,
        ack: {
          acked: batch1.sentRows.map((r) => ({
            factKind: r.factKind,
            factId: r.factId,
            factHash: r.factHash,
          })),
          unconfirmed: [],
          conflicts: [],
        },
        syncedAt: "2026-12-14T03:00:00.000Z",
      });

      // Queue Turn 2 and closeSession while offline so Turn 1 is already acked on Hub A,
      // but the session itself still has pending outbox facts.
      const send2 = storage.acceptSend({
        sessionId: "ses_turn_scope",
        requestHash: "req_turn_scope_2",
        prompt: "turn 2 prompt",
      });
      assert.equal(send2.kind, "accepted");
      if (send2.kind !== "accepted") return;
      storage.settleTurn({
        turnId: send2.turn.turnId,
        status: "completed",
        resultText: "turn 2 result",
        observedTarget: { nativeSessionId: "nat_scope_1" },
        nativeContextRecoverable: true,
      });
      storage.closeSession("ses_turn_scope");

      const coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: "tok-b",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      try {
        const sessionStatus =
          await coord.getSessionStatusLive("ses_turn_scope");
        const turn1Status = await coord.getTurnStatusLive(turn1Id);

        assert.ok(sessionStatus?.archiveSync !== undefined);
        assert.equal(sessionStatus.archiveSync.scope, "session");
        assert.equal(sessionStatus.archiveSync.state, "pending");
        assert.ok(sessionStatus.archiveSync.pendingCount > 0);

        assert.deepStrictEqual(
          turn1Status?.archiveSync,
          sessionStatus.archiveSync,
        );
        assert.equal(turn1Status?.archiveSync?.authState, "missing_token");
      } finally {
        await coord.shutdown();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("does not record shutdown abort as hub_sync_state.last_sync_error when OutboxSyncer stops mid-request", async () => {
    const { dir, storage } = createTempStorage("node-stop-abort");
    try {
      const hubUrl = "http://hub-stop-abort.test";
      const created = storage.acceptInvoke({
        sessionId: "ses_stop_abort",
        requestHash: "req_stop_abort",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "in flight at stop",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(created.kind, "accepted");

      let requestStartedResolve!: () => void;
      const requestStarted = new Promise<void>((resolve) => {
        requestStartedResolve = resolve;
      });

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        resolveHubAuth: () => ({ token: "tok-stop", source: "persisted" }),
        fetchImpl: (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            requestStartedResolve();
            const signal = init?.signal;
            if (signal?.aborted) {
              reject(signal.reason ?? new Error("aborted"));
              return;
            }
            signal?.addEventListener(
              "abort",
              () => reject(signal.reason ?? new Error("aborted")),
              { once: true },
            );
          }),
      });

      const flushPromise = syncer.flushOnce();
      await requestStarted;
      await syncer.stop();
      await flushPromise;

      const hubState = storage.getHubSyncContext(hubUrl)?.status;
      assert.equal(hubState?.lastSyncError, undefined);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("hot-applies persisted config via POST /v1/config/apply, preserves in-memory config on 409 corrupt, and prunes retired hubs post-drain", async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "star-coord-apply-")),
    );
    const dbPath = path.join(dir, "star.sqlite");

    let srvA: ReturnType<typeof createServer> | undefined;
    let coord: DaemonCoordinator | undefined;
    try {
      const serverA = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/api/v2/ingest/batch" && req.method === "POST") {
            const body = hubIngestBatchRequestSchema.parse(
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
            );
            const ack = hubIngestBatchAckSchema.parse({
              acked: [
                ...body.blobs.map((b) => ({
                  factKind: "blob" as const,
                  factId: b.blobHash,
                  factHash: b.blobHash,
                })),
                ...body.attachments.map((a) => ({
                  factKind: "attachment" as const,
                  factId: a.attachmentId,
                  factHash: a.sha256 ?? a.attachmentId,
                })),
                ...body.sessions.map((s) => ({
                  factKind: "session" as const,
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...body.turns.map((t) => ({
                  factKind: "turn" as const,
                  factId: t.turn.turnId,
                  factHash: t.factHash,
                })),
                ...body.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry" as const,
                  factId: e.entry.entryId,
                  factHash: e.factHash,
                })),
                ...body.toolCalls.map((tc) => ({
                  factKind: "tool_call" as const,
                  factId: tc.toolCall.toolCallId,
                  factHash: tc.factHash,
                })),
                ...body.milestones.map((m) => ({
                  factKind: "milestone" as const,
                  factId: m.milestone.milestoneId,
                  factHash: m.factHash,
                })),
                ...body.usageLedger.map((u) => ({
                  factKind: "usage_ledger" as const,
                  factId: u.entry.ledgerId,
                  factHash: u.factHash,
                })),
                ...body.quotaSnapshots.map((q) => ({
                  factKind: "quota_snapshot" as const,
                  factId: q.snapshotId,
                  factHash: q.snapshotId,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            });
            res.writeHead(200, {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.end(JSON.stringify(ack));
            return;
          }
          res.writeHead(404).end();
        });
      });
      srvA = serverA;
      await new Promise<void>((resolve) => {
        serverA.listen(0, "127.0.0.1", resolve);
      });
      const addrA = serverA.address();
      if (addrA === null || typeof addrA === "string") {
        throw new Error("Expected numeric port for test hub");
      }
      const hubA = `http://127.0.0.1:${String(addrA.port)}`;
      const hubB = "http://127.0.0.1:65439";

      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-apply-unit",
        hub: {
          url: hubA,
          ingestToken: "tok_a_initial",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });

      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-apply-unit",
      });
      coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      const app = createDaemonApp(coord);

      const createdA = storage.acceptCreate({
        sessionId: "ses_open_a",
        requestHash: "req_open_a",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(createdA.kind, "accepted");

      // Switch single Hub A -> B on disk while ses_open_a is still open -> 409 HUB_SWITCH_BLOCKED.
      const savedSwitch = writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-apply-unit",
        hub: {
          url: hubB,
          ingestToken: "tok_b_new",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });

      const resBlocked = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resBlocked.status, 409);
      const blockedRaw = (await resBlocked.json()) as {
        readonly code: string;
        readonly lockedHubUrl: string;
        readonly requestedHubUrl: string;
        readonly pendingOutboxCount: number;
        readonly openSessionIds: readonly string[];
        readonly pendingWorktreeSessionIds: readonly string[];
      };
      assert.equal(blockedRaw.code, "HUB_SWITCH_BLOCKED");
      assert.equal(blockedRaw.lockedHubUrl, hubA);
      assert.equal(blockedRaw.requestedHubUrl, hubB);
      assert.ok(blockedRaw.pendingOutboxCount > 0);
      assert.deepStrictEqual(blockedRaw.openSessionIds, ["ses_open_a"]);
      assert.deepStrictEqual(blockedRaw.pendingWorktreeSessionIds, []);
      assert.equal(coord.getEffectiveArchiveSnapshot().archiveHubUrl, hubA);

      // Corrupt config.json on disk -> 409 NODE_CONFIG_CORRUPT, preserving healthy Hub A in memory & corrupt file on disk.
      writeFileSync(savedSwitch.configPath, "{ broken json", "utf8");
      const resCorrupt = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resCorrupt.status, 409);
      const errRaw: unknown = await resCorrupt.json();
      assert.equal(
        typeof errRaw === "object" &&
          errRaw !== null &&
          "code" in errRaw &&
          errRaw.code === "NODE_CONFIG_CORRUPT",
        true,
      );
      assert.deepStrictEqual(coord.getArchiveConfig(), {
        ok: true,
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });

      // Restore valid disk config pointing to Hub A -> closing ses_open_a drains cleanly to Hub A.
      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-apply-unit",
        hub: {
          url: hubA,
          ingestToken: "tok_a_initial",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const resRestore = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resRestore.status, 200);

      const closeOut = await coord.closeSession("ses_open_a");
      assert.equal(closeOut.ok, true);

      const deadline = Date.now() + 5000;
      let drained = false;
      while (Date.now() < deadline) {
        if (!storage.hasPendingOutboxForHub(hubA)) {
          drained = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(
        drained,
        true,
        "Expected Hub A outbox to drain after restore",
      );

      // Once ses_open_a is closed and Hub A outbox is drained, switching Hub A -> B succeeds.
      const savedAfterDrain = writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-apply-unit",
        hub: {
          url: hubB,
          ingestToken: "tok_b_new",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const resSwitch = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(resSwitch.status, 200);
      const applyBody = configApplyResponseSchema.parse(await resSwitch.json());
      assert.equal(applyBody.archiveMode, "hub");
      assert.equal(applyBody.archiveHubUrl, hubB);
      assert.equal(applyBody.configDigest, savedAfterDrain.digest);
      assert.equal(applyBody.paused, false);

      const snapshot = coord.getEffectiveArchiveSnapshot();
      assert.equal(snapshot.archiveMode, "hub");
      assert.equal(snapshot.archiveHubUrl, hubB);
      assert.equal(snapshot.effectiveSource, "persisted");
      assert.equal(snapshot.paused, false);
      assert.deepStrictEqual(coord.resolveHubAuth(hubB), {
        token: "tok_b_new",
        source: "persisted",
      });
      assert.deepStrictEqual(coord.resolveHubAuth(hubA), {
        token: null,
        source: "none",
      });
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      await new Promise<void>((resolve) => {
        if (srvA !== undefined) {
          srvA.close(() => resolve());
        } else {
          resolve();
        }
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("clears ephemeral env default on clearEphemeralDefault while retaining ephemeral token for existing backlog", async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "star-coord-ephem-")),
    );
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://hub-ephemeral.test:4310";
    let coord: DaemonCoordinator | undefined;
    try {
      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-ephem-clear",
        hub: null,
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-ephem-clear",
      });
      coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: "tok_ephem_a",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });
      assert.deepStrictEqual(coord.getArchiveConfig(), {
        ok: true,
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });

      const app = createDaemonApp(coord);
      const res = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clearEphemeralDefault: true,
        }),
      });
      assert.equal(res.status, 200);
      const parsed = configApplyResponseSchema.parse(await res.json());
      assert.equal(parsed.archiveMode, "local_only");
      assert.equal(parsed.effectiveSource, "none");
      assert.deepStrictEqual(coord.getArchiveConfig(), {
        ok: true,
        archiveMode: "local_only",
      });
      assert.deepStrictEqual(coord.resolveHubAuth(hubA), {
        token: "tok_ephem_a",
        source: "ephemeral",
      });
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("does not persist Outbox syncer stopped as a Hub sync error when stop() aborts an in-flight batch", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-stop-clean-"));
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:20001";
    try {
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-stop-clean",
      });
      try {
        storage.acceptInvoke({
          sessionId: "ses_stop_clean",
          requestHash: "req_stop_clean",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "stop in flight",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });

        let requestStartedResolve!: () => void;
        const requestStarted = new Promise<void>((resolve) => {
          requestStartedResolve = resolve;
        });

        const syncer = new OutboxSyncer({
          storage,
          getArchiveConfig: () => ({
            ok: true,
            archiveMode: "hub",
            archiveHubUrl: hubA,
          }),
          resolveHubAuth: () => ({ token: "tok-a", source: "ephemeral" }),
          heartbeatIntervalMs: 60_000,
          fetchImpl: (input, init) =>
            new Promise<Response>((_resolve, reject) => {
              requestStartedResolve();
              const signal =
                (input instanceof Request ? input.signal : undefined) ??
                init?.signal ??
                undefined;
              const onAbort = () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            }),
        });

        const flushPromise = syncer.flushOnce();
        await requestStarted;
        await syncer.stop();
        await flushPromise;

        const state = storage.getHubSyncContext(hubA)?.status;
        assert.equal(state?.lastSyncError, undefined);
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("clears exponential backoff immediately on same-hub config apply even when the persisted token is unchanged", async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "star-coord-backoff-")),
    );
    const dbPath = path.join(dir, "star.sqlite");
    const serverState = {
      rejectWithError: true,
      attemptCount: 0,
      ackedSession: false,
    };
    let srv: ReturnType<typeof createServer> | undefined;
    let coord: DaemonCoordinator | undefined;
    try {
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/api/v2/ingest/batch" && req.method === "POST") {
            serverState.attemptCount += 1;
            if (serverState.rejectWithError) {
              res.writeHead(503, {
                "content-type": "text/plain",
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              });
              res.end("temporarily unavailable");
              return;
            }
            const body = hubIngestBatchRequestSchema.parse(
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
            );
            if (body.sessions.length > 0) {
              serverState.ackedSession = true;
            }
            const ack = hubIngestBatchAckSchema.parse({
              acked: [
                ...body.sessions.map((s) => ({
                  factKind: "session" as const,
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...body.quotaSnapshots.map((q) => ({
                  factKind: "quota_snapshot" as const,
                  factId: q.snapshotId,
                  factHash: q.snapshotId,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            });
            res.writeHead(200, {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.end(JSON.stringify(ack));
            return;
          }
          res.writeHead(404).end();
        });
      });
      srv = server;
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected numeric port");
      }
      const hubA = `http://127.0.0.1:${String(addr.port)}`;

      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-backoff-unit",
        hub: {
          url: hubA,
          ingestToken: "tok_same",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });

      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-backoff-unit",
      });
      coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });

      storage.acceptCreate({
        sessionId: "ses_backoff_1",
        requestHash: "req_backoff_1",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });

      const waitDeadline = Date.now() + 8000;
      while (serverState.attemptCount < 5 && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(
        serverState.attemptCount >= 5,
        `Expected >= 5 failed attempts, got ${String(serverState.attemptCount)}`,
      );

      serverState.rejectWithError = false;
      const app = createDaemonApp(coord);
      const applyRes = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          clearEphemeralDefault: false,
        }),
      });
      assert.equal(applyRes.status, 200);
      // Verify single-hub notifyAuthUpdated clears backoff immediately even on unchanged token.
      coord.setEphemeralHubToken(hubA, "tok_same");

      const syncDeadline = Date.now() + 600;
      while (!serverState.ackedSession && Date.now() < syncDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(
        serverState.ackedSession,
        true,
        "Expected same-token config apply to clear backoff and deliver immediately",
      );
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      await new Promise<void>((resolve) => {
        if (srv !== undefined) {
          srv.close(() => resolve());
        } else {
          resolve();
        }
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("blocks Hub switching when in-memory deferred writes remain on an empty outbox and reads uncheckpointed WAL rows cold", async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "star-t13-deferred-wal-")),
    );
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:21101";
    const hubB = "http://127.0.0.1:21102";
    let coord: DaemonCoordinator | undefined;
    try {
      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-deferred-switch",
        hub: {
          url: hubA,
          ingestToken: "tok_a",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const storage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-deferred-switch",
      });
      coord = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_SYNC_INTERVAL_MS: "60000",
        },
        dbInitMs: 1,
      });

      const created = storage.acceptCreate({
        sessionId: "ses_def_switch",
        requestHash: "req_def_switch",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        archiveMode: "hub",
        archiveHubUrl: hubA,
      });
      assert.equal(created.kind, "accepted");
      const closed = storage.finalizeCloseSession({
        sessionId: "ses_def_switch",
        lifecycle: "closed",
        keepWorktree: false,
        worktreeRetained: false,
      });
      assert.equal(closed.kind, "closed");

      // While WAL is still live/uncheckpointed, read-only cold probe must still see outbox rows for Hub A.
      const coldSummaries = inspectHubWorkReadOnly(dir);
      assert.ok(
        coldSummaries.some(
          (s) => s.hubUrl === hubA && s.pendingOutboxCount > 0,
        ),
        "Expected cold WAL-aware probe to observe pending outbox rows",
      );

      // Simulate drained SQLite outbox with an in-memory deferred gap on Hub A.
      const rawDb = new DatabaseSync(dbPath);
      rawDb.exec("DELETE FROM outbox");
      rawDb.close();

      // Force SQLITE_FULL on transcript_entries insert so #pendingDeferredGaps holds a deferred item for Hub A.
      const triggerDb = new DatabaseSync(dbPath);
      triggerDb.exec(`
        CREATE TRIGGER fail_tx_insert_t13
        BEFORE INSERT ON transcript_entries
        BEGIN
          SELECT RAISE(ABORT, 'database or disk is full');
        END;
      `);
      triggerDb.close();

      storage.appendTranscriptEntry({
        sessionId: "ses_def_switch",
        source: "star",
        kind: "gap",
        role: "gap",
        contentText: "deferred while disk full",
        completeness: "missing_gap",
      });
      assert.equal(storage.hasPendingOutboxForHub(hubA), false);

      writeNodeConfigAtomic(dir, {
        schemaVersion: 2,
        nodeId: "node-deferred-switch",
        hub: {
          url: hubB,
          ingestToken: "tok_b",
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const app = createDaemonApp(coord);
      const res = await app.request("/v1/config/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as {
        readonly code: string;
        readonly lockedHubUrl: string;
        readonly pendingOutboxCount: number;
      };
      assert.equal(body.code, "HUB_SWITCH_BLOCKED");
      assert.equal(body.lockedHubUrl, hubA);
      assert.ok(body.pendingOutboxCount >= 1);
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("requires paired STAR_HUB_INGEST_URL and STAR_HUB_INGEST_TOKEN, ignores query/legacy Hub vars, and builds sanitized callerArchiveIntent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-env-intent-"));
    try {
      const secretIngest = "super_secret_ingest_token_xyz";
      const secretRead = "super_secret_read_token_abc";

      assert.deepStrictEqual(resolveArchiveConfig({}), {
        ok: true,
        archiveMode: "local_only",
      });
      assert.deepStrictEqual(
        resolveArchiveConfig({
          STAR_HUB_INGEST_URL: "http://127.0.0.1:4310/",
          STAR_HUB_INGEST_TOKEN: secretIngest,
        }),
        {
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: "http://127.0.0.1:4310",
        },
      );
      assert.deepStrictEqual(
        resolveArchiveConfig({
          STAR_HUB_INGEST_URL: "http://127.0.0.1:4310/",
          STAR_HUB_INGEST_TOKEN: secretIngest,
          STAR_HUB_READ_URL: "http://127.0.0.1:4999/",
          STAR_HUB_READ_TOKEN: secretRead,
        }),
        {
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: "http://127.0.0.1:4310",
        },
      );
      assert.deepStrictEqual(
        resolveArchiveConfig({
          STAR_HUB_READ_TOKEN: secretRead,
        }),
        {
          ok: true,
          archiveMode: "local_only",
        },
      );
      assert.deepStrictEqual(
        resolveArchiveConfig({
          STAR_HUB_READ_URL: "http://127.0.0.1:4999/",
          STAR_HUB_READ_TOKEN: secretRead,
        }),
        {
          ok: true,
          archiveMode: "local_only",
        },
      );
      assert.deepStrictEqual(
        resolveArchiveConfig({
          STAR_HUB_URL: "http://127.0.0.1:4999/",
        }),
        {
          ok: true,
          archiveMode: "local_only",
        },
      );

      const legacyUrlWithToken = resolveArchiveConfig({
        STAR_HUB_URL: "http://127.0.0.1:4310/",
        STAR_HUB_INGEST_TOKEN: secretIngest,
      });
      assert.equal(legacyUrlWithToken.ok, false);
      if (!legacyUrlWithToken.ok) {
        assert.equal(legacyUrlWithToken.code, "INCOMPLETE_HUB_ENV_PAIR");
        assert.equal(
          legacyUrlWithToken.message.includes("STAR_HUB_URL"),
          false,
        );
        assert.match(legacyUrlWithToken.message, /--token-stdin/u);
      }

      const urlOnly = resolveArchiveConfig({
        STAR_HUB_INGEST_URL: "http://127.0.0.1:4310/",
      });
      assert.equal(urlOnly.ok, false);
      if (!urlOnly.ok) {
        assert.equal(urlOnly.code, "INCOMPLETE_HUB_ENV_PAIR");
        assert.match(urlOnly.message, /--token-stdin/u);
      }

      const ingestOnly = resolveArchiveConfig({
        STAR_HUB_INGEST_TOKEN: secretIngest,
      });
      assert.equal(ingestOnly.ok, false);
      if (!ingestOnly.ok) {
        assert.equal(ingestOnly.code, "INCOMPLETE_HUB_ENV_PAIR");
        assert.match(ingestOnly.message, /--token-stdin/u);
        assert.equal(ingestOnly.message.includes(secretIngest), false);
      }

      const urlPlusRead = resolveArchiveConfig({
        STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
        STAR_HUB_READ_URL: "http://127.0.0.1:4999",
        STAR_HUB_READ_TOKEN: secretRead,
      });
      assert.equal(urlPlusRead.ok, false);
      if (!urlPlusRead.ok) {
        assert.equal(urlPlusRead.code, "INCOMPLETE_HUB_ENV_PAIR");
        assert.match(urlPlusRead.message, /--token-stdin/u);
        assert.equal(urlPlusRead.message.includes(secretRead), false);
      }

      const readOnlyIntent = buildCallerArchiveIntent({
        STAR_HUB_READ_URL: "http://127.0.0.1:4999",
        STAR_HUB_READ_TOKEN: secretRead,
        STAR_HUB_URL: "http://127.0.0.1:4888",
      });
      assert.deepStrictEqual(readOnlyIntent, {
        hubUrlPresent: false,
        ingestTokenPresent: false,
      });
      assert.equal("readTokenPresent" in readOnlyIntent, false);

      const validIntent = buildCallerArchiveIntent({
        STAR_HUB_INGEST_URL: "  HTTPS://Hub.Example.COM:8443/prefix/// ",
        STAR_HUB_INGEST_TOKEN: secretIngest,
        STAR_HUB_READ_URL: "http://127.0.0.1:4999",
        STAR_HUB_READ_TOKEN: secretRead,
      });
      assert.deepStrictEqual(validIntent, {
        hubUrlPresent: true,
        hubUrl: "https://hub.example.com:8443/prefix",
        ingestTokenPresent: true,
        ingestTokenFingerprint: fingerprintToken(secretIngest),
      });
      assert.equal(JSON.stringify(validIntent).includes(secretIngest), false);
      assert.equal(JSON.stringify(validIntent).includes(secretRead), false);

      // Invalid STAR_HUB_INGEST_TOKEN variants (whitespace, newlines, control chars, non-ByteString, over-length)
      // must be rejected cleanly without leaking token fragments.
      const invalidTokenCases = [
        { token: "   ", fragments: [] },
        { token: `  ${secretIngest}  `, fragments: [secretIngest] },
        {
          token: `${secretIngest}_part1 ${secretIngest}_part2`,
          fragments: [secretIngest],
        },
        {
          token: `${secretIngest}_line1\n${secretIngest}_line2`,
          fragments: [`${secretIngest}_line1`, `${secretIngest}_line2`],
        },
        {
          token: `${secretIngest}_trailing_nl\n`,
          fragments: [`${secretIngest}_trailing_nl`],
        },
        {
          token: `${secretIngest}_ctrl\u0007bell`,
          fragments: [`${secretIngest}_ctrl`, "bell"],
        },
        { token: `${secretIngest}_latin1_\u00e9`, fragments: [secretIngest] },
        { token: `${secretIngest}_nonascii_中文`, fragments: [secretIngest] },
        {
          token: `${"x".repeat(4500)}_${secretIngest}`,
          fragments: [secretIngest, "xxxx"],
        },
      ] as const;

      for (const tc of invalidTokenCases) {
        const cfgInvalid = resolveArchiveConfig({
          STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
          STAR_HUB_INGEST_TOKEN: tc.token,
        });
        assert.equal(cfgInvalid.ok, false);
        if (!cfgInvalid.ok) {
          assert.equal(cfgInvalid.code, "INVALID_HUB_INGEST_TOKEN");
          for (const frag of tc.fragments) {
            assert.equal(
              cfgInvalid.message.includes(frag),
              false,
              `resolveArchiveConfig leaked fragment '${frag}'`,
            );
          }
        }

        const intentInvalid = buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
          STAR_HUB_INGEST_TOKEN: tc.token,
        });
        assert.equal(intentInvalid.ingestTokenPresent, true);
        assert.equal(intentInvalid.ingestTokenFingerprint, undefined);
        assert.ok(intentInvalid.ingestTokenError);
        const serializedIntent = JSON.stringify(intentInvalid);
        for (const frag of tc.fragments) {
          assert.equal(
            serializedIntent.includes(frag),
            false,
            `buildCallerArchiveIntent leaked fragment '${frag}'`,
          );
        }
      }

      const credIntent = buildCallerArchiveIntent({
        STAR_HUB_INGEST_URL: "https://admin:top_secret_pw@hub.example.com",
      });
      assert.equal(credIntent.hubUrlPresent, true);
      assert.equal(credIntent.hubUrl, "<invalid>");
      assert.ok(credIntent.hubUrlError);
      assert.equal(JSON.stringify(credIntent).includes("top_secret_pw"), false);

      // Cold summarizeDaemonConfig matches incomplete env pair semantics and ignores query vars cleanly.
      const realDir = realpathSync(dir);
      const coldIncomplete = summarizeDaemonConfig({
        stateDirRealpath: realDir,
        env: { STAR_HUB_INGEST_URL: "http://127.0.0.1:4310" },
      });
      assert.equal(coldIncomplete.archiveMode, "local_only");
      assert.equal(coldIncomplete.effectiveSource, "none");
      assert.ok(coldIncomplete.archiveConfigError);
      assert.match(coldIncomplete.archiveConfigError, /STAR_HUB_INGEST_TOKEN/u);
      assert.match(coldIncomplete.archiveConfigError, /--token-stdin/u);

      const coldReadOnly = summarizeDaemonConfig({
        stateDirRealpath: realDir,
        env: {
          STAR_HUB_READ_URL: "http://127.0.0.1:4999",
          STAR_HUB_READ_TOKEN: secretRead,
          STAR_HUB_URL: "http://127.0.0.1:4888",
        },
      });
      assert.equal(coldReadOnly.archiveMode, "local_only");
      assert.equal(coldReadOnly.effectiveSource, "none");
      assert.equal(coldReadOnly.archiveConfigError, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("suspends OutboxSyncer uploads and missing_token writes while configState is corrupt, and resumes sync after applyPersistedConfig", async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), "star-corrupt-sync-")),
    );
    const dbPath = path.join(dir, "star.sqlite");
    const hubA = "http://127.0.0.1:4398";
    const tokenA = "tok_corrupt_resume_a";
    let srv: ReturnType<typeof createServer> | undefined;
    try {
      // Part 1: Direct OutboxSyncer suspension while getArchiveConfig returns NODE_CONFIG_CORRUPT.
      const unitStorage = new StarStorage({
        dbPath: path.join(dir, "unit.sqlite"),
        stateDir: dir,
        nodeId: "node-corrupt-unit",
      });
      try {
        unitStorage.acceptInvoke({
          sessionId: "ses_corrupt_unit",
          requestHash: "req_corrupt_unit",
          requestedTarget: { harness: "mcode", model: "acme/shared-model" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "queued before corruption",
          archiveMode: "hub",
          archiveHubUrl: hubA,
        });
        unitStorage.recordHubTelemetrySynced(hubA, "2026-12-14T01:00:00.000Z");

        let configCorrupt = true;
        let authToken: string | null = tokenA;
        let fetchCount = 0;

        const syncer = new OutboxSyncer({
          storage: unitStorage,
          getArchiveConfig: () =>
            configCorrupt
              ? {
                  ok: false,
                  code: "NODE_CONFIG_CORRUPT",
                  message: "config.json is corrupt",
                }
              : { ok: true, archiveMode: "hub", archiveHubUrl: hubA },
          resolveHubAuth: () =>
            authToken !== null
              ? { token: authToken, source: "ephemeral" }
              : { token: null, source: "none" },
          heartbeatIntervalMs: 50,
          fetchImpl: async (_input, init) => {
            fetchCount += 1;
            const body = hubIngestBatchRequestSchema.parse(
              JSON.parse(typeof init?.body === "string" ? init.body : ""),
            );
            return new Response(
              JSON.stringify({
                acked: [
                  ...body.blobs.map((b) => ({
                    factKind: "blob" as const,
                    factId: b.blobHash,
                    factHash: b.blobHash,
                  })),
                  ...body.sessions.map((s) => ({
                    factKind: "session" as const,
                    factId: s.session.sessionId,
                    factHash: s.factHash,
                  })),
                  ...body.turns.map((t) => ({
                    factKind: "turn" as const,
                    factId: t.turn.turnId,
                    factHash: t.factHash,
                  })),
                  ...body.transcriptEntries.map((e) => ({
                    factKind: "transcript_entry" as const,
                    factId: e.entry.entryId,
                    factHash: e.factHash,
                  })),
                  ...body.milestones.map((m) => ({
                    factKind: "milestone" as const,
                    factId: m.milestone.milestoneId,
                    factHash: m.factHash,
                  })),
                ],
                unconfirmed: [],
                conflicts: [],
              } satisfies HubIngestBatchAck),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          },
        });

        try {
          // Counterexample 3a: corrupt config + ephemeral token -> zero outbound POSTs.
          syncer.start();
          syncer.kick({ telemetryDirty: true });
          await syncer.flushOnce({ includeTelemetry: true });
          assert.equal(fetchCount, 0);
          assert.ok(
            unitStorage.getStorageAndOutboxStats().outbox.pendingCount > 0,
          );

          // Counterexample 3b: corrupt config + missing token -> hub_sync_state is NOT overwritten to missing_token.
          authToken = null;
          await syncer.flushOnce({ includeTelemetry: true });
          syncer.notifyAuthUpdated();
          await new Promise((r) => setTimeout(r, 80));
          const stateDuringCorrupt =
            unitStorage.getHubSyncContext(hubA)?.status;
          assert.equal(stateDuringCorrupt?.authState, "ok");
          assert.equal(
            stateDuringCorrupt?.lastSyncAt,
            "2026-12-14T01:00:00.000Z",
          );
          assert.equal(stateDuringCorrupt?.lastSyncError, undefined);
          assert.equal(fetchCount, 0);

          // Repair config & restore token -> notifyAuthUpdated wakes and drains outbox.
          configCorrupt = false;
          authToken = tokenA;
          syncer.notifyAuthUpdated();
          const unitDeadline = Date.now() + 3000;
          while (
            unitStorage.getStorageAndOutboxStats().outbox.pendingCount > 0 &&
            Date.now() < unitDeadline
          ) {
            await new Promise((r) => setTimeout(r, 20));
          }
          assert.equal(
            unitStorage.getStorageAndOutboxStats().outbox.pendingCount,
            0,
          );
          assert.ok(fetchCount >= 1);
        } finally {
          await syncer.stop();
        }
      } finally {
        unitStorage.close();
      }

      // Part 2: DaemonCoordinator restricted startup + applyPersistedConfig recovery against a real HTTP Hub.
      let ingestRequests = 0;
      const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          if (req.url === "/api/v2/ingest/batch" && req.method === "POST") {
            ingestRequests += 1;
            const body = hubIngestBatchRequestSchema.parse(
              JSON.parse(Buffer.concat(chunks).toString("utf8")),
            );
            const ack = hubIngestBatchAckSchema.parse({
              acked: [
                ...body.blobs.map((b) => ({
                  factKind: "blob" as const,
                  factId: b.blobHash,
                  factHash: b.blobHash,
                })),
                ...body.sessions.map((s) => ({
                  factKind: "session" as const,
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...body.turns.map((t) => ({
                  factKind: "turn" as const,
                  factId: t.turn.turnId,
                  factHash: t.factHash,
                })),
                ...body.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry" as const,
                  factId: e.entry.entryId,
                  factHash: e.factHash,
                })),
                ...body.milestones.map((m) => ({
                  factKind: "milestone" as const,
                  factId: m.milestone.milestoneId,
                  factHash: m.factHash,
                })),
                ...body.quotaSnapshots.map((q) => ({
                  factKind: "quota_snapshot" as const,
                  factId: q.snapshotId,
                  factHash: q.snapshotId,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            });
            res.writeHead(200, {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.end(JSON.stringify(ack));
            return;
          }
          res.writeHead(404).end();
        });
      });
      srv = server;
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", resolve);
      });
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== "string");
      const liveHubUrl = `http://127.0.0.1:${String(addr.port)}`;

      const seedStorage = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-corrupt-coord",
      });
      seedStorage.acceptInvoke({
        sessionId: "ses_corrupt_coord",
        requestHash: "req_corrupt_coord",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "pending before corruption",
        archiveMode: "hub",
        archiveHubUrl: liveHubUrl,
      });
      seedStorage.recordHubTelemetrySynced(
        liveHubUrl,
        "2026-12-14T01:30:00.000Z",
      );
      seedStorage.close();

      writeFileSync(path.join(dir, "config.json"), "{ corrupt json", "utf8");

      // 3a: Coordinator starts with corrupt config + ephemeral STAR_HUB_* env -> ZERO outbound syncs.
      const storage3a = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-corrupt-coord",
      });
      const coord3a = new DaemonCoordinator({
        storage: storage3a,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_INGEST_URL: liveHubUrl,
          STAR_HUB_INGEST_TOKEN: tokenA,
          STAR_HUB_SYNC_INTERVAL_MS: "50",
        },
        dbInitMs: 1,
      });
      try {
        assert.equal(coord3a.configState, "corrupt");
        assert.deepStrictEqual(coord3a.resolveHubAuth(liveHubUrl), {
          token: null,
          source: "none",
        });
        await new Promise((r) => setTimeout(r, 220));
        assert.equal(
          ingestRequests,
          0,
          "Corrupt startup with ephemeral env must never POST /api/v2/ingest/batch",
        );
        assert.ok(storage3a.getStorageAndOutboxStats().outbox.pendingCount > 0);
      } finally {
        await coord3a.shutdown();
      }

      // 3b: Coordinator starts with corrupt config + clean env -> does NOT overwrite hub_sync_state to missing_token;
      // repairing config.json + applyPersistedConfig resumes sync immediately!
      const storage3b = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-corrupt-coord",
      });
      const coord3b = new DaemonCoordinator({
        storage: storage3b,
        daemonEnv: {
          PATH: "",
          HOME: dir,
          STAR_STATE_DIR: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_HUB_SYNC_INTERVAL_MS: "50",
        },
        dbInitMs: 1,
      });
      try {
        assert.equal(coord3b.configState, "corrupt");
        await new Promise((r) => setTimeout(r, 220));
        assert.equal(ingestRequests, 0);

        const rawSyncRow = storage3b.getHubSyncContext(liveHubUrl)?.status;
        assert.equal(rawSyncRow?.authState, "ok");
        assert.equal(rawSyncRow?.lastSyncAt, "2026-12-14T01:30:00.000Z");
        assert.equal(rawSyncRow?.lastSyncError, undefined);
        assert.ok(storage3b.getStorageAndOutboxStats().outbox.pendingCount > 0);

        writeNodeConfigAtomic(dir, {
          schemaVersion: 2,
          nodeId: "node-corrupt-coord",
          hub: {
            url: liveHubUrl,
            ingestToken: tokenA,
            updatedAt: new Date().toISOString(),
          },
          paused: false,
          updatedAt: new Date().toISOString(),
        });
        const app3b = createDaemonApp(coord3b);
        const applyRes = await app3b.request("/v1/config/apply", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.equal(applyRes.status, 200);
        assert.equal(coord3b.configState, "ok");

        const syncDeadline = Date.now() + 3000;
        while (
          storage3b.getStorageAndOutboxStats().outbox.pendingCount > 0 &&
          Date.now() < syncDeadline
        ) {
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(
          storage3b.getStorageAndOutboxStats().outbox.pendingCount,
          0,
        );
        assert.ok(ingestRequests >= 1);
      } finally {
        await coord3b.shutdown();
      }
    } finally {
      await new Promise<void>((resolve) => {
        if (srv !== undefined) {
          srv.close(() => resolve());
        } else {
          resolve();
        }
      });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("redacts ingestToken and all non-empty line substrings from OutboxSyncer error diagnostics and SQLite hub_sync_state", async () => {
    const { dir, storage } = createTempStorage("node-redact");
    try {
      const hubUrl = "http://hub-redact.test:4310";
      const line1 = "CANARY_TOK_LINE_ONE_9911";
      const line2 = "CANARY_TOK_LINE_TWO_8822";
      const multiLineToken = `${line1}\n${line2}`;

      const invoked = storage.acceptInvoke({
        sessionId: "ses_redact_1",
        requestHash: "req_redact_1",
        requestedTarget: { harness: "codex", model: "gpt-5.4" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "redact check",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(invoked.kind, "accepted");

      let failureKind: "headers_or_throw" | "http_401_echo" | "http_409_echo" =
        "headers_or_throw";
      let currentToken = multiLineToken;

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        resolveHubAuth: () => ({ token: currentToken, source: "ephemeral" }),
        fetchImpl: async () => {
          if (failureKind === "headers_or_throw") {
            throw new TypeError(
              `Headers.append: invalid header "Bearer ${multiLineToken}" (line1=${line1}, line2=${line2})`,
            );
          }
          if (failureKind === "http_401_echo") {
            return new Response(
              `${"x".repeat(210)} leaked=${line1} and ${line2}`,
              {
                status: 401,
                statusText: `Unauthorized ${line1}`,
                headers: {
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
                },
              },
            );
          }
          return new Response(
            `conflict raw ${line2} ${"y".repeat(200)} ${line1}`,
            {
              status: 409,
              statusText: `Conflict ${line2}`,
              headers: {
                [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              },
            },
          );
        },
      });

      const assertZeroTokenLeak = (label: string) => {
        const hubState = storage.getHubSyncContext(hubUrl)?.status;
        assert.ok(hubState?.lastSyncError !== undefined, label);
        assert.ok(
          hubState.lastSyncError.includes("[REDACTED]"),
          `${label}: expected [REDACTED] marker in '${hubState.lastSyncError}'`,
        );
        for (const secret of [multiLineToken, line1, line2]) {
          assert.equal(
            hubState.lastSyncError.includes(secret),
            false,
            `${label}: lastSyncError leaked '${secret}'`,
          );
        }
        const stats = storage.getStorageAndOutboxStats();
        assert.equal(
          JSON.stringify(stats).includes(line1),
          false,
          `${label}: stats leaked line1`,
        );
        assert.equal(
          JSON.stringify(stats).includes(line2),
          false,
          `${label}: stats leaked line2`,
        );
        const sesStatus = storage.getSessionArchiveSyncStatus("ses_redact_1");
        assert.equal(
          JSON.stringify(sesStatus).includes(line1),
          false,
          `${label}: session archiveSync leaked line1`,
        );
        assert.equal(
          JSON.stringify(sesStatus).includes(line2),
          false,
          `${label}: session archiveSync leaked line2`,
        );
      };

      try {
        failureKind = "headers_or_throw";
        await syncer.flushOnce();
        assertZeroTokenLeak("throw with multiline token");

        // Also exercise real Node fetch/Headers rejection when a multiline token reaches `hc`!
        const realHeadersSyncer = new OutboxSyncer({
          storage,
          getArchiveConfig: () => ({
            ok: true,
            archiveMode: "hub",
            archiveHubUrl: hubUrl,
          }),
          resolveHubAuth: () => ({
            token: multiLineToken,
            source: "ephemeral",
          }),
          fetchImpl: globalThis.fetch,
        });
        try {
          await realHeadersSyncer.flushOnce();
          assertZeroTokenLeak("real Headers/fetch TypeError");
        } finally {
          await realHeadersSyncer.stop();
        }

        currentToken = multiLineToken;
        failureKind = "http_401_echo";
        await syncer.flushOnce();
        assertZeroTokenLeak("401 echoing token past 200 chars");

        failureKind = "http_409_echo";
        await syncer.flushOnce();
        assertZeroTokenLeak("409 echoing token fragments");
      } finally {
        await syncer.stop();
      }
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("preserves pending outbox items and cancels response bodies on missing or mismatched X-Star-Archive-Protocol headers, then syncs once upgraded to v2", async () => {
    const { dir, storage } = createTempStorage("node-proto-check");
    const hubUrl = "http://hub-compat.test";
    try {
      const created = storage.acceptInvoke({
        sessionId: "ses_proto_v2_1",
        requestHash: "req_proto_v2_create",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: createWorkspace(dir),
        prompt: "first hub prompt",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(created.kind, "accepted");
      assert.equal(created.session.archiveMode, "hub");
      const initialPending = storage.getSessionArchiveSyncStatus(
        created.session.sessionId,
      );
      assert.equal(initialPending.state, "pending");
      const initialPendingCount =
        storage.getHubSyncContext(hubUrl)?.status.pendingCount ?? 0;
      assert.ok(initialPendingCount > 0);

      let mode: "200_missing" | "200_v1" | "404_missing" | "200_v2" =
        "200_missing";
      const requestedUrls: string[] = [];
      let cancelledBodies = 0;

      const buildFullAck = (
        body: HubIngestBatchRequest,
      ): HubIngestBatchAck => ({
        acked: [
          ...body.blobs.map((b) => ({
            factKind: "blob" as const,
            factId: b.blobHash,
            factHash: b.blobHash,
          })),
          ...body.attachments.map((a) => ({
            factKind: "attachment" as const,
            factId: a.attachmentId,
            factHash: "att_hash",
          })),
          ...body.sessions.map((s) => ({
            factKind: "session" as const,
            factId: s.session.sessionId,
            factHash: s.factHash,
          })),
          ...body.turns.map((t) => ({
            factKind: "turn" as const,
            factId: t.turn.turnId,
            factHash: t.factHash,
          })),
          ...body.toolCalls.map((tc) => ({
            factKind: "tool_call" as const,
            factId: tc.toolCall.toolCallId,
            factHash: tc.factHash,
          })),
          ...body.transcriptEntries.map((e) => ({
            factKind: "transcript_entry" as const,
            factId: e.entry.entryId,
            factHash: e.factHash,
          })),
          ...body.milestones.map((m) => ({
            factKind: "milestone" as const,
            factId: m.milestone.milestoneId,
            factHash: m.factHash,
          })),
          ...body.usageLedger.map((u) => ({
            factKind: "usage_ledger" as const,
            factId: u.entry.ledgerId,
            factHash: u.factHash,
          })),
          ...body.quotaSnapshots.map((q) => ({
            factKind: "quota_snapshot" as const,
            factId: q.snapshotId,
            factHash: q.snapshotId,
          })),
        ],
        unconfirmed: [],
        conflicts: [],
      });

      const makeTrackedStream = (
        payload: string,
      ): ReadableStream<Uint8Array> => {
        const bytes = new TextEncoder().encode(payload);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes);
          },
          cancel() {
            cancelledBodies += 1;
          },
        });
      };

      const syncer = new OutboxSyncer({
        storage,
        getArchiveConfig: () => ({
          ok: true,
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        }),
        resolveHubAuth: () => ({
          token: "ingest-tok-v2-check",
          source: "ephemeral",
        }),
        fetchImpl: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          requestedUrls.push(url);
          assert.equal(url, `${hubUrl}/api/v2/ingest/batch`);
          const payload = hubIngestBatchRequestSchema.parse(
            JSON.parse(typeof init?.body === "string" ? init.body : ""),
          );
          if (mode === "200_missing") {
            return new Response(
              makeTrackedStream(JSON.stringify(buildFullAck(payload))),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          if (mode === "200_v1") {
            return new Response(
              makeTrackedStream(JSON.stringify(buildFullAck(payload))),
              {
                status: 200,
                headers: {
                  "content-type": "application/json",
                  [HUB_ARCHIVE_PROTOCOL_HEADER]: "1",
                },
              },
            );
          }
          if (mode === "404_missing") {
            return new Response(
              makeTrackedStream(
                JSON.stringify({ code: "NOT_FOUND", message: "Not Found" }),
              ),
              {
                status: 404,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return new Response(JSON.stringify(buildFullAck(payload)), {
            status: 200,
            headers: {
              "content-type": "application/json",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
              "x-star-hub-version": "9.9.9",
            },
          });
        },
      });

      try {
        // 1. Legacy Hub ignores fields and returns 200 ack without header.
        await syncer.flushOnce();
        assert.equal(cancelledBodies, 1);
        let state = storage.getHubSyncContext(hubUrl)?.status;
        assert.equal(state?.pendingCount, initialPendingCount);
        assert.equal(state?.authState, "ok");
        assert.match(
          state?.lastSyncError ?? "",
          /HUB_PROTOCOL_MISSING|Missing required/iu,
        );
        assert.match(state?.lastSyncError ?? "", /URL/iu);
        assert.match(state?.lastSyncError ?? "", /upgrade/iu);

        // 2. Legacy Hub returns 200 ack with X-Star-Archive-Protocol: 1.
        mode = "200_v1";
        await syncer.flushOnce();
        assert.equal(cancelledBodies, 2);
        state = storage.getHubSyncContext(hubUrl)?.status;
        assert.equal(state?.pendingCount, initialPendingCount);
        assert.equal(state?.authState, "ok");
        assert.match(
          state?.lastSyncError ?? "",
          /Unsupported|HUB_PROTOCOL_MISMATCH/iu,
        );
        assert.match(state?.lastSyncError ?? "", /upgrade/iu);

        // 3. Wrong URL / legacy Hub returns headerless 404.
        mode = "404_missing";
        await syncer.flushOnce();
        assert.equal(cancelledBodies, 3);
        state = storage.getHubSyncContext(hubUrl)?.status;
        assert.equal(state?.pendingCount, initialPendingCount);
        assert.match(state?.lastSyncError ?? "", /X-Star-Archive-Protocol: 2/u);
        assert.match(state?.lastSyncError ?? "", /URL/iu);

        // 4. Local work continues unblocked while Hub is incompatible.
        const secondSession = storage.acceptInvoke({
          sessionId: "ses_proto_v2_2",
          requestHash: "req_proto_v2_local_work",
          requestedTarget: { harness: "codex", model: "gpt-5-codex" },
          effortSelection: "harness_default",
          workspace: createWorkspace(dir),
          prompt: "second hub prompt",
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        });
        assert.equal(secondSession.kind, "accepted");
        assert.equal(secondSession.session.lifecycle, "open");

        // 5. Hub upgrades to protocol v2 (different component version still interoperates).
        mode = "200_v2";
        await syncer.flushOnce();
        state = storage.getHubSyncContext(hubUrl)?.status;
        assert.equal(state?.pendingCount, 0);
        assert.equal(state?.lastSyncError, undefined);
        assert.equal(
          storage.getSessionArchiveSyncStatus(created.session.sessionId).state,
          "confirmed",
        );
        assert.equal(
          storage.getSessionArchiveSyncStatus(secondSession.session.sessionId)
            .state,
          "confirmed",
        );

        // Never downgraded to /api/v1.
        assert.equal(requestedUrls.length, 4);
        assert.ok(
          requestedUrls.every((u) => u === `${hubUrl}/api/v2/ingest/batch`),
        );
      } finally {
        await syncer.stop();
      }
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
