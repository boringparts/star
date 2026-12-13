import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { serve } from "@hono/node-server";
import type { HubApi } from "@star/api/rpc";
import type {
  DaemonDiagnostics,
  HubIngestBatchRequest,
  RawCatalog,
} from "@star/protocol";
import { hc } from "hono/client";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";

const INGEST_TOKEN = "ingest-secret-token-06";
const READ_TOKEN = "read-secret-token-06";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeAuthHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function makeDaemonDiagnostics(options: {
  readonly nodeId: string;
  readonly observedAt: string;
  readonly pendingCount: number;
  readonly gapsCount: number;
  readonly harnesses: RawCatalog["harnesses"];
}): DaemonDiagnostics {
  return {
    nodeId: options.nodeId,
    pid: 4242,
    startedAt: "2026-12-13T04:00:00.000Z",
    observedAt: options.observedAt,
    tracingEnabled: false,
    workerPool: {
      hits: 3,
      misses: 1,
      evictions: 0,
      managedProcesses: [
        {
          pid: 5150,
          harness: "opencode",
          activeSessions: 1,
        },
      ],
    },
    phaseTimingsMs: { dbInitMs: 1.5 },
    storage: {
      dbBytes: 16_384,
      blobBytes: 4096,
      availableDiskBytes: 100_000_000,
      capacityBlocked: false,
    },
    outbox: {
      configuredHubUrl: "http://127.0.0.1:4310",
      pendingCount: options.pendingCount,
      pendingBytes: options.pendingCount * 512,
      ackedCount: 12,
      lastSyncAt: options.observedAt,
    },
    harnesses: options.harnesses,
    transcriptGapsCount: options.gapsCount,
  };
}

async function startTempHubServer(): Promise<{
  readonly baseUrl: string;
  readonly storage: HubStorage;
  readonly close: () => Promise<void>;
}> {
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-s1-"));
  const dbPath = path.join(dir, "data", "hub.sqlite");
  const storage = new HubStorage({ dbPath });
  const app = createHubApp({
    storage,
    ingestToken: INGEST_TOKEN,
    readToken: READ_TOKEN,
  });

  const server = serve({
    fetch: app.fetch,
    port: 0,
    hostname: "127.0.0.1",
  });

  await new Promise<void>((resolve, reject) => {
    server.once("listening", () => resolve());
    server.once("error", reject);
  });

  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address info from Hub test server.");
  }

  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    storage,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        if ("closeAllConnections" in server) {
          server.closeAllConnections();
        }
      });
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Compile-time Hono RPC positive & negative checks verified by `tsc --noEmit`
 * in light-gate `typecheck`. Never invoked directly at runtime with invalid inputs.
 */
export async function verifyHubRpcCompileContracts(
  baseUrl: string,
): Promise<void> {
  const client = hc<HubApi>(baseUrl);

  // Positive narrowing checks.
  const healthRes = await client.healthz.$get();
  if (healthRes.status === 200) {
    const health = await healthRes.json();
    assert.equal(health.status, "ok");
    // @ts-expect-error Hub /healthz does not expose daemon pid
    const noPid: unknown = health.pid;
    assert.equal(noPid, undefined);
  }

  const diagRes = await client.api.v1.diagnostics.$get(undefined, {
    headers: makeAuthHeaders(READ_TOKEN),
  });
  if (diagRes.status === 200) {
    const diag = await diagRes.json();
    assert.ok(Array.isArray(diag.nodes));
    // @ts-expect-error nonExistentField does not exist on HubDiagnostics
    const badDiagField: unknown = diag.nonExistentField;
    assert.equal(badDiagField, undefined);
  }

  const sessionRes = await client.api.v1.sessions[":sessionId"].$get(
    { param: { sessionId: "ses_1" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (sessionRes.status === 200) {
    const detail = await sessionRes.json();
    assert.equal(detail.session.sessionId, "ses_1");
    // @ts-expect-error nonExistentField does not exist on HubSessionDetailResponse
    const badSessionField: unknown = detail.nonExistentField;
    assert.equal(badSessionField, undefined);
  }

  await client.api.v1.sessions[":sessionId"].$get(
    { param: { sessionId: "ses_1" }, query: { cursor: "0", limit: "10" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );

  // Negative compile-time checks.
  // @ts-expect-error missing required path parameter `sessionId`
  await client.api.v1.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error missing required path parameter `turnId`
  await client.api.v1.turns[":turnId"].$get({ param: {} });

  // @ts-expect-error missing required path parameter `nodeId`
  await client.api.v1.nodes[":nodeId"].$get({ param: {} });

  await client.api.v1.sessions[":sessionId"].$get({
    param: { sessionId: "ses_1" },
    // @ts-expect-error unknown query field must be rejected by HubApi types
    query: { unknownQueryField: "1" },
  });

  await client.api.v1.ingest.batch.$post({
    json: {
      // @ts-expect-error nodeId must be string, not number
      nodeId: 123,
      sentAt: "2026-12-13T04:00:00.000Z",
      blobs: [],
      attachments: [],
      sessions: [],
      turns: [],
      transcriptEntries: [],
      toolCalls: [],
      milestones: [],
      usageLedger: [],
      quotaSnapshots: [],
    },
  });

  // @ts-expect-error ingest batch exposes POST only, not GET
  await client.api.v1.ingest.batch.$get();

  // @ts-expect-error diagnostics exposes GET only, not POST
  await client.api.v1.diagnostics.$post();
}

void describe("S1 Hub HTTP API, dual-token auth, idempotency/conflict, out-of-order & readback", () => {
  void it(
    "enforces /healthz, dual-token isolation (401/403), and raw 400 validation with zero DB writes",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);

      // 1. /healthz is public without auth; legacy /api/health is removed.
      const healthRes = await client.healthz.$get();
      assert.equal(healthRes.status, 200);
      assert.deepStrictEqual(await healthRes.json(), { status: "ok" });

      const legacyHealthRes = await fetch(new URL("/api/health", hub.baseUrl));
      assert.equal(legacyHealthRes.status, 404);

      // 2. Missing / invalid tokens return 401; wrong role tokens return 403.
      const protectedReadPaths = [
        "/api/v1/diagnostics",
        "/api/v1/nodes/node-a",
        "/api/v1/sessions/ses_missing",
        "/api/v1/turns/trn_missing",
        "/api/v1/transcript-entries/ent_missing",
        "/api/v1/attachments/att_missing",
      ];

      for (const routePath of protectedReadPaths) {
        const noAuth = await fetch(new URL(routePath, hub.baseUrl));
        assert.equal(noAuth.status, 401, `Expected 401 on ${routePath}`);

        const wrongToken = await fetch(new URL(routePath, hub.baseUrl), {
          headers: makeAuthHeaders("wrong-token"),
        });
        assert.equal(wrongToken.status, 401, `Expected 401 on ${routePath}`);

        const ingestOnRead = await fetch(new URL(routePath, hub.baseUrl), {
          headers: makeAuthHeaders(INGEST_TOKEN),
        });
        assert.equal(
          ingestOnRead.status,
          403,
          `Expected 403 when ingest token reads ${routePath}`,
        );
      }

      const emptyBatchPayload: HubIngestBatchRequest = {
        nodeId: "node-a",
        sentAt: "2026-12-13T04:00:00.000Z",
        blobs: [],
        attachments: [],
        sessions: [],
        turns: [],
        transcriptEntries: [],
        toolCalls: [],
        milestones: [],
        usageLedger: [],
        quotaSnapshots: [],
      };

      const noAuthIngest = await client.api.v1.ingest.batch.$post({
        json: emptyBatchPayload,
      });
      assert.equal(noAuthIngest.status, 401);

      const readOnIngest = await client.api.v1.ingest.batch.$post(
        { json: emptyBatchPayload },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(readOnIngest.status, 403);

      // 3. Raw malformed HTTP requests must be rejected with 400 and cause ZERO DB writes.
      const badContentType = await fetch(
        new URL("/api/v1/ingest/batch", hub.baseUrl),
        {
          method: "POST",
          headers: {
            ...makeAuthHeaders(INGEST_TOKEN),
            "content-type": "text/plain",
          },
          body: JSON.stringify(emptyBatchPayload),
        },
      );
      assert.equal(badContentType.status, 400);

      const malformedJson = await fetch(
        new URL("/api/v1/ingest/batch", hub.baseUrl),
        {
          method: "POST",
          headers: {
            ...makeAuthHeaders(INGEST_TOKEN),
            "content-type": "application/json",
          },
          body: "{not-valid-json",
        },
      );
      assert.equal(malformedJson.status, 400);

      const credentialSmuggleCatalog = await fetch(
        new URL("/api/v1/ingest/batch", hub.baseUrl),
        {
          method: "POST",
          headers: {
            ...makeAuthHeaders(INGEST_TOKEN),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...emptyBatchPayload,
            catalog: {
              nodeId: "node-a",
              observedAt: "2026-12-13T04:00:00.000Z",
              harnesses: [],
              models: [
                {
                  harness: "opencode",
                  model: "star-one/same/id",
                  provider: "star-one",
                  supportedEfforts: ["high"],
                  enabled: true,
                  observedAt: "2026-12-13T04:00:00.000Z",
                  settings: { apiKey: "must-reject" },
                },
              ],
            },
          }),
        },
      );
      assert.equal(credentialSmuggleCatalog.status, 400);

      const crossNodeSpoof = await fetch(
        new URL("/api/v1/ingest/batch", hub.baseUrl),
        {
          method: "POST",
          headers: {
            ...makeAuthHeaders(INGEST_TOKEN),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            ...emptyBatchPayload,
            catalog: {
              nodeId: "node-other",
              observedAt: "2026-12-13T04:00:00.000Z",
              harnesses: [],
              models: [],
            },
          }),
        },
      );
      assert.equal(crossNodeSpoof.status, 400);

      const diagAfterBad = await client.api.v1.diagnostics.$get(undefined, {
        headers: makeAuthHeaders(READ_TOKEN),
      });
      assert.equal(diagAfterBad.status, 200);
      const diag = await diagAfterBad.json();
      assert.equal(diag.nodes.length, 0);
      assert.equal(diag.storage.sessionsCount, 0);
      assert.equal(diag.storage.turnsCount, 0);
      assert.equal(diag.storage.transcriptEntriesCount, 0);
    },
  );

  void it(
    "archives multi-turn 02 & multi-provider 05 samples, enforces blob-first ack, conflict 409, delta immutability, unknown fields, and compressed attachments",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T04:10:00.000Z";
      const t1 = "2026-12-13T04:10:05.000Z";
      const t2 = "2026-12-13T04:10:10.000Z";
      const t3 = "2026-12-13T04:10:15.000Z";

      const multiProviderCatalog: RawCatalog = {
        nodeId: "node-prod-1",
        observedAt: t0,
        harnesses: [
          {
            harness: "opencode",
            status: "ready",
            version: "2.4.5",
            observedAt: t0,
          },
          {
            harness: "codex",
            status: "ready",
            version: "0.177.0",
            observedAt: t0,
          },
          {
            harness: "agy",
            status: "auth_failed",
            message: "Login required",
            observedAt: t0,
          },
          {
            harness: "mcode",
            status: "not_found",
            observedAt: t0,
          },
        ],
        models: [
          {
            harness: "opencode",
            model: "opencode-go/minimax-m4",
            provider: "opencode-go",
            displayName: "MiniMax M4 (Go)",
            supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
            enabled: true,
            observedAt: t0,
          },
          {
            harness: "opencode",
            model: "minimax-cn-coding-plan/MiniMax-M4",
            provider: "minimax-cn-coding-plan",
            displayName: "MiniMax M4 (CN)",
            supportedEfforts: [],
            enabled: true,
            observedAt: t0,
          },
          {
            harness: "opencode",
            model: "star-one/same/id",
            provider: "star-one",
            displayName: "same/id",
            supportedEfforts: ["high", "low"],
            defaultEffort: "low",
            enabled: true,
            observedAt: t0,
          },
          {
            harness: "opencode",
            model: "star-two/same/id",
            provider: "star-two",
            displayName: "same/id",
            supportedEfforts: [],
            enabled: true,
            observedAt: t0,
          },
        ],
      };

      const thoughtText =
        "Inspecting two providers with identical model display name.";
      const thoughtBuf = Buffer.from(thoughtText, "utf8");
      const thoughtHash = sha256Hex(thoughtBuf);

      const delta1Text = "Delta chunk 1: ";
      const delta1Buf = Buffer.from(delta1Text, "utf8");
      const delta1Hash = sha256Hex(delta1Buf);

      const delta2Text = "Delta chunk 2.";
      const delta2Buf = Buffer.from(delta2Text, "utf8");
      const delta2Hash = sha256Hex(delta2Buf);

      const singleDeltaText =
        "Equivalent single delta and final payload. ".repeat(30);
      const singleDeltaBuf = Buffer.from(singleDeltaText, "utf8");
      const singleDeltaHash = sha256Hex(singleDeltaBuf);

      const plainText = "Plain entry without extra extension fields.";
      const plainBuf = Buffer.from(plainText, "utf8");
      const plainHash = sha256Hex(plainBuf);

      const attBytes = Buffer.concat([
        Buffer.from("BIN\u0000\u00ff", "binary"),
        Buffer.from("compressible-binary-payload-".repeat(200), "utf8"),
      ]);
      const attHash = sha256Hex(attBytes);

      // 1. Send index entries BEFORE their blobs/inline attachments exist -> unconfirmed!
      const unconfirmedAttempt = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-prod-1",
            sentAt: t0,
            blobs: [],
            attachments: [
              {
                attachmentId: "att_inline_1",
                sessionId: "ses_multi_1",
                turnId: "trn_m1",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "trace.bin",
                byteLength: attBytes.byteLength,
                sha256: attHash,
                blobHash: attHash,
              },
            ],
            sessions: [],
            turns: [],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_thought"),
                entry: {
                  entryId: "ent_thought",
                  sessionId: "ses_multi_1",
                  sequence: 1,
                  turnId: "trn_m1",
                  observedAt: t0,
                  source: "harness",
                  harness: "opencode",
                  harnessVersion: "2.4.5",
                  kind: "thought_summary",
                  role: "standalone",
                  contentBlobHash: thoughtHash,
                  byteLength: thoughtBuf.byteLength,
                  completeness: "complete",
                  vendorThoughtTokenCount: 42,
                  vendorExtension: { traceTag: "t-01" },
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(unconfirmedAttempt.status, 200);
      const unconfirmedAck = await unconfirmedAttempt.json();
      assert.equal(unconfirmedAck.unconfirmed.length, 2);
      assert.equal(
        unconfirmedAck.unconfirmed.every(
          (item) => item.reason === "MISSING_BLOB_OR_ATTACHMENT",
        ),
        true,
      );

      // 2. Deliver complete batch with blobs, attachments, 02 multi-turn states, 05 catalog & scoped quotas.
      const sessionBase = {
        sessionId: "ses_multi_1",
        nodeId: "node-prod-1",
        lifecycle: "closed" as const,
        // Intentionally send stale summaryStatus to prove Hub derives via deriveAgentSessionSummary on read.
        summaryStatus: "running" as const,
        executionTarget: {
          harness: "opencode",
          model: "star-one/same/id",
          effort: "high",
        },
        effortSelection: "explicit" as const,
        observedTarget: {
          harnessVersion: "2.4.5",
          provider: "star-one",
          model: "star-one/same/id",
          effort: "high",
          nativeSessionId: "oc_ses_multi",
        },
        workspace: {
          mode: "worktree" as const,
          requestedCwd: "/workspace/repo",
          effectiveCwd: "/data/worktrees/repo/ses_multi_1",
          repoRoot: "/workspace/repo",
          worktreePath: "/data/worktrees/repo/ses_multi_1",
          baseCommit: "aaaa1111",
          headCommit: "bbbb2222",
          keepWorktree: true,
          worktreeRetained: true,
        },
        archiveMode: "hub" as const,
        archiveHubUrl: hub.baseUrl,
        nativeContextRecoverable: true,
        turnCount: 2,
        latestTurnId: "trn_m2",
        latestTurnStatus: "failed" as const,
        createdAt: t0,
        updatedAt: t3,
        closedAt: t3,
      };

      const fullBatch: HubIngestBatchRequest = {
        nodeId: "node-prod-1",
        sentAt: t3,
        blobs: [
          {
            blobHash: thoughtHash,
            byteLength: thoughtBuf.byteLength,
            encoding: "base64",
            contentBase64: thoughtBuf.toString("base64"),
          },
          {
            blobHash: delta1Hash,
            byteLength: delta1Buf.byteLength,
            encoding: "base64",
            contentBase64: delta1Buf.toString("base64"),
          },
          {
            blobHash: delta2Hash,
            byteLength: delta2Buf.byteLength,
            encoding: "base64",
            contentBase64: delta2Buf.toString("base64"),
          },
          {
            blobHash: singleDeltaHash,
            byteLength: singleDeltaBuf.byteLength,
            encoding: "base64",
            contentBase64: singleDeltaBuf.toString("base64"),
          },
          {
            blobHash: plainHash,
            byteLength: plainBuf.byteLength,
            encoding: "base64",
            contentBase64: plainBuf.toString("base64"),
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
            attachmentId: "att_inline_1",
            sessionId: "ses_multi_1",
            turnId: "trn_m1",
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: "trace.bin",
            byteLength: attBytes.byteLength,
            sha256: attHash,
            blobHash: attHash,
            relativeExportPath: "attachments/att_inline_1-trace.bin",
          },
          {
            attachmentId: "att_ext_1",
            sessionId: "ses_multi_1",
            turnId: "trn_m2",
            delivery: "external_reference",
            mediaType: "image/png",
            originalName: "external.png",
            externalUri: "https://example.invalid/external.png",
          },
        ],
        sessions: [
          { factHash: sha256Hex("ses_multi_1_v3"), session: sessionBase },
        ],
        turns: [
          {
            factHash: sha256Hex("trn_m1_completed"),
            turn: {
              turnId: "trn_m1",
              sessionId: "ses_multi_1",
              turnSeq: 1,
              status: "completed",
              requestedTarget: sessionBase.executionTarget,
              effortSelection: "explicit",
              observedTarget: sessionBase.observedTarget,
              promptText: "First turn prompt",
              resultText: "First turn completed",
              hasTranscriptGap: false,
              startedAt: t0,
              endedAt: t1,
            },
          },
          {
            factHash: sha256Hex("trn_m2_failed"),
            turn: {
              turnId: "trn_m2",
              sessionId: "ses_multi_1",
              turnSeq: 2,
              status: "failed",
              requestedTarget: sessionBase.executionTarget,
              effortSelection: "explicit",
              observedTarget: sessionBase.observedTarget,
              promptText: "Second turn prompt",
              error: {
                code: "rate_limited",
                message: "Provider quota exhausted",
                retryableByCaller: true,
              },
              hasTranscriptGap: true,
              startedAt: t1,
              endedAt: t2,
            },
          },
        ],
        toolCalls: [
          {
            factHash: sha256Hex("tc_parent"),
            toolCall: {
              toolCallId: "tc_parent",
              sessionId: "ses_multi_1",
              turnId: "trn_m1",
              toolName: "run_code",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 120,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("tc_child"),
            toolCall: {
              toolCallId: "tc_child",
              sessionId: "ses_multi_1",
              turnId: "trn_m1",
              parentToolCallId: "tc_parent",
              toolName: "tools.read",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 25,
              completeness: "truncated_by_harness",
            },
          },
        ],
        transcriptEntries: [
          {
            factHash: sha256Hex("ent_thought"),
            entry: {
              entryId: "ent_thought",
              sessionId: "ses_multi_1",
              sequence: 1,
              turnId: "trn_m1",
              observedAt: t0,
              source: "harness",
              harness: "opencode",
              harnessVersion: "2.4.5",
              kind: "thought_summary",
              role: "standalone",
              contentBlobHash: thoughtHash,
              byteLength: thoughtBuf.byteLength,
              completeness: "complete",
              nativePayload: { step: "thought_summary", encrypted: false },
              vendorThoughtTokenCount: 42,
              vendorExtension: { traceTag: "t-01" },
            },
          },
          {
            factHash: sha256Hex("ent_plain"),
            entry: {
              entryId: "ent_plain",
              sessionId: "ses_multi_1",
              sequence: 2,
              turnId: "trn_m1",
              observedAt: t0,
              source: "harness",
              harness: "opencode",
              kind: "assistant_message",
              role: "standalone",
              contentBlobHash: plainHash,
              byteLength: plainBuf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_d1"),
            entry: {
              entryId: "ent_d1",
              sessionId: "ses_multi_1",
              sequence: 3,
              turnId: "trn_m1",
              observedAt: t0,
              source: "harness",
              harness: "opencode",
              nativeItemId: "item_delta",
              kind: "assistant_message",
              role: "delta",
              contentBlobHash: delta1Hash,
              byteLength: delta1Buf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_d2"),
            entry: {
              entryId: "ent_d2",
              sessionId: "ses_multi_1",
              sequence: 4,
              turnId: "trn_m1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              nativeItemId: "item_delta",
              kind: "assistant_message",
              role: "delta",
              contentBlobHash: delta2Hash,
              byteLength: delta2Buf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_s1"),
            entry: {
              entryId: "ent_s1",
              sessionId: "ses_multi_1",
              sequence: 5,
              turnId: "trn_m1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              nativeItemId: "item_single",
              kind: "assistant_message",
              role: "delta",
              contentBlobHash: singleDeltaHash,
              byteLength: singleDeltaBuf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_att_inline"),
            entry: {
              entryId: "ent_att_inline",
              sessionId: "ses_multi_1",
              sequence: 6,
              turnId: "trn_m1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              kind: "attachment",
              role: "standalone",
              contentBlobHash: attHash,
              byteLength: attBytes.byteLength,
              completeness: "complete",
              attachment: {
                attachmentId: "att_inline_1",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "trace.bin",
                byteLength: attBytes.byteLength,
                sha256: attHash,
                relativeExportPath: "attachments/att_inline_1-trace.bin",
              },
            },
          },
          {
            factHash: sha256Hex("ent_gap_m2"),
            entry: {
              entryId: "ent_gap_m2",
              sessionId: "ses_multi_1",
              sequence: 7,
              turnId: "trn_m2",
              observedAt: t2,
              source: "star",
              kind: "gap",
              role: "gap",
              byteLength: 0,
              completeness: "missing_gap",
              summary: "Turn 2 interrupted by 429 rate limit",
            },
          },
        ],
        milestones: [
          {
            factHash: sha256Hex("mil_1"),
            milestone: {
              milestoneId: "mil_1",
              sessionId: "ses_multi_1",
              sequence: 1,
              turnId: "trn_m1",
              kind: "turn.status_changed",
              observedAt: t1,
              turnStatus: "completed",
              summary: "Turn 1 completed",
            },
          },
          {
            factHash: sha256Hex("mil_2"),
            milestone: {
              milestoneId: "mil_2",
              sessionId: "ses_multi_1",
              sequence: 2,
              turnId: "trn_m2",
              kind: "turn.status_changed",
              observedAt: t2,
              turnStatus: "failed",
              errorCode: "rate_limited",
              summary: "Turn 2 failed: rate_limited",
            },
          },
        ],
        usageLedger: [
          {
            factHash: sha256Hex("ldg_1"),
            entry: {
              ledgerId: "ldg_1",
              nodeId: "node-prod-1",
              sessionId: "ses_multi_1",
              turnId: "trn_m1",
              harness: "opencode",
              harnessVersion: "2.4.5",
              provider: "star-one",
              model: "star-one/same/id",
              nativeStepId: "step_1",
              observedAt: t1,
              tokens: {
                inputTokens: 100,
                cachedInputTokens: 20,
                cacheWriteInputTokens: 10,
                outputTokens: 50,
                reasoningOutputTokens: 12,
                totalTokens: 150,
              },
              cost: {
                rawAmount: 0.0025,
                currency: "USD",
                source: "harness_reported_actual",
              },
              quotaSnapshotId: "qsn_oc_1",
            },
          },
        ],
        quotaSnapshots: [
          {
            snapshotId: "qsn_oc_1",
            nodeId: "node-prod-1",
            harness: "opencode",
            observedAt: t1,
            windows: [
              {
                scope: "provider",
                provider: "opencode-go",
                windowKey: "rolling",
                usedPercent: 18,
                limited: false,
              },
            ],
          },
          {
            snapshotId: "qsn_codex_1",
            nodeId: "node-prod-1",
            harness: "codex",
            observedAt: t1,
            windows: [
              {
                scope: "account",
                windowKey: "primary",
                windowDurationMins: 300,
                usedPercent: 5,
                limited: false,
              },
            ],
          },
        ],
        catalog: multiProviderCatalog,
        diagnostics: makeDaemonDiagnostics({
          nodeId: "node-prod-1",
          observedAt: t3,
          pendingCount: 0,
          gapsCount: 1,
          harnesses: multiProviderCatalog.harnesses,
        }),
      };

      const fullRes = await client.api.v1.ingest.batch.$post(
        { json: fullBatch },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(fullRes.status, 200);
      const fullAck = await fullRes.json();
      assert.equal(fullAck.unconfirmed.length, 0);
      assert.equal(fullAck.conflicts.length, 0);
      assert.equal(fullAck.acked.length, 27);

      // 3. Lost-ack retry: exact same batch is idempotent and yields 200 with zero duplicates.
      const retryRes = await client.api.v1.ingest.batch.$post(
        { json: fullBatch },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(retryRes.status, 200);
      const retryAck = await retryRes.json();
      assert.equal(retryAck.conflicts.length, 0);

      // 4. Immutable conflict (409): trying to overwrite confirmed delta `ent_d1` keeps original.
      const deltaOverwriteAttempt = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-prod-1",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_d1_tampered"),
                entry: {
                  ...fullBatch.transcriptEntries[2]!.entry,
                  summary: "overwritten delta",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(deltaOverwriteAttempt.status, 409);
      if (deltaOverwriteAttempt.status === 409) {
        const conflictAck = await deltaOverwriteAttempt.json();
        assert.equal(conflictAck.conflicts.length, 1);
        assert.equal(conflictAck.conflicts[0]?.factId, "ent_d1");
      }

      // 5. Late final entry referencing already-stored `singleDeltaHash` without re-sending blob.
      const lateFinalRes = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-prod-1",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_s_final"),
                entry: {
                  entryId: "ent_s_final",
                  sessionId: "ses_multi_1",
                  sequence: 8,
                  turnId: "trn_m1",
                  observedAt: t3,
                  source: "harness",
                  harness: "opencode",
                  nativeItemId: "item_single",
                  kind: "assistant_message",
                  role: "final",
                  contentBlobHash: singleDeltaHash,
                  replacesEquivalentEntryIds: ["ent_s1"],
                  byteLength: singleDeltaBuf.byteLength,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(lateFinalRes.status, 200);

      // 6. Readback verification with READ_TOKEN.
      const sessionRes = await client.api.v1.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionRes.status, 200);
      if (sessionRes.status === 200) {
        const detail = await sessionRes.json();
        // Closed session with failed Turn 2 must derive summaryStatus = "closed", while Turn 2 stays "failed".
        assert.equal(detail.session.summaryStatus, "closed");
        assert.equal(detail.turns[0]?.status, "completed");
        assert.equal(detail.turns[1]?.status, "failed");
        assert.equal(detail.transcriptGapsCount, 1);
        const childToolCall = detail.toolCalls.find(
          (tc) => tc.toolCallId === "tc_child",
        );
        assert.equal(childToolCall?.parentToolCallId, "tc_parent");
        assert.equal(
          detail.usageLedger[0]?.cost?.source,
          "harness_reported_actual",
        );
        assert.equal(detail.milestones.length, 2);
        assert.deepStrictEqual(
          detail.transcriptEntries.map((entry) => entry.sequence),
          [1, 2, 3, 4, 5, 6, 7, 8],
        );
        const finalIndex = detail.transcriptEntries.find(
          (entry) => entry.entryId === "ent_s_final",
        );
        assert.deepStrictEqual(finalIndex?.replacesEquivalentEntryIds, [
          "ent_s1",
        ]);
      }

      // Transcript pagination slice & turn readback checks.
      const pagedSessionRes = await client.api.v1.sessions[":sessionId"].$get(
        {
          param: { sessionId: "ses_multi_1" },
          query: { cursor: "3", limit: "2" },
        },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(pagedSessionRes.status, 200);
      if (pagedSessionRes.status === 200) {
        const paged = await pagedSessionRes.json();
        assert.deepStrictEqual(
          paged.transcriptEntries.map((entry) => entry.sequence),
          [4, 5],
        );
        assert.equal(paged.transcriptEntriesTotalCount, 8);
        assert.equal(paged.nextTranscriptCursor, "5");
      }

      const turn2Res = await client.api.v1.turns[":turnId"].$get(
        { param: { turnId: "trn_m2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turn2Res.status, 200);
      if (turn2Res.status === 200) {
        const turn2Detail = await turn2Res.json();
        assert.equal(turn2Detail.turn.status, "failed");
        assert.equal(turn2Detail.turn.error?.code, "rate_limited");
        assert.equal(turn2Detail.turn.hasTranscriptGap, true);
        assert.equal(turn2Detail.transcriptGapsCount, 1);
        assert.equal(turn2Detail.milestones[0]?.milestoneId, "mil_2");
      }

      // Immutable conflicts on usageLedger and terminal turn preserve original records.
      const ledgerConflictRes = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-prod-1",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: sha256Hex("trn_m1_conflict_failed"),
                turn: {
                  ...fullBatch.turns[0]!.turn,
                  status: "failed",
                  error: { code: "unknown", message: "tampered" },
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [
              {
                factHash: sha256Hex("ldg_1_tampered"),
                entry: {
                  ...fullBatch.usageLedger[0]!.entry,
                  cost: {
                    rawAmount: 999,
                    currency: "USD",
                    source: "harness_reported_estimate",
                  },
                },
              },
            ],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(ledgerConflictRes.status, 409);
      if (ledgerConflictRes.status === 409) {
        const body = await ledgerConflictRes.json();
        assert.equal(body.conflicts.length, 2);
      }

      const turn1VerifyRes = await client.api.v1.turns[":turnId"].$get(
        { param: { turnId: "trn_m1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turn1VerifyRes.status, 200);
      if (turn1VerifyRes.status === 200) {
        const turn1Detail = await turn1VerifyRes.json();
        assert.equal(turn1Detail.turn.status, "completed");
        assert.equal(turn1Detail.usageLedger[0]?.cost?.rawAmount, 0.0025);
        assert.equal(
          turn1Detail.usageLedger[0]?.cost?.source,
          "harness_reported_actual",
        );
      }

      // Transcript record with extra unknown fields vs without extra fields.
      const extraEntryRes = await client.api.v1["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_thought" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(extraEntryRes.status, 200);
      if (extraEntryRes.status === 200) {
        const record = await extraEntryRes.json();
        assert.equal(record.contentText, thoughtText);
        assert.equal(record.vendorThoughtTokenCount, 42);
        assert.deepStrictEqual(record.vendorExtension, { traceTag: "t-01" });
      }

      const plainEntryRes = await client.api.v1["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_plain" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(plainEntryRes.status, 200);
      if (plainEntryRes.status === 200) {
        const plain = await plainEntryRes.json();
        assert.equal(plain.contentText, plainText);
        assert.equal("vendorExtension" in plain, false);
      }

      // Late final record still returns full text while ent_s1 stays intact.
      const lateFinalRead = await client.api.v1["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_s_final" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(lateFinalRead.status, 200);
      if (lateFinalRead.status === 200) {
        const rec = await lateFinalRead.json();
        assert.equal(rec.contentText, singleDeltaText);
        assert.deepStrictEqual(rec.replacesEquivalentEntryIds, ["ent_s1"]);
      }

      // Binary attachment exact byte + X-Content-Sha256 verification; external_reference returns 422.
      const attRes = await client.api.v1.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_inline_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(attRes.status, 200);
      assert.equal(attRes.headers.get("x-content-sha256"), attHash);
      const downloadedBytes = Buffer.from(await attRes.arrayBuffer());
      assert.equal(Buffer.compare(downloadedBytes, attBytes), 0);

      const extAttRes = await client.api.v1.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_ext_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(extAttRes.status, 422);

      // Node readback verifies multi-provider catalog & scoped quota isolation.
      const nodeRes = await client.api.v1.nodes[":nodeId"].$get(
        { param: { nodeId: "node-prod-1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(nodeRes.status, 200);
      if (nodeRes.status === 200) {
        const nodeDetail = await nodeRes.json();
        assert.equal(nodeDetail.catalog?.models.length, 4);
        assert.equal(nodeDetail.quotaSnapshots.length, 2);
      }

      // Diagnostics separates Hub storage metrics (including gzip savings) from node diagnostics.
      const diagRes = await client.api.v1.diagnostics.$get(undefined, {
        headers: makeAuthHeaders(READ_TOKEN),
      });
      assert.equal(diagRes.status, 200);
      if (diagRes.status === 200) {
        const diag = await diagRes.json();
        assert.equal(diag.storage.sessionsCount, 1);
        assert.equal(diag.storage.turnsCount, 2);
        assert.equal(diag.storage.transcriptEntriesCount, 8);
        assert.equal(diag.storage.transcriptGapsCount, 1);
        assert.ok(
          (diag.storage.compressedBlobBytes ?? Infinity) <
            diag.storage.blobBytes,
        );
        assert.equal(diag.nodes.length, 1);
        assert.equal(diag.nodes[0]?.lastHeartbeatAt, t3);
        assert.equal(diag.nodes[0]?.diagnostics?.workerPool.hits, 3);
      }
    },
  );

  void it(
    "prevents out-of-order regression, never fabricates terminal turns on offline node, and preserves history after same-nodeId rebuild",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const tOlder = "2026-12-13T05:00:00.000Z";
      const tNewer = "2026-12-13T05:05:00.000Z";
      const tRebuild = "2026-12-13T05:10:00.000Z";

      const target = { harness: "codex", model: "gpt-5-codex" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws",
        effectiveCwd: "/tmp/ws",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // 1. Newer completed turn + open idle session + newer catalog/quota/diagnostics arrive first.
      const firstBatch = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-rebuild",
            sentAt: tNewer,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_r1_newer"),
                session: {
                  sessionId: "ses_r1",
                  nodeId: "node-rebuild",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_r1",
                  latestTurnStatus: "completed",
                  createdAt: tOlder,
                  updatedAt: tNewer,
                },
              },
              {
                factHash: sha256Hex("ses_r2_active"),
                session: {
                  sessionId: "ses_r2_offline",
                  nodeId: "node-rebuild",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_r2_offline",
                  latestTurnStatus: "running",
                  createdAt: tNewer,
                  updatedAt: tNewer,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_r1_completed"),
                turn: {
                  turnId: "trn_r1",
                  sessionId: "ses_r1",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  resultText: "final completed result",
                  hasTranscriptGap: false,
                  startedAt: tOlder,
                  endedAt: tNewer,
                },
              },
              {
                factHash: sha256Hex("trn_r2_running"),
                turn: {
                  turnId: "trn_r2_offline",
                  sessionId: "ses_r2_offline",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  hasTranscriptGap: false,
                  startedAt: tNewer,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [
              {
                snapshotId: "qsn_new",
                nodeId: "node-rebuild",
                harness: "codex",
                observedAt: tNewer,
                windows: [
                  {
                    scope: "account",
                    windowKey: "primary",
                    windowDurationMins: 300,
                    usedPercent: 35,
                  },
                ],
              },
            ],
            catalog: {
              nodeId: "node-rebuild",
              observedAt: tNewer,
              harnesses: [
                {
                  harness: "codex",
                  status: "ready",
                  version: "0.177.0",
                  observedAt: tNewer,
                },
              ],
              models: [
                {
                  harness: "codex",
                  model: "gpt-5-codex",
                  supportedEfforts: ["medium", "high"],
                  enabled: true,
                  observedAt: tNewer,
                },
              ],
            },
            diagnostics: makeDaemonDiagnostics({
              nodeId: "node-rebuild",
              observedAt: tNewer,
              pendingCount: 2,
              gapsCount: 0,
              harnesses: [],
            }),
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(firstBatch.status, 200);

      // 2. Older out-of-order batch arrives -> must NOT regress turn, session, heartbeat, diagnostics, catalog, or quota!
      const staleBatch = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-rebuild",
            sentAt: tOlder,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_r1_older"),
                session: {
                  sessionId: "ses_r1",
                  nodeId: "node-rebuild",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_r1",
                  latestTurnStatus: "running",
                  createdAt: tOlder,
                  updatedAt: tOlder,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_r1_running"),
                turn: {
                  turnId: "trn_r1",
                  sessionId: "ses_r1",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  hasTranscriptGap: false,
                  startedAt: tOlder,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [
              {
                snapshotId: "qsn_old",
                nodeId: "node-rebuild",
                harness: "codex",
                observedAt: tOlder,
                windows: [
                  {
                    scope: "account",
                    windowKey: "primary",
                    windowDurationMins: 300,
                    usedPercent: 10,
                  },
                ],
              },
            ],
            catalog: {
              nodeId: "node-rebuild",
              observedAt: tOlder,
              harnesses: [],
              models: [],
            },
            diagnostics: makeDaemonDiagnostics({
              nodeId: "node-rebuild",
              observedAt: tOlder,
              pendingCount: 99,
              gapsCount: 5,
              harnesses: [],
            }),
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(staleBatch.status, 200);

      const afterStaleTurn = await client.api.v1.turns[":turnId"].$get(
        { param: { turnId: "trn_r1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(afterStaleTurn.status, 200);
      if (afterStaleTurn.status === 200) {
        const turnDetail = await afterStaleTurn.json();
        assert.equal(turnDetail.turn.status, "completed");
        assert.equal(turnDetail.turn.resultText, "final completed result");
        assert.equal(turnDetail.session.summaryStatus, "idle");
      }

      const afterStaleNode = await client.api.v1.nodes[":nodeId"].$get(
        { param: { nodeId: "node-rebuild" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(afterStaleNode.status, 200);
      if (afterStaleNode.status === 200) {
        const nodeDetail = await afterStaleNode.json();
        assert.equal(nodeDetail.lastHeartbeatAt, tNewer);
        assert.equal(nodeDetail.catalog?.models.length, 1);
        assert.equal(nodeDetail.diagnostics?.outbox.pendingCount, 2);
        assert.equal(nodeDetail.quotaSnapshots[0]?.snapshotId, "qsn_new");
      }

      // 3. Offline node's running turn must NOT be turned into synthetic lost/failed.
      // Also verify non-terminal status ordering: unknown does not regress to stopping/running.
      const unknownUpdateRes = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-rebuild",
            sentAt: tNewer,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: sha256Hex("trn_r2_unknown"),
                turn: {
                  turnId: "trn_r2_offline",
                  sessionId: "ses_r2_offline",
                  turnSeq: 1,
                  status: "unknown",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  hasTranscriptGap: true,
                  startedAt: tNewer,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(unknownUpdateRes.status, 200);

      const staleStoppingRes = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-rebuild",
            sentAt: tOlder,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: sha256Hex("trn_r2_stopping"),
                turn: {
                  turnId: "trn_r2_offline",
                  sessionId: "ses_r2_offline",
                  turnSeq: 1,
                  status: "stopping",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  hasTranscriptGap: false,
                  startedAt: tNewer,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(staleStoppingRes.status, 200);

      const offlineTurnRes = await client.api.v1.turns[":turnId"].$get(
        { param: { turnId: "trn_r2_offline" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(offlineTurnRes.status, 200);
      if (offlineTurnRes.status === 200) {
        const offlineTurn = await offlineTurnRes.json();
        assert.equal(offlineTurn.turn.status, "unknown");
        assert.equal(offlineTurn.session.summaryStatus, "unknown");
      }

      // 4. Node rebuilt with same nodeId reports empty catalog & empty sessions -> archived history survives!
      const rebuildBatch = await client.api.v1.ingest.batch.$post(
        {
          json: {
            nodeId: "node-rebuild",
            sentAt: tRebuild,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
            catalog: {
              nodeId: "node-rebuild",
              observedAt: tRebuild,
              harnesses: [],
              models: [],
            },
            diagnostics: makeDaemonDiagnostics({
              nodeId: "node-rebuild",
              observedAt: tRebuild,
              pendingCount: 0,
              gapsCount: 0,
              harnesses: [],
            }),
          },
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(rebuildBatch.status, 200);

      const rebuiltNodeRes = await client.api.v1.nodes[":nodeId"].$get(
        { param: { nodeId: "node-rebuild" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(rebuiltNodeRes.status, 200);
      if (rebuiltNodeRes.status === 200) {
        const nodeDetail = await rebuiltNodeRes.json();
        assert.equal(nodeDetail.lastHeartbeatAt, tRebuild);
        assert.equal(nodeDetail.catalog?.models.length, 0);
        assert.equal(nodeDetail.sessionsCount, 2);
        assert.equal(nodeDetail.sessions.length, 2);
      }
    },
  );
});
