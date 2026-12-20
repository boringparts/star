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
import {
  buildSafeAttachmentExportPath,
  canonicalSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubDiagnosticsSchema,
  archiveExportRecordSchema,
  hubMilestonesListResponseSchema,
  hubSessionDetailResponseSchema,
  hubTurnDetailResponseSchema,
  isSafeRelativeExportPath,
  ledgerPageResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  turnsPageResponseSchema,
  verifyHubArchiveProtocolHeader,
} from "@star/protocol";
import { hc } from "hono/client";

import { createHubApp } from "../src/runtime.ts";
import { HubStorage } from "../src/storage.ts";
import {
  buildTestBatch,
  type TestBatchInput,
} from "./support/archive-facts.ts";

const INGEST_TOKEN = "ingest-secret-token";
const READ_TOKEN = "read-secret-token";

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
  const dir = mkdtempSync(path.join(tmpdir(), "star-api-"));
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

  const diagRes = await client.api.v2.diagnostics.$get(undefined, {
    headers: makeAuthHeaders(READ_TOKEN),
  });
  if (diagRes.status === 200) {
    const diag = await diagRes.json();
    assert.ok(Array.isArray(diag.nodes));
    // @ts-expect-error nonExistentField does not exist on HubDiagnostics
    const badDiagField: unknown = diag.nonExistentField;
    assert.equal(badDiagField, undefined);
  }

  const sessionRes = await client.api.v2.sessions[":sessionId"].$get(
    { param: { sessionId: "ses_1" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (sessionRes.status === 200) {
    const detail = await sessionRes.json();
    assert.equal(detail.session.sessionId, "ses_1");
    assert.equal(typeof detail.turnsCount, "number");
    // @ts-expect-error nonExistentField does not exist on HubSessionDetailResponse
    const badSessionField: unknown = detail.nonExistentField;
    assert.equal(badSessionField, undefined);
    // @ts-expect-error turns array was removed from HubSessionDetailResponse
    const badTurnsField: unknown = detail.turns;
    assert.equal(badTurnsField, undefined);
  }

  await client.api.v2.sessions[":sessionId"].$get(
    // @ts-expect-error slice query parameters are removed from Hub session detail
    { param: { sessionId: "ses_1" }, query: { cursor: "0", limit: "10" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );

  const turnRes = await client.api.v2.turns[":turnId"].$get(
    { param: { turnId: "trn_1" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (turnRes.status === 200) {
    const turnDetail = await turnRes.json();
    assert.equal(turnDetail.turn.turnId, "trn_1");
    // @ts-expect-error session was replaced by sessionContext on HubTurnDetailResponse
    const badTurnSession: unknown = turnDetail.session;
    assert.equal(badTurnSession, undefined);
  }

  await client.api.v2.turns[":turnId"].$get(
    // @ts-expect-error slice query parameters are removed from Hub turn detail
    { param: { turnId: "trn_1" }, query: { cursor: "0", limit: "10" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );

  // Positive compile-time checks for node list, model catalog, session list, and export endpoints.
  const nodesRes = await client.api.v2.nodes.$get(
    { query: { nodeId: "node-a", limit: "10" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (nodesRes.status === 200) {
    const nodesBody = await nodesRes.json();
    assert.ok(Array.isArray(nodesBody.items));
    // @ts-expect-error nonExistentNodesProp does not exist on HubNodesResponse
    const badNodesProp: unknown = nodesBody.nonExistentNodesProp;
    assert.equal(badNodesProp, undefined);
  } else if (nodesRes.status === 400) {
    const err = await nodesRes.json();
    assert.equal(typeof err.code, "string");
    // @ts-expect-error nonExistentValidationProp does not exist on ValidationErrorBody
    const badValField: unknown = err.nonExistentValidationProp;
    assert.equal(badValField, undefined);
  }

  const modelsRes = await client.api.v2.models.$get(
    { query: { model: "vendor/same/id+v #1", provider: "star-one" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (modelsRes.status === 200) {
    const modelsBody = await modelsRes.json();
    assert.ok(Array.isArray(modelsBody.items));
    // @ts-expect-error accountQuota must never be copied onto catalog models
    const badModelQuota: unknown = modelsBody.items[0]?.quota;
    assert.equal(badModelQuota, undefined);
  }

  const sessionsRes = await client.api.v2.sessions.$get(
    { query: { summaryStatus: "idle", model: "vendor/same/id+v #1" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );
  if (sessionsRes.status === 200) {
    const sessionsBody = await sessionsRes.json();
    assert.ok(Array.isArray(sessionsBody.items));
    // @ts-expect-error transcriptEntries must never appear on session list items
    const badListEntries: unknown = sessionsBody.items[0]?.transcriptEntries;
    assert.equal(badListEntries, undefined);
  }

  await client.api.v2["execution-events"].$get(
    { query: { nodeId: "node-a", from: "2026-12-13T00:00:00Z" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );

  await client.api.v2.export.execution.$get(
    { query: { nodeId: "node-a", from: "2026-12-13T00:00:00Z" } },
    { headers: makeAuthHeaders(READ_TOKEN) },
  );

  // Negative compile-time checks.
  await client.api.v2.nodes.$get({
    // @ts-expect-error misspelled query parameter on /api/v2/nodes
    query: { node: "node-a" },
  });

  await client.api.v2.models.$get({
    // @ts-expect-error misspelled query parameter on /api/v2/models
    query: { modelName: "gpt-5" },
  });

  await client.api.v2.sessions.$get({
    // @ts-expect-error invalid summaryStatus literal on /api/v2/sessions
    query: { summaryStatus: "bogus_status" },
  });

  await client.api.v2.export.execution.$get({
    // @ts-expect-error misspelled query parameter on /api/v2/export/execution
    query: { startAt: "2026-12-13T00:00:00Z" },
  });

  // @ts-expect-error /api/v2/nodes exposes GET only, not POST
  await client.api.v2.nodes.$post();

  // @ts-expect-error /api/v2/export/execution exposes GET only, not POST
  await client.api.v2.export.execution.$post();
  // @ts-expect-error missing required path parameter `sessionId`
  await client.api.v2.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error missing required path parameter `turnId`
  await client.api.v2.turns[":turnId"].$get({ param: {} });

  // @ts-expect-error missing required path parameter `nodeId`
  await client.api.v2.nodes[":nodeId"].$get({ param: {} });

  await client.api.v2.sessions[":sessionId"].$get({
    param: { sessionId: "ses_1" },
    // @ts-expect-error unknown query field must be rejected by HubApi types
    query: { unknownQueryField: "1" },
  });

  await client.api.v2.ingest.batch.$post({
    json: buildTestBatch({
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
    }),
  });

  // @ts-expect-error ingest batch exposes POST only, not GET
  await client.api.v2.ingest.batch.$get();

  // @ts-expect-error diagnostics exposes GET only, not POST
  await client.api.v2.diagnostics.$post();

  // @ts-expect-error /api/v1 routes were removed in Hub archive protocol v2
  await client.api.v1.diagnostics.$get();
}

void describe("Hub HTTP API, dual-token auth, idempotency/conflict, out-of-order & readback", () => {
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
        "/api/v2/diagnostics",
        "/api/v2/nodes/node-a",
        "/api/v2/sessions/ses_missing",
        "/api/v2/turns/trn_missing",
        "/api/v2/transcript-entries/ent_missing",
        "/api/v2/attachments/att_missing",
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
        facts: [],
      };

      const noAuthIngest = await client.api.v2.ingest.batch.$post({
        json: emptyBatchPayload,
      });
      assert.equal(noAuthIngest.status, 401);

      const readOnIngest = await client.api.v2.ingest.batch.$post(
        { json: emptyBatchPayload },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(readOnIngest.status, 403);

      // 3. Raw malformed HTTP requests must be rejected with 400 and cause ZERO DB writes.
      const badContentType = await fetch(
        new URL("/api/v2/ingest/batch", hub.baseUrl),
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
        new URL("/api/v2/ingest/batch", hub.baseUrl),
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
        new URL("/api/v2/ingest/batch", hub.baseUrl),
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
        new URL("/api/v2/ingest/batch", hub.baseUrl),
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

      const diagAfterBad = await client.api.v2.diagnostics.$get(undefined, {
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
    "archives multi-turn & multi-provider samples, enforces blob-first ack, conflict 409, delta immutability, unknown fields, and compressed attachments",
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
      const unconfirmedAttempt = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(unconfirmedAttempt.status, 200);
      const unconfirmedAck = await unconfirmedAttempt.json();
      assert.equal(unconfirmedAck.unconfirmed.length, 2);
      assert.equal(
        unconfirmedAck.unconfirmed.every(
          (item) =>
            item.reason === "MISSING_BLOB" ||
            item.reason === "MISSING_ATTACHMENT",
        ),
        true,
      );

      // 2. Deliver complete batch with blobs, attachments, multi-turn states, catalog & scoped quotas.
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

      const fullBatch: TestBatchInput = {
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
              replyDeliveryStatus: "delivered",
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
              replyDeliveryStatus: "unknown",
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
            factHash: sha256Hex("ent_delta_1"),
            entry: {
              entryId: "ent_delta_1",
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

      const fullBatchRequest = buildTestBatch(fullBatch);
      const fullRes = await client.api.v2.ingest.batch.$post(
        { json: fullBatchRequest },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(fullRes.status, 200);
      const fullAck = await fullRes.json();
      assert.equal(fullAck.unconfirmed.length, 0);
      assert.equal(fullAck.conflicts.length, 0);
      assert.equal(fullAck.ackedBlobs.length, fullBatchRequest.blobs.length);
      assert.equal(fullAck.acked.length, fullBatchRequest.facts.length);

      // 3. Lost-ack retry: exact same batch is idempotent and yields 200 with zero duplicates.
      const retryRes = await client.api.v2.ingest.batch.$post(
        { json: fullBatchRequest },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(retryRes.status, 200);
      const retryAck = await retryRes.json();
      assert.equal(retryAck.conflicts.length, 0);

      // 4. Immutable conflict (409): trying to overwrite confirmed delta `ent_d1` keeps original.
      const deltaOverwriteAttempt = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  ...fullBatch.transcriptEntries![2]!.entry,
                  summary: "overwritten delta",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(deltaOverwriteAttempt.status, 409);
      if (deltaOverwriteAttempt.status === 409) {
        const conflictAck = await deltaOverwriteAttempt.json();
        assert.equal(conflictAck.conflicts.length, 1);
        assert.equal(conflictAck.conflicts[0]?.factType, "transcript_entry");
        assert.equal(
          conflictAck.conflicts[0]?.reason,
          "OBJECT_INVARIANT_CONFLICT",
        );
      }

      // 5. Late final entry referencing already-stored `singleDeltaHash` without re-sending blob.
      const lateFinalRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  replacesEquivalentEntryIds: ["ent_delta_1"],
                  byteLength: singleDeltaBuf.byteLength,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(lateFinalRes.status, 200);

      // 6. Readback verification with READ_TOKEN (slim details + on-demand drill-down endpoints).
      const sessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionRes.status, 200);
      if (sessionRes.status === 200) {
        const rawDetail = (await sessionRes.json()) as Record<string, unknown>;
        const detail = hubSessionDetailResponseSchema.parse(rawDetail);
        // Closed session with failed Turn 2 must derive summaryStatus = "closed", while Turn 2 stays "failed".
        assert.equal(detail.session.summaryStatus, "closed");
        assert.equal(detail.nodeLastHeartbeatAt, t3);
        assert.equal(detail.turnsCount, 2);
        assert.equal(detail.latestTurn?.turnId, "trn_m2");
        assert.equal(detail.latestTurn?.status, "failed");
        assert.equal(detail.toolCallsCount, 2);
        assert.equal(detail.transcriptEntriesCount, 8);
        assert.equal(detail.transcriptGapsCount, 1);
        assert.equal(detail.milestonesCount, 2);
        assert.equal(detail.usageLedgerCount, 1);
        for (const forbiddenKey of [
          "turns",
          "toolCalls",
          "transcriptEntries",
          "transcriptEntriesTotalCount",
          "nextTranscriptCursor",
          "milestones",
          "usageLedger",
        ]) {
          assert.equal(forbiddenKey in rawDetail, false);
        }
      }

      const sessionTurnsRes = await client.api.v2.sessions[
        ":sessionId"
      ].turns.$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionTurnsRes.status, 200);
      if (sessionTurnsRes.status === 200) {
        const turnsPage = turnsPageResponseSchema.parse(
          await sessionTurnsRes.json(),
        );
        assert.equal(turnsPage.items[0]?.status, "completed");
        assert.equal(turnsPage.items[1]?.status, "failed");
      }

      const sessionToolsRes = await client.api.v2.sessions[
        ":sessionId"
      ].tools.$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionToolsRes.status, 200);
      if (sessionToolsRes.status === 200) {
        const toolsPage = toolsPageResponseSchema.parse(
          await sessionToolsRes.json(),
        );
        const childToolCall = toolsPage.items.find(
          (tc) => tc.toolCallId === "tc_child",
        );
        assert.equal(childToolCall?.parentToolCallId, "tc_parent");
      }

      const sessionLedgerRes = await client.api.v2.sessions[
        ":sessionId"
      ].ledger.$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionLedgerRes.status, 200);
      if (sessionLedgerRes.status === 200) {
        const ledgerPage = ledgerPageResponseSchema.parse(
          await sessionLedgerRes.json(),
        );
        assert.equal(
          ledgerPage.items[0]?.cost?.source,
          "harness_reported_actual",
        );
      }

      const sessionMilestonesRes = await client.api.v2.sessions[
        ":sessionId"
      ].milestones.$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionMilestonesRes.status, 200);
      if (sessionMilestonesRes.status === 200) {
        const milResp = hubMilestonesListResponseSchema.parse(
          await sessionMilestonesRes.json(),
        );
        assert.equal(milResp.milestones.length, 2);
      }

      const sessionTranscriptRes = await client.api.v2.sessions[
        ":sessionId"
      ].transcript.$get(
        { param: { sessionId: "ses_multi_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionTranscriptRes.status, 200);
      if (sessionTranscriptRes.status === 200) {
        const txPage = transcriptPageResponseSchema.parse(
          await sessionTranscriptRes.json(),
        );
        assert.deepStrictEqual(
          txPage.items.map((entry) => entry.sequence),
          [1, 2, 3, 4, 5, 6, 7, 8],
        );
        const finalIndex = txPage.items.find(
          (entry) => entry.entryId === "ent_s_final",
        );
        assert.deepStrictEqual(finalIndex?.replacesEquivalentEntryIds, [
          "ent_delta_1",
        ]);
      }

      // Querying session detail with legacy ?cursor=...&limit=... ignores slicing and returns slim overview only.
      const legacyQueryRes = await fetch(
        `${hub.baseUrl}/api/v2/sessions/ses_multi_1?cursor=3&limit=2`,
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(legacyQueryRes.status, 200);
      const legacyQueryBody = (await legacyQueryRes.json()) as Record<
        string,
        unknown
      >;
      assert.equal("transcriptEntries" in legacyQueryBody, false);
      assert.equal("nextTranscriptCursor" in legacyQueryBody, false);

      const turn2Res = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_m2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turn2Res.status, 200);
      if (turn2Res.status === 200) {
        const rawTurn2 = (await turn2Res.json()) as Record<string, unknown>;
        const turn2Detail = hubTurnDetailResponseSchema.parse(rawTurn2);
        assert.equal(turn2Detail.sessionContext.sessionId, "ses_multi_1");
        assert.equal(turn2Detail.sessionContext.lifecycle, "closed");
        assert.equal("session" in rawTurn2, false);
        assert.equal(
          "summaryStatus" in
            (rawTurn2.sessionContext as Record<string, unknown>),
          false,
        );
        assert.equal(turn2Detail.turn.status, "failed");
        assert.equal(turn2Detail.turn.error?.code, "rate_limited");
        assert.equal(turn2Detail.turn.hasTranscriptGap, true);
        assert.equal(turn2Detail.transcriptGapsCount, 1);
        assert.equal(turn2Detail.milestonesCount, 1);
      }

      // Immutable conflicts on usageLedger and terminal turn preserve original records.
      const ledgerConflictRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-prod-1",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: sha256Hex("trn_m1_conflict_failed"),
                turn: {
                  ...fullBatch.turns![0]!.turn,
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
                  ...fullBatch.usageLedger![0]!.entry,
                  cost: {
                    rawAmount: 999,
                    currency: "USD",
                    source: "harness_reported_estimate",
                  },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(ledgerConflictRes.status, 409);
      if (ledgerConflictRes.status === 409) {
        const body = await ledgerConflictRes.json();
        assert.equal(body.conflicts.length, 2);
      }

      const turn1VerifyRes = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_m1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turn1VerifyRes.status, 200);
      if (turn1VerifyRes.status === 200) {
        const turn1Detail = await turn1VerifyRes.json();
        assert.equal(turn1Detail.turn.status, "completed");
        assert.equal(turn1Detail.usageLedgerCount, 1);
      }
      const turn1LedgerRes = await client.api.v2.turns[":turnId"].ledger.$get(
        { param: { turnId: "trn_m1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turn1LedgerRes.status, 200);
      if (turn1LedgerRes.status === 200) {
        const turn1Ledger = ledgerPageResponseSchema.parse(
          await turn1LedgerRes.json(),
        );
        assert.equal(turn1Ledger.items[0]?.cost?.rawAmount, 0.0025);
        assert.equal(
          turn1Ledger.items[0]?.cost?.source,
          "harness_reported_actual",
        );
      }

      // Transcript record with extra unknown fields vs without extra fields.
      const extraEntryRes = await client.api.v2["transcript-entries"][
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

      const plainEntryRes = await client.api.v2["transcript-entries"][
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

      // Late final record still returns full text while ent_delta_1 stays intact.
      const lateFinalRead = await client.api.v2["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_s_final" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(lateFinalRead.status, 200);
      if (lateFinalRead.status === 200) {
        const rec = await lateFinalRead.json();
        assert.equal(rec.contentText, singleDeltaText);
        assert.deepStrictEqual(rec.replacesEquivalentEntryIds, ["ent_delta_1"]);
      }

      // Binary attachment exact byte + X-Content-Sha256 verification; external_reference returns 422.
      const attRes = await client.api.v2.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_inline_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(attRes.status, 200);
      assert.equal(attRes.headers.get("x-content-sha256"), attHash);
      const downloadedBytes = Buffer.from(await attRes.arrayBuffer());
      assert.equal(Buffer.compare(downloadedBytes, attBytes), 0);

      const extAttRes = await client.api.v2.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_ext_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(extAttRes.status, 422);

      // Node readback verifies multi-provider catalog & scoped quota isolation.
      const nodeRes = await client.api.v2.nodes[":nodeId"].$get(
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
      const diagRes = await client.api.v2.diagnostics.$get(undefined, {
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
      const firstBatch = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  replyDeliveryStatus: "delivered",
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
                  replyDeliveryStatus: "pending",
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(firstBatch.status, 200);

      // 2. Older out-of-order batch arrives -> must NOT regress turn, session, heartbeat, diagnostics, catalog, or quota!
      const staleBatch = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  replyDeliveryStatus: "pending",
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(staleBatch.status, 200);

      const afterStaleTurn = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_r1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(afterStaleTurn.status, 200);
      if (afterStaleTurn.status === 200) {
        const turnDetail = await afterStaleTurn.json();
        assert.equal(turnDetail.turn.status, "completed");
        assert.equal(turnDetail.turn.resultText, "final completed result");
        assert.equal(turnDetail.sessionContext.lifecycle, "open");
        assert.equal("summaryStatus" in turnDetail.sessionContext, false);
      }
      const afterStaleSession = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_r1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(afterStaleSession.status, 200);
      if (afterStaleSession.status === 200) {
        const sesDetail = await afterStaleSession.json();
        assert.equal(sesDetail.session.summaryStatus, "idle");
      }

      const afterStaleNode = await client.api.v2.nodes[":nodeId"].$get(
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
      const unknownUpdateRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  replyDeliveryStatus: "pending",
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(unknownUpdateRes.status, 200);

      const staleStoppingRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
                  replyDeliveryStatus: "pending",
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(staleStoppingRes.status, 200);

      const offlineTurnRes = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_r2_offline" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(offlineTurnRes.status, 200);
      if (offlineTurnRes.status === 200) {
        const offlineTurn = await offlineTurnRes.json();
        assert.equal(offlineTurn.turn.status, "unknown");
        assert.equal(offlineTurn.sessionContext.lifecycle, "open");
      }
      const offlineSessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_r2_offline" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(offlineSessionRes.status, 200);
      if (offlineSessionRes.status === 200) {
        const offlineSession = await offlineSessionRes.json();
        assert.equal(offlineSession.session.summaryStatus, "unknown");
      }

      // 4. Node rebuilt with same nodeId reports empty catalog & empty sessions -> archived history survives!
      const rebuildBatch = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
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
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(rebuildBatch.status, 200);

      const rebuiltNodeRes = await client.api.v2.nodes[":nodeId"].$get(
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

  void it(
    "guards same-timestamp session turnStatusRank, allows active observedTarget rerouting, isolates 409 conflicts per fact, and rejects invalid createHubApp tokens",
    { timeout: 30_000 },
    async (t) => {
      const { dir, dbPath } = (() => {
        const tmp = mkdtempSync(path.join(tmpdir(), "star-api-guard-"));
        return { dir: tmp, dbPath: path.join(tmp, "hub.sqlite") };
      })();
      const tokenCheckStorage = new HubStorage({ dbPath });
      try {
        assert.throws(
          () =>
            createHubApp({
              storage: tokenCheckStorage,
              ingestToken: "   ",
              readToken: READ_TOKEN,
            }),
          /ingestToken/i,
        );
        assert.throws(
          () =>
            createHubApp({
              storage: tokenCheckStorage,
              ingestToken: INGEST_TOKEN,
              readToken: "",
            }),
          /readToken/i,
        );
        assert.throws(
          () =>
            createHubApp({
              storage: tokenCheckStorage,
              ingestToken: "same-token",
              readToken: "same-token",
            }),
          /distinct/i,
        );
      } finally {
        tokenCheckStorage.close();
        rmSync(dir, { recursive: true, force: true });
      }

      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T07:00:00.000Z";
      const t1 = "2026-12-13T07:01:00.000Z";
      const t2 = "2026-12-13T07:02:00.000Z";
      const requestedTarget = {
        harness: "codex",
        model: "gpt-5-codex",
        effort: "high",
      };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws-reroute",
        effectiveCwd: "/tmp/ws-reroute",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // 1. Same updatedAt & turnCount out-of-order: unknown arrives first, running arrives second (hub_turns absent).
      const unknownFirstRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_unknown_first",
                session: {
                  sessionId: "ses_same_ts",
                  nodeId: "node-order",
                  lifecycle: "open",
                  summaryStatus: "unknown",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_pending_arrival",
                  latestTurnStatus: "unknown",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(unknownFirstRes.status, 200);

      const runningLateSameTsRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_running_late",
                session: {
                  sessionId: "ses_same_ts",
                  nodeId: "node-order",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_pending_arrival",
                  latestTurnStatus: "running",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(runningLateSameTsRes.status, 200);

      const sameTsSessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_same_ts" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sameTsSessionRes.status, 200);
      if (sameTsSessionRes.status === 200) {
        const detail = await sameTsSessionRes.json();
        assert.equal(detail.session.summaryStatus, "unknown");
        assert.equal(detail.session.latestTurnStatus, "unknown");
        assert.equal(detail.session.nativeContextRecoverable, true);
      }

      // 2. Active running turn accepts model/rerouted observedTarget evolution (200) and updates readback.
      const turnStartRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_reroute_1",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex",
                    effort: "high",
                    nativeSessionId: "thr_reroute",
                  },
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "running",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: "h_trn_reroute_initial",
                turn: {
                  turnId: "trn_reroute_1",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex",
                    effort: "high",
                    nativeSessionId: "thr_reroute",
                  },
                  promptText: "Start task",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t0,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(turnStartRes.status, 200);

      const reroutedRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_reroute_updated",
                turn: {
                  turnId: "trn_reroute_1",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  promptText: "Start task",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t0,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(reroutedRes.status, 200);

      const reroutedTurnRead = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_reroute_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(reroutedTurnRead.status, 200);
      if (reroutedTurnRead.status === 200) {
        const turnDetail = await reroutedTurnRead.json();
        assert.equal(turnDetail.turn.observedTarget?.model, "gpt-5-codex-mini");
        assert.equal(turnDetail.turn.observedTarget?.effort, "medium");
        assert.equal(turnDetail.turn.requestedTarget.model, "gpt-5-codex");
      }

      // 3. Forged factHash tampering on immutable entry returns 409, while incremental merge + full-row replay returns 200.
      const entInitRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_reroute_done_delta",
                turn: {
                  turnId: "trn_reroute_1",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget,
                  effortSelection: "explicit",
                  resultText: "Rerouted completion",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: "forged-same-hash",
                entry: {
                  entryId: "ent_forged_1",
                  sessionId: "ses_reroute",
                  sequence: 1,
                  turnId: "trn_reroute_1",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "Start task",
                  byteLength: 10,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(entInitRes.status, 200);

      // Full-row terminal replay with different factHash succeeds idempotently.
      const fullTurnReplayRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_reroute_full_row_hash",
                turn: {
                  turnId: "trn_reroute_1",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  promptText: "Start task",
                  resultText: "Rerouted completion",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(fullTurnReplayRes.status, 200);

      // 4. Mixed batch with 409 conflict isolates conflicting facts per SAVEPOINT while persisting valid siblings.
      const mixedConflictBatch = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t2,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_new_uncommitted",
                session: {
                  sessionId: "ses_uncommitted_new",
                  nodeId: "node-order",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t2,
                  updatedAt: t2,
                },
              },
              {
                factHash: "h_ses_conflict_harness",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: {
                    harness: "opencode",
                    model: "other/model",
                  },
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 2,
                  createdAt: t0,
                  updatedAt: t2,
                },
              },
            ],
            turns: [
              {
                factHash: "h_trn_polluted",
                turn: {
                  turnId: "trn_polluted",
                  sessionId: "ses_reroute",
                  turnSeq: 2,
                  status: "running",
                  requestedTarget: {
                    harness: "opencode",
                    model: "other/model",
                  },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t2,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: "forged-same-hash",
                entry: {
                  entryId: "ent_forged_1",
                  sessionId: "ses_reroute",
                  sequence: 1,
                  turnId: "trn_reroute_1",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "TAMPERED TASK",
                  byteLength: 13,
                  completeness: "missing_gap",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(mixedConflictBatch.status, 409);
      if (mixedConflictBatch.status === 409) {
        const body = await mixedConflictBatch.json();
        assert.deepStrictEqual(
          body.acked.map((a) => ({
            factType: a.factType,
            disposition: a.disposition,
          })),
          [
            { factType: "session_state", disposition: "stored" },
            { factType: "turn_observation", disposition: "stored" },
          ],
        );
        assert.deepStrictEqual(body.unconfirmed, []);
        assert.equal(body.conflicts.length, 2);
      }

      // Verify valid siblings committed while conflicting session & entry remained untouched.
      const nodeOrderRes = await client.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId: "node-order" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(nodeOrderRes.status, 200);
      if (nodeOrderRes.status === 200) {
        const nodeDetail = await nodeOrderRes.json();
        assert.equal(nodeDetail.lastHeartbeatAt, t2);
        assert.equal(nodeDetail.sessionsCount, 3);
      }

      const uncommittedSessionRes = await client.api.v2.sessions[
        ":sessionId"
      ].$get(
        { param: { sessionId: "ses_uncommitted_new" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(uncommittedSessionRes.status, 200);

      const pollutedTurnRes = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_polluted" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(pollutedTurnRes.status, 200);

      const rerouteSessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_reroute" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(rerouteSessionRes.status, 200);
      if (rerouteSessionRes.status === 200) {
        const detail = await rerouteSessionRes.json();
        assert.equal(detail.turnsCount, 2);
        assert.equal(detail.session.executionTarget.harness, "codex");
      }

      const originalEntryRes = await client.api.v2["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_forged_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(originalEntryRes.status, 200);
      if (originalEntryRes.status === 200) {
        const rec = await originalEntryRes.json();
        assert.equal(rec.contentText, "Start task");
      }

      // 5. Same-timestamp forward progression (running -> stopping -> unknown) and late stopping guard.
      const t3 = "2026-12-13T07:03:00.000Z";
      const t4 = "2026-12-13T07:04:00.000Z";
      for (const step of [
        {
          factHash: "h_fwd_running",
          status: "running" as const,
          recoverable: false,
        },
        {
          factHash: "h_fwd_stopping",
          status: "stopping" as const,
          recoverable: false,
        },
        {
          factHash: "h_fwd_unknown",
          status: "unknown" as const,
          recoverable: true,
        },
        {
          factHash: "h_fwd_late_stopping",
          status: "stopping" as const,
          recoverable: false,
        },
      ]) {
        const stepRes = await client.api.v2.ingest.batch.$post(
          {
            json: buildTestBatch({
              nodeId: "node-order",
              sentAt: t1,
              blobs: [],
              attachments: [],
              sessions: [
                {
                  factHash: step.factHash,
                  session: {
                    sessionId: "ses_same_ts_fwd",
                    nodeId: "node-order",
                    lifecycle: "open",
                    summaryStatus: step.status,
                    executionTarget: requestedTarget,
                    effortSelection: "explicit",
                    workspace,
                    archiveMode: "hub",
                    nativeContextRecoverable: step.recoverable,
                    turnCount: 1,
                    latestTurnId: "trn_fwd_1",
                    latestTurnStatus: step.status,
                    createdAt: t0,
                    updatedAt: t0,
                  },
                },
              ],
              turns: [],
              transcriptEntries: [],
              toolCalls: [],
              milestones: [],
              usageLedger: [],
              quotaSnapshots: [],
            }),
          },
          { headers: makeAuthHeaders(INGEST_TOKEN) },
        );
        assert.equal(stepRes.status, 200);
      }

      const fwdSessionRead = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_same_ts_fwd" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(fwdSessionRead.status, 200);
      if (fwdSessionRead.status === 200) {
        const detail = await fwdSessionRead.json();
        assert.equal(detail.session.summaryStatus, "unknown");
        assert.equal(detail.session.nativeContextRecoverable, true);
      }

      // 6. Active requestedTarget mutation -> 409; post-terminal observedTarget & tampered terminal resultText (forged factHash) -> 409; dup turnSeq -> 409.
      const activeReqMutRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_active_init",
                turn: {
                  turnId: "trn_active_guard",
                  sessionId: "ses_same_ts_fwd",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget,
                  effortSelection: "explicit",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(activeReqMutRes.status, 200);

      const badReqTargetRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_active_tampered_req",
                turn: {
                  turnId: "trn_active_guard",
                  sessionId: "ses_same_ts_fwd",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: { harness: "codex", model: "gpt-5.4" },
                  effortSelection: "explicit",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(badReqTargetRes.status, 409);

      const postTerminalObservedTamper = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_reroute_full_row_hash",
                turn: {
                  turnId: "trn_reroute_1",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-tampered-after-close",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  promptText: "Start task",
                  resultText: "TAMPERED completion",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(postTerminalObservedTamper.status, 409);

      const dupSeqHttpRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_trn_dup_seq_http",
                turn: {
                  turnId: "trn_dup_seq_http",
                  sessionId: "ses_reroute",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget,
                  effortSelection: "explicit",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t3,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(dupSeqHttpRes.status, 409);

      // 7. Cross-node child-only batch returns 409 (not 400) and rolls back node-cross-http.
      const crossNodeChildHttpRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-cross-http",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [
              {
                factHash: "h_cross_child_only",
                turn: {
                  turnId: "trn_cross_child_only",
                  sessionId: "ses_reroute",
                  turnSeq: 2,
                  status: "running",
                  requestedTarget,
                  effortSelection: "explicit",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t3,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(crossNodeChildHttpRes.status, 409);

      const crossNodeRead = await client.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId: "node-cross-http" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(crossNodeRead.status, 200);
      if (crossNodeRead.status === 200) {
        assert.equal((await crossNodeRead.json()).sessionsCount, 0);
      }

      // 8. Closed session replay (stale summaryStatus), post-close workspace GC evolution (200), and tampered closed session (409).
      const closeSessionRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_closed_v1",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  workspace: {
                    mode: "worktree",
                    requestedCwd: "/tmp/ws-reroute",
                    effectiveCwd: "/tmp/wt-reroute",
                    repoRoot: "/tmp/ws-reroute",
                    worktreePath: "/tmp/wt-reroute",
                    baseCommit: "aaa111",
                    keepWorktree: true,
                    worktreeRetained: true,
                  },
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t3,
                  closedAt: t3,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      // Note: changing workspace.mode/worktreePath on ses_reroute (which started as inherit) must conflict 409!
      assert.equal(closeSessionRes.status, 409);

      const closeValidRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_closed_valid_v1",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t3,
                  closedAt: t3,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(closeValidRes.status, 200);

      const replayClosedDiffHash = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t3,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_closed_replay_diff_hash",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "closed",
                  summaryStatus: "idle",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t3,
                  closedAt: t3,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(replayClosedDiffHash.status, 200);

      const postCloseGcUpdate = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t4,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_closed_gc_update",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  observedTarget: {
                    harnessVersion: "0.177.0",
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "medium",
                    nativeSessionId: "thr_reroute",
                  },
                  workspace: {
                    ...workspace,
                    worktreeRetained: false,
                    reclamation: {
                      reclaimedAt: t4,
                      commitHash: "gc-final-sha",
                      preservedGitRef: "refs/star/sessions/ses_reroute",
                    },
                  },
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t4,
                  closedAt: t3,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(postCloseGcUpdate.status, 200);

      const afterGcSessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_reroute" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(afterGcSessionRes.status, 200);
      if (afterGcSessionRes.status === 200) {
        const detail = await afterGcSessionRes.json();
        assert.equal(detail.session.workspace.worktreeRetained, false);
        assert.deepStrictEqual(detail.session.workspace.reclamation, {
          reclaimedAt: t4,
          commitHash: "gc-final-sha",
          preservedGitRef: "refs/star/sessions/ses_reroute",
        });
        assert.equal("headCommit" in detail.session.workspace, false);
        assert.equal("dirty" in detail.session.workspace, false);
        assert.equal(detail.session.summaryStatus, "closed");
      }

      const tamperedClosedRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-order",
            sentAt: t4,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_ses_closed_gc_update",
                session: {
                  sessionId: "ses_reroute",
                  nodeId: "node-order",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: requestedTarget,
                  effortSelection: "explicit",
                  workspace: {
                    ...workspace,
                    worktreeRetained: false,
                    reclamation: {
                      reclaimedAt: t4,
                      commitHash: "gc-final-sha",
                      preservedGitRef: "refs/star/sessions/ses_reroute",
                    },
                  },
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_reroute_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t4,
                  closedAt: t3,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(tamperedClosedRes.status, 409);
    },
  );

  void it(
    "serves paginated nodes, lossless multi-slash models, gap-aware derived sessions without bodies, and filtered streaming JSONL export",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T08:00:00.000Z";
      const t1 = "2026-12-13T08:01:00.000Z";
      const t2 = "2026-12-13T08:02:00.000Z";
      const t3 = "2026-12-13T08:03:00.000Z";
      const t4 = "2026-12-13T08:04:00.000Z";
      const t5 = "2026-12-13T08:05:00.000Z";

      const multiSlashModel = "vendor/same/id+v #1";
      const largeBody = "LARGE-BODY-SHOULD-NOT-APPEAR-IN-LIST-".repeat(250);
      const largeBuf = Buffer.from(largeBody, "utf8");
      const largeHash = sha256Hex(largeBuf);

      const thoughtText = "Reasoning text for turn 1";
      const thoughtBuf = Buffer.from(thoughtText, "utf8");
      const thoughtHash = sha256Hex(thoughtBuf);

      const attBytes = Buffer.from("ATTACHMENT-BYTES-\u0000\u00ff", "binary");
      const attHash = sha256Hex(attBytes);

      // Auth check on new endpoints: missing -> 401, ingest token -> 403, invalid query -> 400.
      for (const routePath of [
        "/api/v2/nodes",
        "/api/v2/models",
        "/api/v2/sessions",
        "/api/v2/execution-events",
        "/api/v2/export/execution",
      ]) {
        const unauth = await fetch(new URL(routePath, hub.baseUrl));
        assert.equal(unauth.status, 401);
        const wrongRole = await fetch(new URL(routePath, hub.baseUrl), {
          headers: makeAuthHeaders(INGEST_TOKEN),
        });
        assert.equal(wrongRole.status, 403);
      }

      const badLimit = await fetch(
        new URL("/api/v2/nodes?limit=0", hub.baseUrl),
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badLimit.status, 400);

      const badCursor = await fetch(
        new URL("/api/v2/sessions?cursor=not-a-valid-cursor", hub.baseUrl),
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badCursor.status, 400);

      const badRange = await fetch(
        new URL(
          `/api/v2/export/execution?from=${encodeURIComponent(t3)}&to=${encodeURIComponent(t1)}`,
          hub.baseUrl,
        ),
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badRange.status, 400);

      // Ingest Node A (codex account-only quota + opencode single-provider quota & dual-provider models).
      const batchA: HubIngestBatchRequest = buildTestBatch({
        nodeId: "node-alpha",
        sentAt: t3,
        blobs: [
          {
            blobHash: largeHash,
            byteLength: largeBuf.byteLength,
            encoding: "base64",
            contentBase64: largeBuf.toString("base64"),
          },
          {
            blobHash: thoughtHash,
            byteLength: thoughtBuf.byteLength,
            encoding: "base64",
            contentBase64: thoughtBuf.toString("base64"),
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
            attachmentId: "att_export_1",
            sessionId: "ses_alpha_1",
            turnId: "trn_alpha_1",
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: "../dir/trace (v1).bin",
            byteLength: attBytes.byteLength,
            sha256: attHash,
            blobHash: attHash,
          },
          {
            attachmentId: "att_export_ext",
            sessionId: "ses_alpha_1",
            turnId: "trn_alpha_2",
            delivery: "external_reference",
            mediaType: "text/plain",
            originalName: "remote.log",
            externalUri: "https://127.0.0.1:9/must-not-fetch.log",
          },
        ],
        sessions: [
          {
            factHash: sha256Hex("ses_alpha_1"),
            session: {
              sessionId: "ses_alpha_1",
              nodeId: "node-alpha",
              lifecycle: "open",
              // Stale summaryStatus; Hub must derive "lost" from latest turn.
              summaryStatus: "running",
              executionTarget: {
                harness: "opencode",
                model: multiSlashModel,
                effort: "high",
              },
              effortSelection: "explicit",
              observedTarget: {
                harnessVersion: "2.4.5",
                provider: "star-one",
                model: multiSlashModel,
                effort: "high",
                nativeSessionId: "oc_alpha_1",
              },
              workspace: {
                mode: "worktree",
                requestedCwd: "/repo",
                effectiveCwd: "/wt/ses_alpha_1",
                worktreePath: "/wt/ses_alpha_1",
                baseCommit: "1111111",
                keepWorktree: true,
                worktreeRetained: true,
              },
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
              nativeContextRecoverable: true,
              turnCount: 2,
              latestTurnId: "trn_alpha_2",
              latestTurnStatus: "lost",
              createdAt: t0,
              updatedAt: t2,
            },
          },
          {
            factHash: sha256Hex("ses_alpha_2"),
            session: {
              sessionId: "ses_alpha_2",
              nodeId: "node-alpha",
              lifecycle: "open",
              summaryStatus: "idle",
              executionTarget: {
                harness: "codex",
                model: "gpt-5-codex",
              },
              effortSelection: "harness_default",
              observedTarget: {
                harnessVersion: "0.177.0",
                model: "gpt-5-codex",
                effort: "medium",
                nativeSessionId: "thr_alpha_2",
              },
              workspace: {
                mode: "inherit",
                requestedCwd: "/repo",
                effectiveCwd: "/repo",
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
              nativeContextRecoverable: true,
              turnCount: 1,
              latestTurnId: "trn_alpha_3",
              latestTurnStatus: "completed",
              createdAt: t1,
              updatedAt: t3,
            },
          },
        ],
        turns: [
          {
            factHash: sha256Hex("trn_alpha_1"),
            turn: {
              turnId: "trn_alpha_1",
              sessionId: "ses_alpha_1",
              turnSeq: 1,
              status: "completed",
              requestedTarget: {
                harness: "opencode",
                model: multiSlashModel,
                effort: "high",
              },
              effortSelection: "explicit",
              observedTarget: {
                harnessVersion: "2.4.5",
                provider: "star-one",
                model: multiSlashModel,
                effort: "high",
                nativeSessionId: "oc_alpha_1",
              },
              promptText: largeBody,
              resultText: largeBody,
              replyDeliveryStatus: "delivered",
              hasTranscriptGap: false,
              startedAt: t0,
              endedAt: t1,
            },
          },
          {
            factHash: sha256Hex("trn_alpha_2"),
            turn: {
              turnId: "trn_alpha_2",
              sessionId: "ses_alpha_1",
              turnSeq: 2,
              status: "lost",
              requestedTarget: {
                harness: "opencode",
                model: multiSlashModel,
                effort: "high",
              },
              effortSelection: "explicit",
              error: {
                code: "process_crashed",
                message: "Worker crashed mid-turn",
              },
              replyDeliveryStatus: "unknown",
              hasTranscriptGap: true,
              startedAt: t1,
              endedAt: t2,
            },
          },
          {
            factHash: sha256Hex("trn_alpha_3"),
            turn: {
              turnId: "trn_alpha_3",
              sessionId: "ses_alpha_2",
              turnSeq: 1,
              status: "completed",
              requestedTarget: {
                harness: "codex",
                model: "gpt-5-codex",
              },
              effortSelection: "harness_default",
              observedTarget: {
                harnessVersion: "0.177.0",
                model: "gpt-5-codex",
                effort: "medium",
              },
              promptText: "Run codex task",
              resultText: "Codex done",
              replyDeliveryStatus: "delivered",
              hasTranscriptGap: false,
              startedAt: t1,
              endedAt: t3,
            },
          },
        ],
        toolCalls: [
          {
            factHash: sha256Hex("tc_a_p"),
            toolCall: {
              toolCallId: "tc_a_p",
              sessionId: "ses_alpha_1",
              turnId: "trn_alpha_1",
              toolName: "run_code",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 80,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("tc_a_c"),
            toolCall: {
              toolCallId: "tc_a_c",
              sessionId: "ses_alpha_1",
              turnId: "trn_alpha_1",
              parentToolCallId: "tc_a_p",
              toolName: "tools.read",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 20,
              completeness: "truncated_by_harness",
            },
          },
        ],
        transcriptEntries: [
          {
            factHash: sha256Hex("ent_a_1"),
            entry: {
              entryId: "ent_a_1",
              sessionId: "ses_alpha_1",
              sequence: 1,
              turnId: "trn_alpha_1",
              observedAt: t0,
              source: "harness",
              harness: "opencode",
              harnessVersion: "2.4.5",
              kind: "thought",
              role: "standalone",
              contentBlobHash: thoughtHash,
              byteLength: thoughtBuf.byteLength,
              completeness: "complete",
              nativePayload: { phase: "reasoning" },
              customTag: "alpha-1",
            },
          },
          {
            factHash: sha256Hex("ent_a_2"),
            entry: {
              entryId: "ent_a_2",
              sessionId: "ses_alpha_1",
              sequence: 2,
              turnId: "trn_alpha_1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              harnessVersion: "2.4.5",
              kind: "assistant_message",
              role: "final",
              contentBlobHash: largeHash,
              byteLength: largeBuf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_a_3"),
            entry: {
              entryId: "ent_a_3",
              sessionId: "ses_alpha_1",
              sequence: 3,
              turnId: "trn_alpha_1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              kind: "attachment",
              role: "standalone",
              contentBlobHash: attHash,
              byteLength: attBytes.byteLength,
              completeness: "complete",
              attachment: {
                attachmentId: "att_export_1",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "../dir/trace (v1).bin",
                byteLength: attBytes.byteLength,
                sha256: attHash,
              },
            },
          },
          {
            factHash: sha256Hex("ent_a_4"),
            entry: {
              entryId: "ent_a_4",
              sessionId: "ses_alpha_1",
              sequence: 4,
              turnId: "trn_alpha_2",
              observedAt: t2,
              source: "star",
              kind: "gap",
              role: "gap",
              byteLength: 0,
              completeness: "missing_gap",
              summary: "Output lost when worker crashed",
            },
          },
          {
            factHash: sha256Hex("ent_a_5"),
            entry: {
              entryId: "ent_a_5",
              sessionId: "ses_alpha_1",
              sequence: 5,
              turnId: "trn_alpha_2",
              observedAt: t2,
              source: "harness",
              harness: "opencode",
              kind: "attachment",
              role: "standalone",
              byteLength: 0,
              completeness: "complete",
              attachment: {
                attachmentId: "att_export_ext",
                delivery: "external_reference",
                mediaType: "text/plain",
                originalName: "remote.log",
                externalUri: "https://127.0.0.1:9/must-not-fetch.log",
              },
            },
          },
          {
            factHash: sha256Hex("ent_a2_1"),
            entry: {
              entryId: "ent_a2_1",
              sessionId: "ses_alpha_2",
              sequence: 1,
              turnId: "trn_alpha_3",
              observedAt: t3,
              source: "harness",
              harness: "codex",
              harnessVersion: "0.177.0",
              kind: "native_other",
              nativeType: "codex.custom_notice",
              nativeItemId: "ni_codex_1",
              role: "standalone",
              byteLength: 0,
              completeness: "unknown",
              nativePayload: { notice: "counts_only", reasoningTokens: 77 },
            },
          },
        ],
        milestones: [],
        usageLedger: [
          {
            factHash: sha256Hex("ldg_a_1"),
            entry: {
              ledgerId: "ldg_a_1",
              nodeId: "node-alpha",
              sessionId: "ses_alpha_1",
              turnId: "trn_alpha_1",
              harness: "opencode",
              harnessVersion: "2.4.5",
              provider: "star-one",
              model: multiSlashModel,
              observedAt: t1,
              tokens: {
                inputTokens: 120,
                outputTokens: 45,
                reasoningOutputTokens: 18,
                totalTokens: 165,
              },
              cost: {
                rawAmount: 0.004,
                currency: "USD",
                source: "harness_reported_actual",
              },
              quotaSnapshotId: "qsn_alpha_oc",
            },
          },
        ],
        quotaSnapshots: [
          {
            snapshotId: "qsn_alpha_codex",
            nodeId: "node-alpha",
            harness: "codex",
            observedAt: t3,
            windows: [
              {
                scope: "account",
                windowKey: "primary_5h",
                windowDurationMins: 300,
                usedPercent: 25,
                remainingPercent: 75,
                resetsAt: t5,
              },
            ],
          },
          {
            snapshotId: "qsn_alpha_oc",
            nodeId: "node-alpha",
            harness: "opencode",
            observedAt: t3,
            rateLimitError: "Provider opencode-go near rolling limit",
            windows: [
              {
                scope: "provider",
                provider: "star-one",
                windowKey: "rolling",
                usedPercent: 40,
                limited: false,
                resetsAt: t5,
              },
            ],
          },
        ],
        catalog: {
          nodeId: "node-alpha",
          observedAt: t3,
          harnesses: [
            {
              harness: "opencode",
              status: "ready",
              version: "2.4.5",
              observedAt: t3,
            },
            {
              harness: "codex",
              status: "ready",
              version: "0.177.0",
              observedAt: t3,
            },
          ],
          models: [
            {
              harness: "opencode",
              model: multiSlashModel,
              provider: "star-one",
              displayName: "same/id+v #1",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
              observedAt: t3,
            },
            {
              harness: "opencode",
              model: "star-two/same/id",
              provider: "star-two",
              displayName: "same/id+v #1",
              supportedEfforts: [],
              enabled: true,
              observedAt: t3,
            },
            {
              harness: "codex",
              model: "gpt-5-codex",
              supportedEfforts: ["medium", "high"],
              enabled: true,
              observedAt: t3,
            },
          ],
        },
        diagnostics: makeDaemonDiagnostics({
          nodeId: "node-alpha",
          observedAt: t3,
          pendingCount: 2,
          gapsCount: 1,
          harnesses: [
            {
              harness: "opencode",
              status: "ready",
              version: "2.4.5",
              observedAt: t3,
            },
            {
              harness: "codex",
              status: "ready",
              version: "0.177.0",
              observedAt: t3,
            },
          ],
        }),
      });

      // Ingest Node Beta and Node Gamma to test node sorting & pagination.
      const makeSimpleNodeBatch = (
        nodeId: string,
        sessionId: string,
        turnId: string,
        entryId: string,
        createdAt: string,
        model: string,
      ): HubIngestBatchRequest =>
        buildTestBatch({
          nodeId,
          sentAt: createdAt,
          blobs: [],
          attachments: [],
          sessions: [
            {
              factHash: sha256Hex(sessionId),
              session: {
                sessionId,
                nodeId,
                lifecycle: "open",
                summaryStatus: "unknown",
                executionTarget: { harness: "mcode", model },
                effortSelection: "harness_default",
                observedTarget: {
                  harnessVersion: "0.8.8",
                  provider: "minimax",
                  model,
                },
                workspace: {
                  mode: "inherit",
                  requestedCwd: "/repo",
                  effectiveCwd: "/repo",
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                archiveMode: "hub",
                nativeContextRecoverable: false,
                turnCount: 1,
                latestTurnId: turnId,
                latestTurnStatus: "unknown",
                createdAt,
                updatedAt: createdAt,
              },
            },
          ],
          turns: [
            {
              factHash: sha256Hex(turnId),
              turn: {
                turnId,
                sessionId,
                turnSeq: 1,
                status: "unknown",
                requestedTarget: { harness: "mcode", model },
                effortSelection: "harness_default",
                replyDeliveryStatus: "pending",
                hasTranscriptGap: false,
                startedAt: createdAt,
              },
            },
          ],
          toolCalls: [],
          transcriptEntries: [
            {
              factHash: sha256Hex(entryId),
              entry: {
                entryId,
                sessionId,
                sequence: 1,
                turnId,
                observedAt: createdAt,
                source: "star",
                kind: "user_prompt",
                role: "standalone",
                contentText: `Prompt on ${nodeId}`,
                byteLength: Buffer.byteLength(`Prompt on ${nodeId}`),
                completeness: "complete",
              },
            },
          ],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [
            {
              snapshotId: `qsn_${nodeId}`,
              nodeId,
              harness: "agy",
              observedAt: createdAt,
              authError: "OAuth expired on node",
              windows: [],
            },
          ],
          catalog: {
            nodeId,
            observedAt: createdAt,
            harnesses: [
              {
                harness: "mcode",
                status: "ready",
                version: "0.8.8",
                observedAt: createdAt,
              },
              {
                harness: "agy",
                status: "auth_failed",
                message: "OAuth expired on node",
                observedAt: createdAt,
              },
            ],
            models: [
              {
                harness: "mcode",
                model,
                provider: "minimax",
                supportedEfforts: [],
                enabled: true,
                observedAt: createdAt,
              },
            ],
          },
        });

      const batchB = makeSimpleNodeBatch(
        "node-beta",
        "ses_beta_1",
        "trn_beta_1",
        "ent_b_1",
        t4,
        "custom/mcode-model",
      );
      const batchC = makeSimpleNodeBatch(
        "node-gamma",
        "ses_gamma_1",
        "trn_gamma_1",
        "ent_c_1",
        t5,
        "custom/mcode-gamma",
      );

      for (const b of [batchA, batchB, batchC]) {
        const res = await client.api.v2.ingest.batch.$post(
          { json: b },
          { headers: makeAuthHeaders(INGEST_TOKEN) },
        );
        assert.equal(res.status, 200);
      }

      // 1. Paginated /api/v2/nodes (stable nodeId ASC sort, quota isolation).
      const nodesPage1 = await client.api.v2.nodes.$get(
        { query: { limit: "2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(nodesPage1.status, 200);
      if (nodesPage1.status !== 200) return;
      const np1 = await nodesPage1.json();
      assert.equal(np1.totalCount, 3);
      assert.deepStrictEqual(
        np1.items.map((n) => n.nodeId),
        ["node-alpha", "node-beta"],
      );
      assert.ok(np1.nextCursor !== undefined);

      const nodesPage2 = await client.api.v2.nodes.$get(
        { query: { cursor: np1.nextCursor, limit: "2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(nodesPage2.status, 200);
      if (nodesPage2.status !== 200) return;
      const np2 = await nodesPage2.json();
      assert.deepStrictEqual(
        np2.items.map((n) => n.nodeId),
        ["node-gamma"],
      );
      assert.equal(np2.nextCursor, undefined);

      const alphaNode = np1.items[0]!;
      assert.equal(alphaNode.quotaSnapshots.length, 2);
      const ocQuota = alphaNode.quotaSnapshots.find(
        (q) => q.harness === "opencode",
      )!;
      assert.equal(ocQuota.windows.length, 1);
      assert.equal(ocQuota.windows[0]?.provider, "star-one");
      // star-two must NOT have a fabricated quota window!
      assert.equal(
        ocQuota.windows.some((w) => w.provider === "star-two"),
        false,
      );
      const codexQuota = alphaNode.quotaSnapshots.find(
        (q) => q.harness === "codex",
      )!;
      assert.equal(codexQuota.windows[0]?.scope, "account");

      // 2. /api/v2/models lossless multi-slash filter, dual-provider separation, and pagination.
      const modelsAll1 = await client.api.v2.models.$get(
        { query: { limit: "3" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(modelsAll1.status, 200);
      if (modelsAll1.status !== 200) return;
      const mp1 = await modelsAll1.json();
      assert.equal(mp1.totalCount, 5);
      assert.equal(mp1.items.length, 3);
      assert.ok(mp1.nextCursor !== undefined);

      const modelsAll2 = await client.api.v2.models.$get(
        { query: { cursor: mp1.nextCursor, limit: "3" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(modelsAll2.status, 200);
      if (modelsAll2.status !== 200) return;
      const mp2 = await modelsAll2.json();
      assert.equal(mp2.items.length, 2);
      assert.equal(mp2.nextCursor, undefined);

      const slashModelRes = await client.api.v2.models.$get(
        { query: { model: multiSlashModel } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(slashModelRes.status, 200);
      if (slashModelRes.status !== 200) return;
      const slashModels = await slashModelRes.json();
      assert.equal(slashModels.totalCount, 1);
      assert.equal(slashModels.items[0]?.model, multiSlashModel);
      assert.equal(slashModels.items[0]?.provider, "star-one");
      assert.deepStrictEqual(slashModels.items[0]?.supportedEfforts, [
        "low",
        "high",
      ]);

      // 3. /api/v2/sessions filtering, pagination, derived summaryStatus, and ZERO large bodies.
      const sessionsPage1 = await client.api.v2.sessions.$get(
        { query: { limit: "2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionsPage1.status, 200);
      if (sessionsPage1.status !== 200) return;
      const sp1 = await sessionsPage1.json();
      const sp1RawText = JSON.stringify(sp1);
      assert.equal(
        sp1RawText.includes("LARGE-BODY-SHOULD-NOT-APPEAR-IN-LIST"),
        false,
      );
      assert.equal(sp1.totalCount, 4);
      assert.equal(sp1.items.length, 2);
      assert.ok(sp1.nextCursor !== undefined);

      const sessionsPage2 = await client.api.v2.sessions.$get(
        { query: { cursor: sp1.nextCursor, limit: "2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sessionsPage2.status, 200);
      if (sessionsPage2.status !== 200) return;
      const sp2 = await sessionsPage2.json();
      assert.equal(sp2.items.length, 2);
      assert.equal(sp2.nextCursor, undefined);

      const paddedCursorRes = await client.api.v2.sessions.$get(
        { query: { cursor: `${sp1.nextCursor}=`, limit: "2" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(paddedCursorRes.status, 400);

      const lostSessionsRes = await client.api.v2.sessions.$get(
        {
          query: {
            nodeId: "node-alpha",
            summaryStatus: "lost",
            harness: "opencode",
            provider: "star-one",
            model: multiSlashModel,
          },
        },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(lostSessionsRes.status, 200);
      if (lostSessionsRes.status !== 200) return;
      const lostSessions = await lostSessionsRes.json();
      assert.equal(lostSessions.totalCount, 1);
      assert.equal(lostSessions.items[0]?.sessionId, "ses_alpha_1");
      assert.equal(lostSessions.items[0]?.summaryStatus, "lost");
      assert.equal(lostSessions.items[0]?.transcriptGapsCount, 1);

      // 4. Streaming /api/v2/export/execution with deterministic order and filters.
      const exportAllRes = await client.api.v2.export.execution.$get(
        { query: { nodeId: "node-alpha" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(exportAllRes.status, 200);
      assert.match(
        exportAllRes.headers.get("content-type") ?? "",
        /application\/x-ndjson/u,
      );
      const ndjsonText = await exportAllRes.text();
      const lines = ndjsonText.trim().split("\n").filter(Boolean);
      const parsedRecords = lines.map((line) => {
        const raw: unknown = JSON.parse(line);
        return archiveExportRecordSchema.parse(raw);
      });
      const txRecords = parsedRecords
        .filter((r) => r.recordType === "transcript_entry")
        .toSorted(
          (left, right) =>
            left.sessionId.localeCompare(right.sessionId) ||
            left.sequence - right.sequence,
        );
      assert.equal(txRecords.length, 6);
      assert.deepStrictEqual(
        txRecords.map((r) => `${r.sessionId}:${String(r.sequence)}`),
        [
          "ses_alpha_1:1",
          "ses_alpha_1:2",
          "ses_alpha_1:3",
          "ses_alpha_1:4",
          "ses_alpha_1:5",
          "ses_alpha_2:1",
        ],
      );
      assert.equal(txRecords[0]?.contentText, thoughtText);
      assert.equal("usageLedger" in txRecords[0]!, false);
      assert.equal(txRecords[0]?.customTag, "alpha-1");
      assert.equal(
        parsedRecords.filter((r) => r.recordType === "usage_ledger").length,
        1,
      );
      assert.equal(
        txRecords[2]?.attachment?.relativeExportPath,
        buildSafeAttachmentExportPath("att_export_1", "../dir/trace (v1).bin"),
      );
      assert.equal(txRecords[3]?.kind, "gap");
      const alphaTurn = parsedRecords.find(
        (r) => r.recordType === "turn" && r.turnId === txRecords[3]?.turnId,
      );
      assert.equal(
        alphaTurn?.recordType === "turn" ? alphaTurn.status : undefined,
        "lost",
      );
      assert.equal(txRecords[4]?.attachment?.delivery, "external_reference");
      assert.equal(txRecords[4]?.attachment?.relativeExportPath, undefined);
      assert.equal(txRecords[5]?.nativeType, "codex.custom_notice");

      // Time-window + session filter on export.
      const exportWindowRes = await client.api.v2.export.execution.$get(
        {
          query: {
            sessionId: "ses_alpha_1",
            from: t2,
            to: t2,
          },
        },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(exportWindowRes.status, 200);
      const winLines = (await exportWindowRes.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const raw: unknown = JSON.parse(line);
          return archiveExportRecordSchema.parse(raw);
        });
      const winTx = winLines
        .filter((r) => r.recordType === "transcript_entry")
        .toSorted((left, right) => left.sequence - right.sequence);
      assert.deepStrictEqual(
        winTx.map((r) => r.entryId),
        ["ent_a_4", "ent_a_5"],
      );
    },
  );

  void it(
    "normalizes colliding, transcript-overwriting, leading-dot, and long-prefix inline attachment export paths into unique attachments/* paths",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T09:00:00.000Z";
      const longPrefix = "a".repeat(82);
      const cases = [
        {
          sessionId: "ses_att_1",
          turnId: "trn_att_1",
          entryId: "ent_att_1",
          attachmentId: ".att_dup",
          originalName: "report.png",
          relativeExportPath: "transcript.jsonl",
          payload: "payload-dot-1",
        },
        {
          sessionId: "ses_att_2",
          turnId: "trn_att_2",
          entryId: "ent_att_2",
          attachmentId: "..att_dup",
          originalName: "report.png",
          relativeExportPath: "attachments/report.png",
          payload: "payload-dot-2",
        },
        {
          sessionId: "ses_att_3",
          turnId: "trn_att_3",
          entryId: "ent_att_3",
          attachmentId: `${longPrefix}_1`,
          originalName: "report.png",
          relativeExportPath: "attachments/report.png",
          payload: "payload-long-1",
        },
        {
          sessionId: "ses_att_4",
          turnId: "trn_att_4",
          entryId: "ent_att_4",
          attachmentId: `${longPrefix}_2`,
          originalName: "report.png",
          relativeExportPath: "attachments/foo/bar.bin",
          payload: "payload-long-2",
        },
      ] as const;

      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws",
        effectiveCwd: "/tmp/ws",
        keepWorktree: false,
        worktreeRetained: false,
      };
      const target = { harness: "codex", model: "gpt-5-codex" };

      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-att",
            sentAt: t0,
            blobs: cases.map((c) => {
              const buf = Buffer.from(c.payload, "utf8");
              return {
                blobHash: sha256Hex(buf),
                byteLength: buf.byteLength,
                encoding: "base64" as const,
                contentBase64: buf.toString("base64"),
              };
            }),
            attachments: cases.map((c) => {
              const buf = Buffer.from(c.payload, "utf8");
              const sha = sha256Hex(buf);
              return {
                attachmentId: c.attachmentId,
                sessionId: c.sessionId,
                turnId: c.turnId,
                delivery: "inline_bytes" as const,
                mediaType: "application/octet-stream",
                originalName: c.originalName,
                byteLength: buf.byteLength,
                sha256: sha,
                blobHash: sha,
                relativeExportPath: c.relativeExportPath,
              };
            }),
            sessions: cases.map((c) => ({
              factHash: sha256Hex(c.sessionId),
              session: {
                sessionId: c.sessionId,
                nodeId: "node-att",
                lifecycle: "open" as const,
                summaryStatus: "idle" as const,
                executionTarget: target,
                effortSelection: "harness_default" as const,
                workspace,
                archiveMode: "hub" as const,
                nativeContextRecoverable: true,
                turnCount: 1,
                latestTurnId: c.turnId,
                latestTurnStatus: "completed" as const,
                createdAt: t0,
                updatedAt: t0,
              },
            })),
            turns: cases.map((c) => ({
              factHash: sha256Hex(c.turnId),
              turn: {
                turnId: c.turnId,
                sessionId: c.sessionId,
                turnSeq: 1,
                status: "completed" as const,
                requestedTarget: target,
                effortSelection: "harness_default" as const,
                replyDeliveryStatus: "no_reply_body" as const,
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t0,
              },
            })),
            transcriptEntries: cases.map((c) => {
              const buf = Buffer.from(c.payload, "utf8");
              return {
                factHash: sha256Hex(c.entryId),
                entry: {
                  entryId: c.entryId,
                  sessionId: c.sessionId,
                  sequence: 1,
                  turnId: c.turnId,
                  observedAt: t0,
                  source: "harness" as const,
                  harness: "codex",
                  kind: "attachment" as const,
                  role: "standalone" as const,
                  contentBlobHash: sha256Hex(buf),
                  byteLength: buf.byteLength,
                  completeness: "complete" as const,
                  attachment: {
                    attachmentId: c.attachmentId,
                    delivery: "inline_bytes" as const,
                    originalName: c.originalName,
                    byteLength: buf.byteLength,
                    sha256: sha256Hex(buf),
                    relativeExportPath: c.relativeExportPath,
                  },
                },
              };
            }),
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(ingestRes.status, 200);

      const exportRes = await client.api.v2.export.execution.$get(
        { query: { nodeId: "node-att" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(exportRes.status, 200);
      const exported = (await exportRes.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
        .filter((r) => r.recordType === "transcript_entry");
      assert.equal(exported.length, 4);

      const relPaths = new Set<string>();
      for (const rec of exported) {
        const rel = rec.attachment?.relativeExportPath;
        assert.ok(rel !== undefined);
        assert.equal(isSafeRelativeExportPath(rel), true, `Unsafe rel: ${rel}`);
        assert.notEqual(rel, "transcript.jsonl");
        assert.equal(
          rel,
          buildSafeAttachmentExportPath(
            rec.attachment!.attachmentId,
            rec.attachment!.originalName,
          ),
        );
        relPaths.add(rel);
      }
      assert.equal(relPaths.size, 4);
    },
  );

  void it(
    "preserves newer session turn summaries under out-of-order batches and aligns cross-timezone / mixed-format ISO sorting with pagination cursors",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startTempHubServer();
      t.after(async () => {
        await hub.close();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T10:00:00.000Z";
      const t1 = "2026-12-13T10:01:00.000Z";
      const target = { harness: "codex", model: "gpt-5-codex" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/ws-ooo",
        effectiveCwd: "/tmp/ws-ooo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // 1. Out-of-order session snapshots vs hub_turns:
      // 1a: ses_ooo_newer has turn 1 completed in hub_turns, then receives session snapshot turnCount=2, latestTurnId=trn_ooo_2, status=lost BEFORE trn_ooo_2 arrives.
      // 1b: ses_ooo_same_turn has turn 1 running in hub_turns, then receives session snapshot turnCount=1, latestTurnId=trn_same_1, status=lost.
      // 1c: ses_ooo_seq2_first receives reportedTurnCount=0 initially, then turnSeq=2 arrives before turnSeq=1.
      const batch1 = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-ooo",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_ooo_newer_1"),
                session: {
                  sessionId: "ses_ooo_newer",
                  nodeId: "node-ooo",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_ooo_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                factHash: sha256Hex("ses_ooo_same_1"),
                session: {
                  sessionId: "ses_ooo_same_turn",
                  nodeId: "node-ooo",
                  lifecycle: "open",
                  summaryStatus: "running",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_same_1",
                  latestTurnStatus: "running",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                factHash: sha256Hex("ses_ooo_seq2_init"),
                session: {
                  sessionId: "ses_ooo_seq2_first",
                  nodeId: "node-ooo",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_ooo_1"),
                turn: {
                  turnId: "trn_ooo_1",
                  sessionId: "ses_ooo_newer",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
              {
                factHash: sha256Hex("trn_same_1_run"),
                turn: {
                  turnId: "trn_same_1",
                  sessionId: "ses_ooo_same_turn",
                  turnSeq: 1,
                  status: "running",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "pending",
                  hasTranscriptGap: false,
                  startedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_ooo_1"),
                entry: {
                  entryId: "ent_ooo_1",
                  sessionId: "ses_ooo_newer",
                  sequence: 1,
                  turnId: "trn_ooo_1",
                  observedAt: t0,
                  source: "star",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "hello",
                  byteLength: 5,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(batch1.status, 200);

      const batch2 = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-ooo",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_ooo_newer_2_lost"),
                session: {
                  sessionId: "ses_ooo_newer",
                  nodeId: "node-ooo",
                  lifecycle: "open",
                  summaryStatus: "lost",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 2,
                  latestTurnId: "trn_ooo_2",
                  latestTurnStatus: "lost",
                  createdAt: t0,
                  updatedAt: t1,
                },
              },
              {
                factHash: sha256Hex("ses_ooo_same_2_lost"),
                session: {
                  sessionId: "ses_ooo_same_turn",
                  nodeId: "node-ooo",
                  lifecycle: "open",
                  summaryStatus: "lost",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 1,
                  latestTurnId: "trn_same_1",
                  latestTurnStatus: "lost",
                  createdAt: t0,
                  updatedAt: t1,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_seq2_only"),
                turn: {
                  turnId: "trn_seq2_only",
                  sessionId: "ses_ooo_seq2_first",
                  turnSeq: 2,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t1,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(batch2.status, 200);

      const lostSessionsRes = await client.api.v2.sessions.$get(
        { query: { nodeId: "node-ooo", summaryStatus: "lost" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(lostSessionsRes.status, 200);
      if (lostSessionsRes.status === 200) {
        const lostData = await lostSessionsRes.json();
        assert.deepStrictEqual(
          lostData.items.map((s) => s.sessionId),
          ["ses_ooo_newer", "ses_ooo_same_turn"],
        );
        assert.equal(lostData.items[0]?.turnCount, 2);
        assert.equal(lostData.items[0]?.latestTurnId, "trn_ooo_2");
        assert.equal(lostData.items[0]?.latestTurnStatus, "lost");
        assert.equal(lostData.items[1]?.latestTurnStatus, "lost");
      }

      const seq2SessionRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_ooo_seq2_first" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(seq2SessionRes.status, 200);
      if (seq2SessionRes.status === 200) {
        const seq2Detail = await seq2SessionRes.json();
        assert.equal(seq2Detail.session.turnCount, 2);
        assert.equal(seq2Detail.session.latestTurnId, "trn_seq2_only");
        assert.equal(seq2Detail.session.summaryStatus, "idle");
      }

      const oooExportRes = await client.api.v2.export.execution.$get(
        { query: { sessionId: "ses_ooo_newer" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(oooExportRes.status, 200);
      const oooExported = (await oooExportRes.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
      const oooSession = oooExported.find((r) => r.recordType === "session");
      assert.equal(oooSession?.summaryStatus, "lost");

      // 2. Cross-timezone & mixed-format ISO timestamps sorting + pagination cursor consistency.
      const tzSessions = [
        { id: "ses_tz_oldest", createdAt: "2026-12-13T18:00:00+08:00" }, // 10:00:00.000Z
        { id: "ses_tz_mid_no_ms", createdAt: "2026-12-13T10:30:00Z" }, // 10:30:00.000Z
        { id: "ses_tz_mid_with_ms", createdAt: "2026-12-13T10:30:00.500Z" }, // 10:30:00.500Z
        { id: "ses_tz_tie_plus", createdAt: "2026-12-13T11:00:00+00:00" }, // 11:00:00.000Z
        { id: "ses_tz_tie_minus", createdAt: "2026-12-13T11:00:00-00:00" }, // 11:00:00.000Z
        { id: "ses_tz_tie_ms", createdAt: "2026-12-13T11:00:00.000+00:00" }, // 11:00:00.000Z
      ] as const;

      const tzBatchRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-tz",
            sentAt: "2026-12-13T12:00:00Z",
            blobs: [],
            attachments: [],
            sessions: tzSessions.map((s) => ({
              factHash: sha256Hex(s.id),
              session: {
                sessionId: s.id,
                nodeId: "node-tz",
                lifecycle: "open" as const,
                summaryStatus: "idle" as const,
                executionTarget: target,
                effortSelection: "harness_default" as const,
                workspace,
                archiveMode: "hub" as const,
                nativeContextRecoverable: true,
                turnCount: 1,
                latestTurnId: `trn_${s.id}`,
                latestTurnStatus: "completed" as const,
                createdAt: s.createdAt,
                updatedAt: s.createdAt,
              },
            })),
            turns: [
              {
                factHash: sha256Hex("trn_tz_oldest"),
                turn: {
                  turnId: "trn_ses_tz_oldest",
                  sessionId: "ses_tz_oldest",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-13T18:00:00+08:00",
                  endedAt: "2026-12-13T19:00:00+08:00",
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_tz_out"),
                entry: {
                  entryId: "ent_tz_out",
                  sessionId: "ses_tz_oldest",
                  sequence: 1,
                  turnId: "trn_ses_tz_oldest",
                  observedAt: "2026-12-13T18:00:00+08:00", // 10:00Z (outside window)
                  source: "star",
                  kind: "user_prompt",
                  role: "standalone",
                  contentText: "out-of-window",
                  byteLength: 13,
                  completeness: "complete",
                },
              },
              {
                factHash: sha256Hex("ent_tz_in"),
                entry: {
                  entryId: "ent_tz_in",
                  sessionId: "ses_tz_oldest",
                  sequence: 2,
                  turnId: "trn_ses_tz_oldest",
                  observedAt: "2026-12-13T10:30:00.500Z", // inside window
                  source: "star",
                  kind: "assistant_message",
                  role: "final",
                  contentText: "in-window",
                  byteLength: 9,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [
              {
                factHash: sha256Hex("tc_tz_4"),
                toolCall: {
                  toolCallId: "tc_tz_4",
                  sessionId: "ses_tz_oldest",
                  turnId: "trn_ses_tz_oldest",
                  toolName: "t4",
                  status: "completed",
                  startedAt: "2026-12-13T19:00:00+08:00", // 11:00:00Z
                  completeness: "complete",
                },
              },
              {
                factHash: sha256Hex("tc_tz_1"),
                toolCall: {
                  toolCallId: "tc_tz_1",
                  sessionId: "ses_tz_oldest",
                  turnId: "trn_ses_tz_oldest",
                  toolName: "t1",
                  status: "completed",
                  startedAt: "2026-12-13T18:00:00+08:00", // 10:00:00Z
                  completeness: "complete",
                },
              },
              {
                factHash: sha256Hex("tc_tz_3"),
                toolCall: {
                  toolCallId: "tc_tz_3",
                  sessionId: "ses_tz_oldest",
                  turnId: "trn_ses_tz_oldest",
                  toolName: "t3",
                  status: "completed",
                  startedAt: "2026-12-13T10:30:00.500Z", // 10:30:00.500Z
                  completeness: "complete",
                },
              },
              {
                factHash: sha256Hex("tc_tz_2"),
                toolCall: {
                  toolCallId: "tc_tz_2",
                  sessionId: "ses_tz_oldest",
                  turnId: "trn_ses_tz_oldest",
                  toolName: "t2",
                  status: "completed",
                  startedAt: "2026-12-13T10:30:00Z", // 10:30:00.000Z
                  completeness: "complete",
                },
              },
            ],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(tzBatchRes.status, 200);

      const expectedTzSessionOrder = [
        "ses_tz_tie_ms",
        "ses_tz_tie_minus",
        "ses_tz_tie_plus",
        "ses_tz_mid_with_ms",
        "ses_tz_mid_no_ms",
        "ses_tz_oldest",
      ];

      // Paginate limit=1 across all 6 sessions; must yield exact order with zero skips or duplicates.
      const pagedIds: string[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const pageRes = await client.api.v2.sessions.$get(
          {
            query: {
              nodeId: "node-tz",
              limit: "1",
              ...(cursor !== undefined ? { cursor } : {}),
            },
          },
          { headers: makeAuthHeaders(READ_TOKEN) },
        );
        assert.equal(pageRes.status, 200);
        if (pageRes.status !== 200) break;
        const page = await pageRes.json();
        pagedIds.push(...page.items.map((item) => item.sessionId));
        if (page.nextCursor === undefined) {
          break;
        }
        cursor = page.nextCursor;
      }
      assert.deepStrictEqual(pagedIds, expectedTzSessionOrder);

      // Node detail sessions order must match listSessions order.
      const tzNodeRes = await client.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId: "node-tz" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(tzNodeRes.status, 200);
      if (tzNodeRes.status === 200) {
        const nodeDetail = await tzNodeRes.json();
        assert.deepStrictEqual(
          nodeDetail.sessions.map((s) => s.sessionId),
          expectedTzSessionOrder,
        );
      }

      // Paginated tools endpoint must sort by UTC instant ASC.
      const tzSesToolsRes = await client.api.v2.sessions[
        ":sessionId"
      ].tools.$get(
        { param: { sessionId: "ses_tz_oldest" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(tzSesToolsRes.status, 200);
      if (tzSesToolsRes.status === 200) {
        const toolsPage = await tzSesToolsRes.json();
        assert.deepStrictEqual(
          toolsPage.items.map((tc) => tc.toolCallId),
          ["tc_tz_1", "tc_tz_2", "tc_tz_3", "tc_tz_4"],
        );
      }

      const tzTurnToolsRes = await client.api.v2.turns[":turnId"].tools.$get(
        { param: { turnId: "trn_ses_tz_oldest" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(tzTurnToolsRes.status, 200);
      if (tzTurnToolsRes.status === 200) {
        const toolsPage = await tzTurnToolsRes.json();
        assert.deepStrictEqual(
          toolsPage.items.map((tc) => tc.toolCallId),
          ["tc_tz_1", "tc_tz_2", "tc_tz_3", "tc_tz_4"],
        );
      }

      // Cross-timezone window export filtering.
      const tzExportRes = await client.api.v2.export.execution.$get(
        {
          query: {
            nodeId: "node-tz",
            from: "2026-12-13T18:30:00+08:00",
            to: "2026-12-13T10:30:00.500Z",
          },
        },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(tzExportRes.status, 200);
      const tzExported = (await tzExportRes.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
        .filter((r) => r.recordType === "transcript_entry");
      assert.deepStrictEqual(
        tzExported.map((r) => r.entryId),
        ["ent_tz_in"],
      );
    },
  );

  void it("removes unprefixed GET /diagnostics, enforces read-only auth on GET /api/v2/diagnostics, and preserves turn targetDivergence across ingest/readback/export", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hub-diag-div-"));
    const storage = new HubStorage({
      dbPath: path.join(dir, "hub.sqlite"),
    });
    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    const client = hc<HubApi>("http://hub.local", {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        Promise.resolve(app.request(input, init)),
    });

    try {
      const removedRoot = await app.request("/diagnostics", {
        headers: makeAuthHeaders(READ_TOKEN),
      });
      assert.equal(removedRoot.status, 404);
      assert.equal(
        removedRoot.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      const noAuthV2 = await client.api.v2.diagnostics.$get();
      assert.equal(noAuthV2.status, 401);
      assert.equal(
        noAuthV2.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      const wrongRoleV2 = await client.api.v2.diagnostics.$get(undefined, {
        headers: makeAuthHeaders(INGEST_TOKEN),
      });
      assert.equal(wrongRoleV2.status, 403);
      assert.equal(
        wrongRoleV2.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );

      const okV2 = await client.api.v2.diagnostics.$get(undefined, {
        headers: makeAuthHeaders(READ_TOKEN),
      });
      assert.equal(okV2.status, 200);
      assert.equal(
        okV2.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
      );
      const v2Body = hubDiagnosticsSchema.parse(await okV2.json());
      assert.deepStrictEqual(v2Body.nodes, []);

      const baseTarget = {
        harness: "codex" as const,
        model: "model-requested",
        effort: "high" as const,
      };
      const divergedObserved = {
        harnessVersion: "1.0.0",
        provider: "rerouted",
        model: "model-actual",
        effort: "low" as const,
      };
      const divergence = {
        requested: baseTarget,
        observed: divergedObserved,
        reason: "model_and_effort_changed",
      };
      const ts = "2026-12-13T11:00:00.000Z";
      const sessionObj = {
        sessionId: "ses_div_1",
        nodeId: "node-div",
        lifecycle: "open" as const,
        summaryStatus: "idle" as const,
        executionTarget: baseTarget,
        effortSelection: "explicit" as const,
        observedTarget: divergedObserved,
        workspace: {
          mode: "inherit" as const,
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub" as const,
        archiveHubUrl: "http://hub.local",
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnStatus: "completed" as const,
        createdAt: ts,
        updatedAt: ts,
      };
      const turnObj = {
        turnId: "trn_div_1",
        sessionId: "ses_div_1",
        turnSeq: 1,
        status: "completed" as const,
        requestedTarget: baseTarget,
        effortSelection: "explicit" as const,
        observedTarget: divergedObserved,
        targetDivergence: divergence,
        resultText: "done",
        replyDeliveryStatus: "delivered" as const,
        hasTranscriptGap: false,
        startedAt: ts,
        endedAt: ts,
      };
      const entryObj = {
        entryId: "ent_div_1",
        sessionId: "ses_div_1",
        sequence: 1,
        turnId: "trn_div_1",
        observedAt: ts,
        source: "harness" as const,
        harness: "codex" as const,
        kind: "assistant_message" as const,
        role: "final" as const,
        byteLength: 4,
        completeness: "complete" as const,
        contentText: "done",
      };
      const milestoneObj = {
        milestoneId: "mil_div_1",
        sessionId: "ses_div_1",
        sequence: 1,
        turnId: "trn_div_1",
        kind: "target_diverged" as const,
        observedAt: ts,
        summary:
          "Harness switched target from model-requested to model-actual.",
      };
      const batch: HubIngestBatchRequest = buildTestBatch({
        nodeId: "node-div",
        sentAt: ts,
        diagnostics: makeDaemonDiagnostics({
          nodeId: "node-div",
          observedAt: ts,
          pendingCount: 0,
          gapsCount: 0,
          harnesses: [],
        }),
        sessions: [
          {
            factHash: canonicalSha256(sessionObj),
            session: sessionObj,
          },
        ],
        turns: [
          {
            factHash: canonicalSha256(turnObj),
            turn: turnObj,
            observedTarget: divergedObserved,
          },
        ],
        toolCalls: [],
        transcriptEntries: [
          {
            factHash: canonicalSha256(entryObj),
            entry: entryObj,
          },
        ],
        blobs: [],
        attachments: [],
        milestones: [
          {
            factHash: canonicalSha256(milestoneObj),
            milestone: milestoneObj,
          },
        ],
        usageLedger: [],
        quotaSnapshots: [],
      });

      const ingestRes = await client.api.v2.ingest.batch.$post(
        { json: batch },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(ingestRes.status, 200);

      // Identical re-ingest with targetDivergence deduplicates without conflict.
      const dedupRes = await client.api.v2.ingest.batch.$post(
        { json: { ...batch, sentAt: "2026-12-13T11:00:05.000Z" } },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(dedupRes.status, 200);

      const turnDetailRes = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_div_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(turnDetailRes.status, 200);
      if (turnDetailRes.status === 200) {
        const turnDetail = await turnDetailRes.json();
        assert.deepStrictEqual(turnDetail.turn.targetDivergence, divergence);
        assert.equal(turnDetail.milestonesCount, 1);
      }

      const sesDetailRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_div_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(sesDetailRes.status, 200);
      if (sesDetailRes.status === 200) {
        const sesDetail = await sesDetailRes.json();
        assert.deepStrictEqual(
          sesDetail.latestTurn?.targetDivergence,
          divergence,
        );
      }

      const exportRes = await client.api.v2.export.execution.$get(
        { query: { sessionId: "ses_div_1" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(exportRes.status, 200);
      const exported = (await exportRes.text())
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
      const divTurn = exported.find((r) => r.recordType === "turn");
      assert.deepStrictEqual(divTurn?.targetDivergence, divergence);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("serves identical merged harnesses on GET /api/v2/nodes and GET /api/v2/nodes/:nodeId while preserving raw catalog and diagnostics", async (t) => {
    const hub = await startTempHubServer();
    t.after(async () => {
      await hub.close();
    });

    const client = hc<HubApi>(hub.baseUrl);
    const tOlder = "2026-12-13T10:00:00.000Z";
    const tOlderOffset = "2026-12-13T18:00:00+08:00";
    const tNewer = "2026-12-13T10:05:00Z";
    const tNewerOffset = "2026-12-13T18:05:00+08:00";

    const ingestMerged = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-harness-parity",
          sentAt: tNewer,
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
            nodeId: "node-harness-parity",
            observedAt: tNewer,
            harnesses: [
              {
                harness: "opencode",
                status: "ready",
                version: "2.4.5",
                observedAt: tNewerOffset,
              },
              {
                harness: "codex",
                status: "ready",
                version: "0.177.0",
                observedAt: tOlderOffset,
              },
              {
                harness: "mcode",
                status: "ready",
                observedAt: tOlder,
              },
            ],
            models: [
              {
                harness: "codex",
                model: "gpt-5-codex",
                supportedEfforts: ["medium"],
                enabled: true,
                observedAt: tNewer,
              },
            ],
          },
          diagnostics: makeDaemonDiagnostics({
            nodeId: "node-harness-parity",
            observedAt: tNewer,
            pendingCount: 0,
            gapsCount: 0,
            harnesses: [
              {
                harness: "codex",
                status: "protocol_error",
                version: "0.177.0",
                message: "Tie-breaker diagnostics wins over +08:00 catalog",
                observedAt: tOlder,
              },
              {
                harness: "opencode",
                status: "spawn_failed",
                observedAt: tOlder,
              },
              {
                harness: "agy",
                status: "auth_failed",
                message: "Diagnostics-only harness",
                observedAt: tNewer,
              },
            ],
          }),
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestMerged.status, 200);

    // Single-source diagnostics-only node (no catalog at all).
    const ingestDiagOnly = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-diag-only",
          sentAt: tNewer,
          blobs: [],
          attachments: [],
          sessions: [],
          turns: [],
          transcriptEntries: [],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
          diagnostics: makeDaemonDiagnostics({
            nodeId: "node-diag-only",
            observedAt: tNewer,
            pendingCount: 0,
            gapsCount: 0,
            harnesses: [
              {
                harness: "codex",
                status: "not_found",
                observedAt: tNewer,
              },
            ],
          }),
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestDiagOnly.status, 200);

    // Single-source catalog-only node (no diagnostics at all).
    const ingestCatalogOnly = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-catalog-only",
          sentAt: tNewer,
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
            nodeId: "node-catalog-only",
            observedAt: tNewer,
            harnesses: [
              {
                harness: "opencode",
                status: "ready",
                version: "2.4.5",
                observedAt: tNewerOffset,
              },
              {
                harness: "agy",
                status: "auth_failed",
                observedAt: tOlder,
              },
            ],
            models: [],
          },
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestCatalogOnly.status, 200);

    const nodesRes = await client.api.v2.nodes.$get(undefined, {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(nodesRes.status, 200);
    if (nodesRes.status !== 200) return;
    const nodesBody = await nodesRes.json();

    for (const nodeId of [
      "node-harness-parity",
      "node-diag-only",
      "node-catalog-only",
    ]) {
      const listItem = nodesBody.items.find((n) => n.nodeId === nodeId);
      assert.ok(listItem !== undefined);

      const detailRes = await client.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(detailRes.status, 200);
      if (detailRes.status !== 200) return;
      const detail = await detailRes.json();
      assert.deepStrictEqual(detail.harnesses, listItem.harnesses);
    }

    const parityDetailRes = await client.api.v2.nodes[":nodeId"].$get(
      { param: { nodeId: "node-harness-parity" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(parityDetailRes.status, 200);
    if (parityDetailRes.status !== 200) return;
    const parityDetail = await parityDetailRes.json();

    assert.deepStrictEqual(
      parityDetail.harnesses.map((h) => [h.harness, h.status]),
      [
        ["agy", "auth_failed"],
        ["codex", "protocol_error"],
        ["mcode", "ready"],
        ["opencode", "ready"],
      ],
    );
    // Raw catalog & diagnostics snapshots remain intact and unmutated on detail.
    assert.equal(parityDetail.catalog?.models.length, 1);
    assert.equal(
      parityDetail.catalog?.harnesses.find((h) => h.harness === "codex")
        ?.status,
      "ready",
    );
    assert.equal(
      parityDetail.diagnostics?.harnesses.find((h) => h.harness === "opencode")
        ?.status,
      "spawn_failed",
    );
  });

  void it("paginates session turns in turn_seq ASC order without bodies, isolates sessions, checks existence before cursor, and preserves interrupted/failed turns", async (t) => {
    const hub = await startTempHubServer();
    t.after(async () => {
      await hub.close();
    });

    const client = hc<HubApi>(hub.baseUrl);
    const largeSecret = "LARGE_TURN_BODY_DO_NOT_LEAK_IN_SUMMARY_".repeat(8);
    const target = { harness: "codex", model: "gpt-5-codex" };
    const ws = {
      mode: "inherit" as const,
      requestedCwd: "/repo",
      effectiveCwd: "/repo",
      keepWorktree: false,
      worktreeRetained: false,
    };

    const emptySession = {
      sessionId: "ses_turns_empty",
      nodeId: "node-turns",
      lifecycle: "open" as const,
      summaryStatus: "created" as const,
      executionTarget: target,
      effortSelection: "harness_default" as const,
      workspace: ws,
      archiveMode: "hub" as const,
      archiveHubUrl: hub.baseUrl,
      nativeContextRecoverable: true,
      turnCount: 0,
      createdAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
    };

    const longSession = {
      sessionId: "ses_turns_long",
      nodeId: "node-turns",
      lifecycle: "closed" as const,
      summaryStatus: "closed" as const,
      executionTarget: target,
      effortSelection: "harness_default" as const,
      workspace: ws,
      archiveMode: "hub" as const,
      archiveHubUrl: hub.baseUrl,
      nativeContextRecoverable: true,
      turnCount: 55,
      latestTurnId: "trn_long_55",
      latestTurnStatus: "completed" as const,
      createdAt: "2026-12-16T00:01:00.000Z",
      updatedAt: "2026-12-16T01:00:00.000Z",
      closedAt: "2026-12-16T01:00:00.000Z",
    };

    const otherSession = {
      sessionId: "ses_turns_other",
      nodeId: "node-turns",
      lifecycle: "open" as const,
      summaryStatus: "idle" as const,
      executionTarget: target,
      effortSelection: "harness_default" as const,
      workspace: ws,
      archiveMode: "hub" as const,
      archiveHubUrl: hub.baseUrl,
      nativeContextRecoverable: true,
      turnCount: 3,
      latestTurnId: "trn_other_3",
      latestTurnStatus: "completed" as const,
      createdAt: "2026-12-16T00:02:00.000Z",
      updatedAt: "2026-12-16T00:10:00.000Z",
    };

    const longTurns = Array.from({ length: 55 }, (_, index) => {
      const seq = index + 1;
      const startedAt = new Date(
        Date.UTC(2026, 11, 16, 0, 1, seq),
      ).toISOString();
      const endedAt = new Date(
        Date.UTC(2026, 11, 16, 0, 1, seq, 500),
      ).toISOString();
      const isInterrupted = seq === 12;
      const isFailed = seq === 13;
      const isEmptyStrings = seq === 14;
      const status = isInterrupted
        ? ("interrupted" as const)
        : isFailed
          ? ("failed" as const)
          : ("completed" as const);
      const promptText = isEmptyStrings
        ? ""
        : `Prompt-${String(seq)}-${largeSecret}`;
      const resultText = isInterrupted
        ? undefined
        : isEmptyStrings
          ? ""
          : isFailed
            ? `Partial-before-fail-${String(seq)}-${largeSecret}`
            : `Result-${String(seq)}-${largeSecret}`;
      const turn = {
        turnId: `trn_long_${String(seq)}`,
        sessionId: longSession.sessionId,
        turnSeq: seq,
        status,
        requestedTarget: target,
        effortSelection: "harness_default" as const,
        ...(seq === 30
          ? {
              observedTarget: {
                provider: "openai",
                model: "gpt-5-codex-mini",
                effort: "low",
              },
              targetDivergence: {
                requested: target,
                observed: {
                  provider: "openai",
                  model: "gpt-5-codex-mini",
                  effort: "low",
                },
                reason: "fallback_model",
              },
            }
          : {}),
        promptText,
        ...(resultText !== undefined ? { resultText } : {}),
        ...(isInterrupted
          ? {
              error: {
                code: "interrupted" as const,
                message: "Interrupted by caller",
              },
            }
          : isFailed
            ? {
                error: {
                  code: "harness_error" as const,
                  message: "Harness crashed after partial output",
                },
              }
            : {}),
        replyDeliveryStatus:
          resultText !== undefined
            ? ("delivered" as const)
            : isInterrupted || isFailed
              ? ("unknown" as const)
              : ("no_reply_body" as const),
        hasTranscriptGap: isInterrupted || isFailed,
        startedAt,
        endedAt,
      };
      return { factHash: canonicalSha256(turn), turn };
    });

    const otherTurns = Array.from({ length: 3 }, (_, index) => {
      const seq = index + 1;
      const turn = {
        turnId: `trn_other_${String(seq)}`,
        sessionId: otherSession.sessionId,
        turnSeq: seq,
        status: "completed" as const,
        requestedTarget: target,
        effortSelection: "harness_default" as const,
        promptText: `Other prompt ${String(seq)}`,
        resultText: `Other result ${String(seq)}`,
        replyDeliveryStatus: "delivered" as const,
        hasTranscriptGap: false,
        startedAt: new Date(Date.UTC(2026, 11, 16, 0, 2, seq)).toISOString(),
        endedAt: new Date(Date.UTC(2026, 11, 16, 0, 2, seq, 500)).toISOString(),
      };
      return { factHash: canonicalSha256(turn), turn };
    });

    const ingestRes = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-turns",
          sentAt: "2026-12-16T01:00:00.000Z",
          blobs: [],
          attachments: [],
          sessions: [emptySession, longSession, otherSession].map((s) => ({
            factHash: canonicalSha256(s),
            session: s,
          })),
          turns: [...longTurns, ...otherTurns],
          transcriptEntries: [],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestRes.status, 200);

    // Auth enforcement: missing token 401, ingest token 403.
    const unauthRes = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns`,
    );
    assert.equal(unauthRes.status, 401);
    const wrongRoleRes = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns`,
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(wrongRoleRes.status, 403);

    // Unknown session -> 404 SESSION_NOT_FOUND even with malformed cursor.
    const missingRes = await fetch(
      `${hub.baseUrl}/api/v2/sessions/ses_does_not_exist/turns?cursor=bad-cursor`,
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(missingRes.status, 404);
    assert.equal(
      ((await missingRes.json()) as { readonly code: string }).code,
      "SESSION_NOT_FOUND",
    );

    // Known empty session -> 200 empty items without nextCursor.
    const emptyRes = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${emptySession.sessionId}/turns`,
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(emptyRes.status, 200);
    const emptyPage = turnsPageResponseSchema.parse(await emptyRes.json());
    assert.deepStrictEqual(emptyPage, {
      sessionId: emptySession.sessionId,
      items: [],
    });

    // Default pagination (50) on 55-turn closed session: page 1 has 1..50, no body leaks.
    const page1Res = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns`,
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(page1Res.status, 200);
    const page1Raw = await page1Res.text();
    assert.equal(page1Raw.includes(largeSecret), false);
    const page1 = turnsPageResponseSchema.parse(JSON.parse(page1Raw));
    assert.equal(page1.sessionId, longSession.sessionId);
    assert.equal(page1.items.length, 50);
    assert.ok(page1.nextCursor !== undefined);
    assert.deepStrictEqual(
      page1.items.map((item) => item.turnSeq),
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    assert.equal(
      page1.items.some((item) => item.sessionId !== longSession.sessionId),
      false,
    );

    // Verify interrupted/failed/empty-string summary flags and error preservation.
    const t12 = page1.items.find((item) => item.turnSeq === 12)!;
    assert.equal(t12.status, "interrupted");
    assert.equal(t12.hasPromptText, true);
    assert.equal(t12.hasResultText, false);
    assert.equal(t12.error?.code, "interrupted");
    assert.equal(t12.hasTranscriptGap, true);

    const t13 = page1.items.find((item) => item.turnSeq === 13)!;
    assert.equal(t13.status, "failed");
    assert.equal(t13.hasPromptText, true);
    assert.equal(t13.hasResultText, true);
    assert.equal(t13.error?.code, "harness_error");

    const t14 = page1.items.find((item) => item.turnSeq === 14)!;
    assert.equal(t14.hasPromptText, false);
    assert.equal(t14.hasResultText, false);

    // Locate turn 30 in page 1 and fetch turn 30 detail after turns 31..55 exist.
    const t30 = page1.items.find((item) => item.turnSeq === 30)!;
    assert.equal(t30.turnId, "trn_long_30");
    assert.equal(t30.targetDivergence?.reason, "fallback_model");
    const t30DetailRes = await client.api.v2.turns[":turnId"].$get(
      { param: { turnId: t30.turnId } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(t30DetailRes.status, 200);
    if (t30DetailRes.status !== 200) return;
    const t30Detail = await t30DetailRes.json();
    assert.equal(t30Detail.turn.turnSeq, 30);
    assert.equal(t30Detail.turn.promptText, `Prompt-30-${largeSecret}`);
    assert.equal(t30Detail.turn.resultText, `Result-30-${largeSecret}`);

    // Page 2 with nextCursor: returns turns 51..55 without nextCursor.
    const page2Res = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns?cursor=${encodeURIComponent(page1.nextCursor)}`,
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(page2Res.status, 200);
    const page2 = turnsPageResponseSchema.parse(await page2Res.json());
    assert.deepStrictEqual(
      page2.items.map((item) => item.turnSeq),
      [51, 52, 53, 54, 55],
    );
    assert.equal(page2.nextCursor, undefined);

    // Cross-session cursor & invalid cursors & invalid limits -> 400 VALIDATION_ERROR.
    const crossSessionRes = await fetch(
      `${hub.baseUrl}/api/v2/sessions/${otherSession.sessionId}/turns?cursor=${encodeURIComponent(page1.nextCursor)}`,
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(crossSessionRes.status, 400);
    assert.equal(
      ((await crossSessionRes.json()) as { readonly code: string }).code,
      "VALIDATION_ERROR",
    );

    const badCursors = [
      "not-base64",
      `${page1.nextCursor}=`,
      Buffer.from(
        JSON.stringify({
          kind: "sessions",
          scope: "session",
          scopeId: longSession.sessionId,
          turnSeq: 1,
        }),
      ).toString("base64url"),
      Buffer.from(
        JSON.stringify({
          kind: "turns",
          scope: "session",
          scopeId: longSession.sessionId,
          turnSeq: 1,
          extra: true,
        }),
      ).toString("base64url"),
    ];
    for (const badCursor of badCursors) {
      const badRes = await fetch(
        `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns?cursor=${encodeURIComponent(badCursor)}`,
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badRes.status, 400);
      assert.equal(
        ((await badRes.json()) as { readonly code: string }).code,
        "VALIDATION_ERROR",
      );
    }

    for (const badLimit of ["0", "-1", "1001", "abc"]) {
      const badLimitRes = await fetch(
        `${hub.baseUrl}/api/v2/sessions/${longSession.sessionId}/turns?limit=${badLimit}`,
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badLimitRes.status, 400);
      assert.equal(
        ((await badLimitRes.json()) as { readonly code: string }).code,
        "VALIDATION_ERROR",
      );
    }
  });

  void it("serves readAuth-protected session and turn milestone endpoints with strict scoping, afterSeq-before-tail, and incremental batching", async (t) => {
    const server = await startTempHubServer();
    t.after(async () => {
      await server.close();
    });
    const client = hc<HubApi>(server.baseUrl);
    const t0 = "2026-12-16T01:00:00.000Z";
    const secretTranscriptText = "SECRET_TRANSCRIPT_BODY_NEVER_IN_LOGS";
    const secretBuf = Buffer.from(secretTranscriptText, "utf8");
    const secretHash = sha256Hex(secretBuf);

    const milestones: NonNullable<TestBatchInput["milestones"]>[number][] = [
      {
        factHash: sha256Hex("mil_api_1"),
        milestone: {
          milestoneId: "mil_api_1",
          sessionId: "ses_api_mil",
          sequence: 1,
          kind: "session.created",
          observedAt: t0,
          summary: "Session created",
        },
      },
    ];
    for (let seq = 2; seq <= 61; seq += 1) {
      const turnId = seq <= 31 ? "trn_api_mil_1" : "trn_api_mil_2";
      milestones.push({
        factHash: sha256Hex(`mil_api_${String(seq)}`),
        milestone: {
          milestoneId: `mil_api_${String(seq)}`,
          sessionId: "ses_api_mil",
          sequence: seq,
          turnId,
          kind: "message.completed",
          observedAt: t0,
          summary: `Event ${String(seq)}`,
        },
      });
    }
    milestones.push({
      factHash: sha256Hex("mil_api_62"),
      milestone: {
        milestoneId: "mil_api_62",
        sessionId: "ses_api_mil",
        sequence: 62,
        kind: "session.closed",
        observedAt: t0,
        summary: "Session closed",
      },
    });

    const ingestRes = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-api-mil",
          sentAt: t0,
          blobs: [
            {
              blobHash: secretHash,
              byteLength: secretBuf.byteLength,
              encoding: "base64",
              contentBase64: secretBuf.toString("base64"),
            },
          ],
          attachments: [],
          sessions: [
            {
              factHash: sha256Hex("ses_api_mil"),
              session: {
                sessionId: "ses_api_mil",
                nodeId: "node-api-mil",
                lifecycle: "closed",
                summaryStatus: "closed",
                executionTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                workspace: {
                  mode: "inherit",
                  requestedCwd: "/tmp/w",
                  effectiveCwd: "/tmp/w",
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                archiveMode: "hub",
                archiveHubUrl: server.baseUrl,
                nativeContextRecoverable: true,
                turnCount: 2,
                latestTurnId: "trn_api_mil_2",
                latestTurnStatus: "completed",
                createdAt: t0,
                updatedAt: t0,
                closedAt: t0,
              },
            },
          ],
          turns: [
            {
              factHash: sha256Hex("trn_api_mil_1"),
              turn: {
                turnId: "trn_api_mil_1",
                sessionId: "ses_api_mil",
                turnSeq: 1,
                status: "completed",
                requestedTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                promptText: "SECRET_PROMPT_TEXT",
                resultText: "SECRET_RESULT_TEXT",
                replyDeliveryStatus: "delivered",
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t0,
              },
            },
            {
              factHash: sha256Hex("trn_api_mil_2"),
              turn: {
                turnId: "trn_api_mil_2",
                sessionId: "ses_api_mil",
                turnSeq: 2,
                status: "completed",
                requestedTarget: { harness: "mcode", model: "acme/model" },
                effortSelection: "harness_default",
                replyDeliveryStatus: "no_reply_body",
                hasTranscriptGap: false,
                startedAt: t0,
                endedAt: t0,
              },
            },
          ],
          transcriptEntries: [
            {
              factHash: sha256Hex("ent_api_mil_1"),
              entry: {
                entryId: "ent_api_mil_1",
                sessionId: "ses_api_mil",
                sequence: 1,
                turnId: "trn_api_mil_1",
                observedAt: t0,
                source: "harness",
                harness: "mcode",
                kind: "assistant_message",
                role: "final",
                contentBlobHash: secretHash,
                byteLength: secretBuf.byteLength,
                completeness: "complete",
              },
            },
          ],
          toolCalls: [
            {
              factHash: sha256Hex("tc_api_mil_1"),
              toolCall: {
                toolCallId: "tc_api_mil_1",
                sessionId: "ses_api_mil",
                turnId: "trn_api_mil_1",
                toolName: "run_shell",
                status: "completed",
                completeness: "complete",
                startedAt: t0,
                endedAt: t0,
              },
            },
          ],
          milestones,
          usageLedger: [
            {
              factHash: sha256Hex("ldg_api_mil_1"),
              entry: {
                ledgerId: "ldg_api_mil_1",
                nodeId: "node-api-mil",
                sessionId: "ses_api_mil",
                turnId: "trn_api_mil_1",
                harness: "mcode",
                observedAt: t0,
                tokens: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
              },
            },
          ],
          quotaSnapshots: [],
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestRes.status, 200);

    // Auth enforcement: unauthenticated -> 401, ingest token -> 403.
    const unauthSession = await client.api.v2.sessions[
      ":sessionId"
    ].milestones.$get({ param: { sessionId: "ses_api_mil" } });
    assert.equal(unauthSession.status, 401);

    const ingestOnTurn = await client.api.v2.turns[":turnId"].milestones.$get(
      { param: { turnId: "trn_api_mil_1" } },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestOnTurn.status, 403);

    // Missing session/turn -> 404 with exact codes.
    const missingSes = await client.api.v2.sessions[
      ":sessionId"
    ].milestones.$get(
      { param: { sessionId: "ses_unknown" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(missingSes.status, 404);
    assert.deepStrictEqual(await missingSes.json(), {
      code: "SESSION_NOT_FOUND",
      message: "Session 'ses_unknown' not found.",
    });

    const missingTrn = await client.api.v2.turns[":turnId"].milestones.$get(
      { param: { turnId: "trn_unknown" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(missingTrn.status, 404);
    assert.deepStrictEqual(await missingTrn.json(), {
      code: "TURN_NOT_FOUND",
      message: "Turn 'trn_unknown' not found.",
    });

    // Invalid query parameters -> 400 VALIDATION_ERROR.
    for (const badQuery of [
      { tail: "0" },
      { tail: "-1" },
      { tail: "1000001" },
      { afterSeq: "-1" },
      { afterSeq: "abc" },
    ]) {
      const badRes = await client.api.v2.sessions[":sessionId"].milestones.$get(
        { param: { sessionId: "ses_api_mil" }, query: badQuery },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(badRes.status, 400);
    }

    // Default session query returns latest 50 in ascending order, including session.closed.
    const sesDefaultRes = await client.api.v2.sessions[
      ":sessionId"
    ].milestones.$get(
      { param: { sessionId: "ses_api_mil" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(sesDefaultRes.status, 200);
    const sesDefaultRawText = await sesDefaultRes.text();
    assert.equal(sesDefaultRawText.includes(secretTranscriptText), false);
    assert.equal(sesDefaultRawText.includes("SECRET_PROMPT_TEXT"), false);
    assert.equal(sesDefaultRawText.includes("SECRET_RESULT_TEXT"), false);
    assert.equal(sesDefaultRawText.includes("ldg_api_mil_1"), false);
    assert.equal(sesDefaultRawText.includes("tc_api_mil_1"), false);
    assert.equal(sesDefaultRawText.includes("ent_api_mil_1"), false);

    const sesDefault = hubMilestonesListResponseSchema.parse(
      JSON.parse(sesDefaultRawText),
    );
    assert.equal(sesDefault.sessionId, "ses_api_mil");
    assert.equal(sesDefault.turnId, undefined);
    assert.equal(sesDefault.milestones.length, 50);
    assert.equal(sesDefault.milestones[0]?.sequence, 13);
    assert.equal(sesDefault.milestones.at(-1)?.sequence, 62);
    assert.equal(sesDefault.milestones.at(-1)?.kind, "session.closed");
    assert.equal(sesDefault.milestones.at(-1)?.turnId, undefined);

    // afterSeq without tail returns >50 milestones without truncating to 50.
    const sesAllAfterZeroRes = await client.api.v2.sessions[
      ":sessionId"
    ].milestones.$get(
      { param: { sessionId: "ses_api_mil" }, query: { afterSeq: "0" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(sesAllAfterZeroRes.status, 200);
    const sesAllAfterZero = hubMilestonesListResponseSchema.parse(
      await sesAllAfterZeroRes.json(),
    );
    assert.equal(sesAllAfterZero.milestones.length, 62);
    assert.equal(sesAllAfterZero.milestones[0]?.kind, "session.created");
    assert.equal(sesAllAfterZero.milestones[0]?.turnId, undefined);
    assert.equal(sesAllAfterZero.hasMore, false);

    // Turn query strictly scopes to turn 1 and applies afterSeq before tail.
    const turn1Res = await client.api.v2.turns[":turnId"].milestones.$get(
      {
        param: { turnId: "trn_api_mil_1" },
        query: { afterSeq: "10", tail: "5" },
      },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(turn1Res.status, 200);
    const turn1Body = hubMilestonesListResponseSchema.parse(
      await turn1Res.json(),
    );
    assert.equal(turn1Body.sessionId, "ses_api_mil");
    assert.equal(turn1Body.turnId, "trn_api_mil_1");
    assert.deepStrictEqual(
      turn1Body.milestones.map((m) => m.sequence),
      [27, 28, 29, 30, 31],
    );
    assert.equal(
      turn1Body.milestones.every((m) => m.turnId === "trn_api_mil_1"),
      true,
    );

    // Empty matches on existing session/turn return 200 with [].
    const emptyAfterRes = await client.api.v2.turns[":turnId"].milestones.$get(
      {
        param: { turnId: "trn_api_mil_1" },
        query: { afterSeq: "999999" },
      },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(emptyAfterRes.status, 200);
    const emptyAfterBody = hubMilestonesListResponseSchema.parse(
      await emptyAfterRes.json(),
    );
    assert.deepStrictEqual(emptyAfterBody.milestones, []);
    assert.equal(emptyAfterBody.hasMore, false);
  });

  void it(
    "keeps Hub session and turn detail payloads constant-sized across growing history, excludes latest-turn state from historical turns, handles empty sessions, and preserves drill-down parity",
    { timeout: 30_000 },
    async (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), "star-hub-slim-details-"));
      const storage = new HubStorage({ dbPath: path.join(dir, "hub.sqlite") });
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
      const baseUrl = await new Promise<string>((resolve) => {
        server.once("listening", () => {
          const addr = server.address();
          if (addr === null || typeof addr === "string") {
            throw new Error("Expected TCP address");
          }
          resolve(`http://127.0.0.1:${String(addr.port)}`);
        });
      });
      t.after(() => {
        server.close();
        storage.close();
        rmSync(dir, { recursive: true, force: true });
      });

      const client = hc<HubApi>(baseUrl);
      const t0 = "2026-12-16T01:00:00.000Z";
      const target = { harness: "codex", model: "gpt-5.4" };
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // 1. Seed a known empty session with a session-level null-turnId milestone.
      const emptyIngest = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-slim",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_slim_empty"),
                session: {
                  sessionId: "ses_slim_empty",
                  nodeId: "node-slim",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 0,
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [
              {
                factHash: sha256Hex("mil_slim_empty_created"),
                milestone: {
                  milestoneId: "mil_slim_empty_created",
                  sessionId: "ses_slim_empty",
                  sequence: 1,
                  kind: "session.created",
                  observedAt: t0,
                  summary: "Empty session created",
                },
              },
            ],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(emptyIngest.status, 200);

      const emptySesRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_slim_empty" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(emptySesRes.status, 200);
      const emptySes = hubSessionDetailResponseSchema.parse(
        await emptySesRes.json(),
      );
      assert.equal(emptySes.turnsCount, 0);
      assert.equal(emptySes.latestTurn, undefined);
      assert.equal(emptySes.milestonesCount, 1);
      assert.equal(emptySes.toolCallsCount, 0);
      assert.equal(emptySes.transcriptEntriesCount, 0);
      assert.equal(emptySes.transcriptGapsCount, 0);
      assert.equal(emptySes.usageLedgerCount, 0);
      assert.equal(emptySes.nodeLastHeartbeatAt, t0);

      // 2. Seed a multi-turn session with Turn 1 (completed), then append 60 more turns with large prompts/replies/tools/entries/ledger.
      const turn1Prompt = "TURN_1_SPECIFIC_PROMPT_ALPHA";
      const turn1Reply = "TURN_1_SPECIFIC_REPLY_OMEGA";
      const turn1PromptBuf = Buffer.from(turn1Prompt, "utf8");
      const turn1ReplyBuf = Buffer.from(turn1Reply, "utf8");

      const firstBatch = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-slim",
            sentAt: t0,
            blobs: [
              {
                blobHash: sha256Hex(turn1PromptBuf),
                byteLength: turn1PromptBuf.byteLength,
                encoding: "base64",
                contentBase64: turn1PromptBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex(turn1ReplyBuf),
                byteLength: turn1ReplyBuf.byteLength,
                encoding: "base64",
                contentBase64: turn1ReplyBuf.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_slim_long_v1"),
                session: {
                  sessionId: "ses_slim_long",
                  nodeId: "node-slim",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_slim_001",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_slim_001"),
                turn: {
                  turnId: "trn_slim_001",
                  sessionId: "ses_slim_long",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  promptText: turn1Prompt,
                  resultText: turn1Reply,
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_slim_1"),
                entry: {
                  entryId: "ent_slim_1",
                  sessionId: "ses_slim_long",
                  sequence: 1,
                  turnId: "trn_slim_001",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "user_prompt",
                  role: "standalone",
                  contentBlobHash: sha256Hex(turn1PromptBuf),
                  byteLength: turn1PromptBuf.byteLength,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [
              {
                factHash: sha256Hex("tc_slim_1"),
                toolCall: {
                  toolCallId: "tc_slim_1",
                  sessionId: "ses_slim_long",
                  turnId: "trn_slim_001",
                  toolName: "read_file",
                  status: "completed",
                  startedAt: t0,
                  endedAt: t0,
                  durationMs: 5,
                  inputEntryId: "ent_slim_1",
                  completeness: "complete",
                },
              },
            ],
            milestones: [
              {
                factHash: sha256Hex("mil_slim_ses_created"),
                milestone: {
                  milestoneId: "mil_slim_ses_created",
                  sessionId: "ses_slim_long",
                  sequence: 1,
                  kind: "session.created",
                  observedAt: t0,
                  summary: "Long session created",
                },
              },
              {
                factHash: canonicalSha256({
                  milestoneId: "mil_slim_t1",
                  sessionId: "ses_slim_long",
                  sequence: 2,
                  turnId: "trn_slim_001",
                  kind: "turn.status_changed",
                  turnStatus: "completed",
                  observedAt: t0,
                  summary: "Turn 1 completed",
                }),
                milestone: {
                  milestoneId: "mil_slim_t1",
                  sessionId: "ses_slim_long",
                  sequence: 2,
                  turnId: "trn_slim_001",
                  kind: "turn.status_changed",
                  turnStatus: "completed",
                  observedAt: t0,
                  summary: "Turn 1 completed",
                },
              },
            ],
            usageLedger: [
              {
                factHash: sha256Hex("ldg_slim_1"),
                entry: {
                  ledgerId: "ldg_slim_1",
                  nodeId: "node-slim",
                  sessionId: "ses_slim_long",
                  turnId: "trn_slim_001",
                  harness: "codex",
                  observedAt: t0,
                  tokens: { totalTokens: 120 },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(firstBatch.status, 200);

      const initialSesText = await (
        await client.api.v2.sessions[":sessionId"].$get(
          { param: { sessionId: "ses_slim_long" } },
          { headers: makeAuthHeaders(READ_TOKEN) },
        )
      ).text();
      const initialTurn1Text = await (
        await client.api.v2.turns[":turnId"].$get(
          { param: { turnId: "trn_slim_001" } },
          { headers: makeAuthHeaders(READ_TOKEN) },
        )
      ).text();

      // Append 60 more turns with multi-KB prompts, replies, tool calls, transcript entries, gaps, milestones, and ledger rows.
      const largeSecret = "UNRELATED_LARGE_HISTORY_BODY_".repeat(120);
      const largeBuf = Buffer.from(largeSecret, "utf8");
      const largeHash = sha256Hex(largeBuf);
      const tLater = "2026-12-16T02:00:00.000Z";
      const extraTurns: NonNullable<TestBatchInput["turns"]>[number][] = [];
      const extraEntries: NonNullable<
        TestBatchInput["transcriptEntries"]
      >[number][] = [];
      const extraTools: NonNullable<TestBatchInput["toolCalls"]>[number][] = [];
      const extraMilestones: NonNullable<
        TestBatchInput["milestones"]
      >[number][] = [];
      const extraLedger: NonNullable<TestBatchInput["usageLedger"]>[number][] =
        [];
      let seqCounter = 2;
      let milSeqCounter = 3;

      for (let i = 2; i <= 61; i += 1) {
        const turnId = `trn_slim_${String(i).padStart(3, "0")}`;
        const isLast = i === 61;
        const promptBody = isLast
          ? `FINAL_TURN_PROMPT_SHOULD_NOT_LEAK_${largeSecret}`
          : `TURN_${String(i)}_PROMPT_${largeSecret}`;
        const replyBody = isLast
          ? `FINAL_TURN_REPLY_SHOULD_NOT_LEAK_${largeSecret}`
          : `TURN_${String(i)}_REPLY_${largeSecret}`;
        const turnObj = {
          turnId,
          sessionId: "ses_slim_long",
          turnSeq: i,
          status: isLast ? ("failed" as const) : ("completed" as const),
          requestedTarget: target,
          effortSelection: "harness_default" as const,
          promptText: promptBody,
          ...(isLast ? {} : { resultText: replyBody }),
          ...(isLast
            ? {
                error: {
                  code: "rate_limited" as const,
                  message: "FINAL_TURN_FAILURE_SHOULD_NOT_LEAK",
                },
              }
            : {}),
          replyDeliveryStatus: isLast
            ? ("unknown" as const)
            : ("delivered" as const),
          hasTranscriptGap: isLast,
          startedAt: tLater,
          endedAt: tLater,
        };
        extraTurns.push({ factHash: canonicalSha256(turnObj), turn: turnObj });

        const ent1 = {
          entryId: `ent_slim_${String(seqCounter)}`,
          sessionId: "ses_slim_long",
          sequence: seqCounter++,
          turnId,
          observedAt: tLater,
          source: "harness" as const,
          harness: "codex",
          kind: "assistant_message" as const,
          role: "final" as const,
          contentBlobHash: largeHash,
          byteLength: largeBuf.byteLength,
          completeness: "complete" as const,
        };
        extraEntries.push({ factHash: canonicalSha256(ent1), entry: ent1 });

        if (isLast) {
          const gapEnt = {
            entryId: `ent_slim_gap_${String(i)}`,
            sessionId: "ses_slim_long",
            sequence: seqCounter++,
            turnId,
            observedAt: tLater,
            source: "star" as const,
            kind: "gap" as const,
            role: "gap" as const,
            byteLength: 0,
            completeness: "missing_gap" as const,
            summary: "Final turn stream gap",
          };
          extraEntries.push({
            factHash: canonicalSha256(gapEnt),
            entry: gapEnt,
          });
        }

        const tcObj = {
          toolCallId: `tc_slim_${String(i)}`,
          sessionId: "ses_slim_long",
          turnId,
          toolName: "exec_command",
          status: "completed" as const,
          startedAt: tLater,
          endedAt: tLater,
          durationMs: 10,
          completeness: "complete" as const,
        };
        extraTools.push({ factHash: canonicalSha256(tcObj), toolCall: tcObj });

        const milObj = {
          milestoneId: `mil_slim_${String(i)}`,
          sessionId: "ses_slim_long",
          sequence: milSeqCounter++,
          turnId,
          kind: "turn.status_changed" as const,
          turnStatus: isLast ? ("failed" as const) : ("completed" as const),
          observedAt: tLater,
          summary: `Turn ${String(i)} settled`,
        };
        extraMilestones.push({
          factHash: canonicalSha256(milObj),
          milestone: milObj,
        });

        const ldgObj = {
          ledgerId: `ldg_slim_${String(i)}`,
          nodeId: "node-slim",
          sessionId: "ses_slim_long",
          turnId,
          harness: "codex",
          observedAt: tLater,
          tokens: { totalTokens: 100 + i },
        };
        extraLedger.push({ factHash: canonicalSha256(ldgObj), entry: ldgObj });
      }
      const sesClosedMil = {
        milestoneId: "mil_slim_ses_closed",
        sessionId: "ses_slim_long",
        sequence: milSeqCounter++,
        kind: "session.closed" as const,
        observedAt: tLater,
        summary: "Long session closed",
      };
      extraMilestones.push({
        factHash: canonicalSha256(sesClosedMil),
        milestone: sesClosedMil,
      });

      const allExtraBlobs = new Map<string, Buffer>([[largeHash, largeBuf]]);
      for (const item of extraTurns) {
        if (item.turn.promptText !== undefined) {
          const buf = Buffer.from(item.turn.promptText, "utf8");
          allExtraBlobs.set(sha256Hex(buf), buf);
        }
        if (item.turn.resultText !== undefined) {
          const buf = Buffer.from(item.turn.resultText, "utf8");
          allExtraBlobs.set(sha256Hex(buf), buf);
        }
      }

      const bulkIngest = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-slim",
            sentAt: tLater,
            blobs: [...allExtraBlobs.entries()].map(([blobHash, buf]) => ({
              blobHash,
              byteLength: buf.byteLength,
              encoding: "base64" as const,
              contentBase64: buf.toString("base64"),
            })),
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_slim_long_closed"),
                session: {
                  sessionId: "ses_slim_long",
                  nodeId: "node-slim",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 61,
                  latestTurnId: "trn_slim_061",
                  latestTurnStatus: "failed",
                  createdAt: t0,
                  updatedAt: tLater,
                  closedAt: tLater,
                },
              },
            ],
            turns: extraTurns,
            transcriptEntries: extraEntries,
            toolCalls: extraTools,
            milestones: extraMilestones,
            usageLedger: extraLedger,
            quotaSnapshots: [],
          }),
        },
        { headers: makeAuthHeaders(INGEST_TOKEN) },
      );
      assert.equal(bulkIngest.status, 200);

      // Re-fetch session detail & Turn 1 detail after appending 60 turns + large history:
      // neither payload grows with history, neither leaks unrelated body text, and Turn 1 never leaks final turn state.
      const finalSesRes = await client.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_slim_long" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(finalSesRes.status, 200);
      const finalSesText = await finalSesRes.text();
      assert.equal(
        finalSesText.includes("UNRELATED_LARGE_HISTORY_BODY_"),
        false,
      );
      assert.equal(
        finalSesText.includes("FINAL_TURN_PROMPT_SHOULD_NOT_LEAK"),
        false,
      );
      assert.equal(
        finalSesText.includes("FINAL_TURN_REPLY_SHOULD_NOT_LEAK"),
        false,
      );
      assert.equal(finalSesText.includes(turn1Prompt), false);
      assert.equal(finalSesText.includes(turn1Reply), false);
      assert.ok(
        Math.abs(
          Buffer.byteLength(finalSesText, "utf8") -
            Buffer.byteLength(initialSesText, "utf8"),
        ) < 512,
        `Session detail byte size must stay constant across 60 appended turns: initial=${String(Buffer.byteLength(initialSesText, "utf8"))} final=${String(Buffer.byteLength(finalSesText, "utf8"))}`,
      );

      const finalSesDetail = hubSessionDetailResponseSchema.parse(
        JSON.parse(finalSesText),
      );
      assert.equal(finalSesDetail.turnsCount, 61);
      assert.equal(finalSesDetail.toolCallsCount, 61);
      assert.equal(finalSesDetail.transcriptEntriesCount, 62);
      assert.equal(finalSesDetail.transcriptGapsCount, 1);
      // Includes 2 session-level null-turnId milestones + 61 per-turn milestones.
      assert.equal(finalSesDetail.milestonesCount, 63);
      assert.equal(finalSesDetail.usageLedgerCount, 61);
      assert.equal(finalSesDetail.latestTurn?.turnId, "trn_slim_061");
      assert.equal(finalSesDetail.latestTurn?.status, "failed");
      assert.equal(finalSesDetail.latestTurn?.hasPromptText, true);
      assert.equal(finalSesDetail.latestTurn?.hasResultText, false);
      assert.equal(
        finalSesDetail.latestTurn?.error?.message,
        "FINAL_TURN_FAILURE_SHOULD_NOT_LEAK",
      );

      const finalTurn1Res = await client.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_slim_001" } },
        { headers: makeAuthHeaders(READ_TOKEN) },
      );
      assert.equal(finalTurn1Res.status, 200);
      const finalTurn1Text = await finalTurn1Res.text();
      assert.equal(
        finalTurn1Text.includes("UNRELATED_LARGE_HISTORY_BODY_"),
        false,
      );
      assert.equal(
        finalTurn1Text.includes("FINAL_TURN_PROMPT_SHOULD_NOT_LEAK"),
        false,
      );
      assert.equal(
        finalTurn1Text.includes("FINAL_TURN_FAILURE_SHOULD_NOT_LEAK"),
        false,
      );
      assert.equal(finalTurn1Text.includes("trn_slim_061"), false);
      assert.equal(finalTurn1Text.includes("summaryStatus"), false);
      assert.equal(finalTurn1Text.includes("latestTurnId"), false);
      assert.equal(finalTurn1Text.includes("latestTurnStatus"), false);
      assert.ok(
        Math.abs(
          Buffer.byteLength(finalTurn1Text, "utf8") -
            Buffer.byteLength(initialTurn1Text, "utf8"),
        ) < 64,
        "Turn 1 detail byte size must stay constant after appending 60 turns",
      );

      const finalTurn1Detail = hubTurnDetailResponseSchema.parse(
        JSON.parse(finalTurn1Text),
      );
      assert.equal(finalTurn1Detail.sessionContext.sessionId, "ses_slim_long");
      assert.equal(finalTurn1Detail.sessionContext.lifecycle, "closed");
      assert.equal(finalTurn1Detail.turn.turnId, "trn_slim_001");
      assert.equal(finalTurn1Detail.turn.status, "completed");
      assert.equal(finalTurn1Detail.turn.promptText, turn1Prompt);
      assert.equal(finalTurn1Detail.turn.resultText, turn1Reply);
      assert.equal(finalTurn1Detail.toolCallsCount, 1);
      assert.equal(finalTurn1Detail.transcriptEntriesCount, 1);
      assert.equal(finalTurn1Detail.transcriptGapsCount, 0);
      assert.equal(finalTurn1Detail.milestonesCount, 1);
      assert.equal(finalTurn1Detail.usageLedgerCount, 1);
    },
  );

  void it("counts role='gap' entries with non-gap kind and completeness in Hub transcriptGapsCount across session, turn, node, and diagnostics queries", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-role-gap-"));
    const storage = new HubStorage({ dbPath: path.join(dir, "hub.sqlite") });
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
    const baseUrl = await new Promise<string>((resolve) => {
      server.once("listening", () => {
        const addr = server.address();
        if (addr === null || typeof addr === "string") {
          throw new Error("Expected TCP address");
        }
        resolve(`http://127.0.0.1:${String(addr.port)}`);
      });
    });
    t.after(() => {
      server.close();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const client = hc<HubApi>(baseUrl);
    const now = "2026-12-16T02:00:00.000Z";
    const target = { harness: "codex", model: "gpt-5.4" };
    const ws = {
      mode: "inherit" as const,
      requestedCwd: "/repo",
      effectiveCwd: "/repo",
      keepWorktree: false,
      worktreeRetained: false,
    };
    const ses = {
      sessionId: "ses_role_gap",
      nodeId: "node-role-gap",
      lifecycle: "open" as const,
      summaryStatus: "idle" as const,
      executionTarget: target,
      effortSelection: "harness_default" as const,
      workspace: ws,
      archiveMode: "hub" as const,
      nativeContextRecoverable: true,
      turnCount: 1,
      latestTurnId: "trn_role_gap",
      latestTurnStatus: "completed" as const,
      createdAt: now,
      updatedAt: now,
    };
    const turn = {
      turnId: "trn_role_gap",
      sessionId: "ses_role_gap",
      turnSeq: 1,
      status: "completed" as const,
      requestedTarget: target,
      effortSelection: "harness_default" as const,
      replyDeliveryStatus: "unknown" as const,
      hasTranscriptGap: true,
      startedAt: now,
      endedAt: now,
    };
    const roleGapEntry = {
      entryId: "ent_role_gap",
      sessionId: "ses_role_gap",
      sequence: 1,
      turnId: "trn_role_gap",
      observedAt: now,
      source: "harness" as const,
      harness: "codex" as const,
      kind: "thought" as const,
      role: "gap" as const,
      byteLength: 0,
      omittedBytes: 128,
      completeness: "partial_interrupted" as const,
      summary: "Interrupted thought gap with role=gap",
    };

    const ingestRes = await client.api.v2.ingest.batch.$post(
      {
        json: buildTestBatch({
          nodeId: "node-role-gap",
          sentAt: now,
          blobs: [],
          attachments: [],
          sessions: [
            { factHash: sha256Hex(JSON.stringify(ses)), session: ses },
          ],
          turns: [{ factHash: sha256Hex(JSON.stringify(turn)), turn }],
          transcriptEntries: [
            {
              factHash: sha256Hex(JSON.stringify(roleGapEntry)),
              entry: roleGapEntry,
            },
          ],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
        }),
      },
      { headers: makeAuthHeaders(INGEST_TOKEN) },
    );
    assert.equal(ingestRes.status, 200);

    const sesRes = await client.api.v2.sessions[":sessionId"].$get(
      { param: { sessionId: "ses_role_gap" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(sesRes.status, 200);
    const sesDetail = hubSessionDetailResponseSchema.parse(await sesRes.json());
    assert.equal(sesDetail.transcriptGapsCount, 1);

    const turnRes = await client.api.v2.turns[":turnId"].$get(
      { param: { turnId: "trn_role_gap" } },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(turnRes.status, 200);
    const turnDetail = hubTurnDetailResponseSchema.parse(await turnRes.json());
    assert.equal(turnDetail.transcriptGapsCount, 1);

    const sessionsRes = await client.api.v2.sessions.$get(
      { query: {} },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(sessionsRes.status, 200);
    const sessionsBody = (await sessionsRes.json()) as {
      readonly items: readonly {
        readonly sessionId: string;
        readonly transcriptGapsCount: number;
      }[];
    };
    assert.equal(
      sessionsBody.items.find((item) => item.sessionId === "ses_role_gap")
        ?.transcriptGapsCount,
      1,
    );

    const nodesRes = await client.api.v2.nodes.$get(
      { query: {} },
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(nodesRes.status, 200);
    const nodesBody = (await nodesRes.json()) as {
      readonly items: readonly {
        readonly nodeId: string;
        readonly transcriptGapsCount: number;
      }[];
    };
    assert.equal(
      nodesBody.items.find((item) => item.nodeId === "node-role-gap")
        ?.transcriptGapsCount,
      1,
    );

    const diagRes = await client.api.v2.diagnostics.$get(
      {},
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(diagRes.status, 200);
    const diagBody = hubDiagnosticsSchema.parse(await diagRes.json());
    assert.equal(diagBody.storage.transcriptGapsCount, 1);
  });

  void it("serves /api/v2 routes exclusively, removes /api/v1 and /diagnostics, and sends X-Star-Archive-Protocol: 3 on all responses", async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-hub-v2-hdr-"));
    const storage = new HubStorage({ dbPath: path.join(dir, "hub.sqlite") });
    t.after(() => {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const app = createHubApp({
      storage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    const assertV2Header = (res: Response, label: string): void => {
      assert.equal(
        res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
        HUB_ARCHIVE_PROTOCOL_VERSION,
        `Missing/invalid ${HUB_ARCHIVE_PROTOCOL_HEADER} on ${label} (HTTP ${String(res.status)})`,
      );
      assert.deepStrictEqual(verifyHubArchiveProtocolHeader(res.headers), {
        ok: true,
        version: HUB_ARCHIVE_PROTOCOL_VERSION,
      });
    };

    // Public /healthz carries v2 header.
    const healthRes = await app.request("/healthz");
    assert.equal(healthRes.status, 200);
    assertV2Header(healthRes, "GET /healthz");

    // Removed v1 endpoints and unprefixed /diagnostics return 404 with v2 header.
    for (const [method, removedPath] of [
      ["GET", "/diagnostics"],
      ["GET", "/api/v1/diagnostics"],
      ["POST", "/api/v1/ingest/batch"],
      ["GET", "/api/v1/nodes"],
      ["GET", "/api/v1/models"],
      ["GET", "/api/v1/sessions"],
      ["GET", "/api/v1/export/jsonl"],
      ["GET", "/api/v2/export/jsonl"],
      ["GET", "/api/v1/attachments/att_1"],
      ["GET", "/unknown/route"],
    ] as const) {
      const removedRes = await app.request(removedPath, {
        method,
        headers: makeAuthHeaders(method === "POST" ? INGEST_TOKEN : READ_TOKEN),
      });
      assert.equal(
        removedRes.status,
        404,
        `Expected 404 for removed route ${method} ${removedPath}`,
      );
      assertV2Header(removedRes, `${method} ${removedPath}`);
    }

    // 401 and 403 auth errors carry v2 header.
    const noAuthRes = await app.request("/api/v2/diagnostics");
    assert.equal(noAuthRes.status, 401);
    assertV2Header(noAuthRes, "401 /api/v2/diagnostics");

    const forbiddenRes = await app.request("/api/v2/diagnostics", {
      headers: makeAuthHeaders(INGEST_TOKEN),
    });
    assert.equal(forbiddenRes.status, 403);
    assertV2Header(forbiddenRes, "403 /api/v2/diagnostics");

    // 400 validation errors (query, missing content-type, malformed JSON via onError).
    const badQueryRes = await app.request("/api/v2/nodes?limit=0", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(badQueryRes.status, 400);
    assertV2Header(badQueryRes, "400 bad query");

    const badContentTypeRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: makeAuthHeaders(INGEST_TOKEN),
      body: "{}",
    });
    assert.equal(badContentTypeRes.status, 400);
    assertV2Header(badContentTypeRes, "400 bad content-type");

    const malformedJsonRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: {
        ...makeAuthHeaders(INGEST_TOKEN),
        "content-type": "application/json",
      },
      body: "{not-json",
    });
    assert.equal(malformedJsonRes.status, 400);
    assertV2Header(malformedJsonRes, "400 malformed JSON");

    // 404 resource missing carries v2 header.
    const missingNodeRes = await app.request("/api/v2/nodes/node_missing", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(missingNodeRes.status, 404);
    assertV2Header(missingNodeRes, "404 missing node");

    // Seed inline + external attachments, a session, a turn, and a tool call for 200/409/422 checks.
    const t0 = "2026-12-13T10:00:00.000Z";
    const inlineBytes = Buffer.from("v2-header-attachment-bytes", "utf8");
    const inlineHash = sha256Hex(inlineBytes);
    const seedPayload: TestBatchInput = {
      nodeId: "node-v2-hdr",
      sentAt: t0,
      blobs: [
        {
          blobHash: inlineHash,
          byteLength: inlineBytes.byteLength,
          encoding: "base64",
          contentBase64: inlineBytes.toString("base64"),
        },
      ],
      attachments: [
        {
          attachmentId: "att_v2_inline",
          sessionId: "ses_v2_hdr",
          turnId: "trn_v2_hdr_1",
          delivery: "inline_bytes",
          mediaType: "text/plain",
          originalName: "note.txt",
          byteLength: inlineBytes.byteLength,
          sha256: inlineHash,
          blobHash: inlineHash,
        },
        {
          attachmentId: "att_v2_ext",
          sessionId: "ses_v2_hdr",
          turnId: "trn_v2_hdr_1",
          delivery: "external_reference",
          externalUri: "https://example.invalid/file",
        },
      ],
      sessions: [
        {
          factHash: sha256Hex("ses_v2_hdr_1"),
          session: {
            sessionId: "ses_v2_hdr",
            nodeId: "node-v2-hdr",
            lifecycle: "open",
            summaryStatus: "running",
            executionTarget: { harness: "codex", model: "gpt-5-codex" },
            effortSelection: "harness_default",
            workspace: {
              mode: "inherit",
              requestedCwd: "/repo",
              effectiveCwd: "/repo",
              keepWorktree: false,
              worktreeRetained: false,
            },
            archiveMode: "hub",
            nativeContextRecoverable: true,
            turnCount: 2,
            createdAt: t0,
            updatedAt: t0,
          },
        },
      ],
      turns: [
        {
          factHash: sha256Hex("trn_v2_hdr_1"),
          turn: {
            turnId: "trn_v2_hdr_1",
            sessionId: "ses_v2_hdr",
            turnSeq: 1,
            status: "completed",
            replyDeliveryStatus: "no_reply_body",
            requestedTarget: { harness: "codex", model: "gpt-5-codex" },
            effortSelection: "harness_default",
            hasTranscriptGap: false,
            startedAt: t0,
            endedAt: t0,
          },
        },
        {
          factHash: sha256Hex("trn_v2_hdr_2"),
          turn: {
            turnId: "trn_v2_hdr_2",
            sessionId: "ses_v2_hdr",
            turnSeq: 2,
            status: "completed",
            replyDeliveryStatus: "no_reply_body",
            requestedTarget: { harness: "codex", model: "gpt-5-codex" },
            effortSelection: "harness_default",
            hasTranscriptGap: false,
            startedAt: t0,
            endedAt: t0,
          },
        },
      ],
      transcriptEntries: [],
      toolCalls: [
        {
          factHash: sha256Hex("tc_v2_hdr_1"),
          toolCall: {
            sessionId: "ses_v2_hdr",
            turnId: "trn_v2_hdr_1",
            toolCallId: "tc_v2_1",
            toolName: "shell",
            status: "completed",
            startedAt: t0,
            endedAt: t0,
            completeness: "complete",
          },
        },
      ],
      milestones: [],
      usageLedger: [],
      quotaSnapshots: [],
    };

    const ingestOkRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: {
        ...makeAuthHeaders(INGEST_TOKEN),
        "content-type": "application/json",
      },
      body: JSON.stringify(buildTestBatch(seedPayload)),
    });
    assert.equal(ingestOkRes.status, 200);
    assertV2Header(ingestOkRes, "200 POST /api/v2/ingest/batch");

    // 409 ingest conflict carries v2 header.
    const conflictRes = await app.request("/api/v2/ingest/batch", {
      method: "POST",
      headers: {
        ...makeAuthHeaders(INGEST_TOKEN),
        "content-type": "application/json",
      },
      body: JSON.stringify(
        buildTestBatch({
          ...seedPayload,
          sessions: [
            {
              factHash: sha256Hex("ses_v2_hdr_conflicting"),
              session: {
                ...seedPayload.sessions![0]!.session,
                executionTarget: { harness: "opencode", model: "other-model" },
              },
            },
          ],
        }),
      ),
    });
    assert.equal(conflictRes.status, 409);
    assertV2Header(conflictRes, "409 POST /api/v2/ingest/batch");

    // 409 tool turn mismatch carries v2 header.
    const mismatchRes = await app.request(
      "/api/v2/turns/trn_v2_hdr_2/tool?toolCallId=tc_v2_1",
      { headers: makeAuthHeaders(READ_TOKEN) },
    );
    assert.equal(mismatchRes.status, 409);
    assertV2Header(mismatchRes, "409 tool mismatch");

    // 200 JSON, 200 NDJSON stream, 200 binary attachment, 422 external reference.
    const diagRes = await app.request("/api/v2/diagnostics", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(diagRes.status, 200);
    assertV2Header(diagRes, "200 GET /api/v2/diagnostics");

    const exportRes = await app.request("/api/v2/export/execution", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(exportRes.status, 200);
    assertV2Header(exportRes, "200 GET /api/v2/export/execution");
    await exportRes.body?.cancel();

    const attOkRes = await app.request("/api/v2/attachments/att_v2_inline", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(attOkRes.status, 200);
    assertV2Header(attOkRes, "200 GET /api/v2/attachments/att_v2_inline");
    assert.deepStrictEqual(
      Buffer.from(await attOkRes.arrayBuffer()),
      inlineBytes,
    );

    const attExtRes = await app.request("/api/v2/attachments/att_v2_ext", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(attExtRes.status, 422);
    assertV2Header(attExtRes, "422 GET /api/v2/attachments/att_v2_ext");

    // 500 internal error via onError carries v2 header.
    const brokenApp = createHubApp({
      storage: {
        getDiagnostics() {
          throw new Error("simulated internal failure");
        },
      } as unknown as HubStorage,
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });
    const errRes = await brokenApp.request("/api/v2/diagnostics", {
      headers: makeAuthHeaders(READ_TOKEN),
    });
    assert.equal(errRes.status, 500);
    assertV2Header(errRes, "500 GET /api/v2/diagnostics");
  });
});
