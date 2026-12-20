import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import {
  archiveFactSchema,
  canonicalSha256,
  canonicalizeValue,
  computeArchiveFactContentSha256,
  type AgentSession,
  type ArchiveFact,
  type ArchiveFactType,
  type DaemonDiagnostics,
  type HubIngestAttachment,
  type HubIngestBatchRequest,
  type HubIngestBlob,
  type MilestoneEvent,
  type QuotaSnapshot,
  type RawCatalog,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";
import { hc } from "hono/client";

function makeE2eFact(options: {
  readonly factType: ArchiveFactType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}): ArchiveFact {
  const subject = canonicalizeValue(options.subject) as Record<string, unknown>;
  const payload = canonicalizeValue(options.payload) as Record<string, unknown>;
  const factId = `fct_${canonicalSha256({
    factType: options.factType,
    nodeId: options.nodeId,
    observedAt: options.observedAt,
    subject,
    payload,
  }).slice(0, 24)}`;
  return archiveFactSchema.parse({
    factId,
    factType: options.factType,
    nodeId: options.nodeId,
    observedAt: options.observedAt,
    contentSha256: computeArchiveFactContentSha256({
      factId,
      factType: options.factType,
      nodeId: options.nodeId,
      observedAt: options.observedAt,
      subject,
      payload,
    }),
    subject,
    payload,
  });
}

function buildE2eBatch(input: {
  readonly nodeId: string;
  readonly sentAt: string;
  readonly blobs: readonly HubIngestBlob[];
  readonly attachments: readonly HubIngestAttachment[];
  readonly sessions: readonly {
    readonly factHash: string;
    readonly session: AgentSession;
  }[];
  readonly turns: readonly {
    readonly factHash: string;
    readonly turn: Turn;
  }[];
  readonly transcriptEntries: readonly {
    readonly factHash: string;
    readonly entry: TranscriptRecord;
  }[];
  readonly toolCalls: readonly {
    readonly factHash: string;
    readonly toolCall: ToolCall;
  }[];
  readonly milestones: readonly {
    readonly factHash: string;
    readonly milestone: MilestoneEvent;
  }[];
  readonly usageLedger: readonly {
    readonly factHash: string;
    readonly entry: UsageLedgerEntry;
  }[];
  readonly quotaSnapshots: readonly QuotaSnapshot[];
  readonly catalog?: RawCatalog;
  readonly diagnostics?: DaemonDiagnostics;
}): HubIngestBatchRequest {
  const facts: ArchiveFact[] = [
    ...input.attachments.map((att) =>
      makeE2eFact({
        factType: "attachment",
        nodeId: input.nodeId,
        observedAt: input.sentAt,
        subject: {
          sessionId: att.sessionId,
          ...(att.turnId !== undefined ? { turnId: att.turnId } : {}),
          attachmentId: att.attachmentId,
        },
        payload: att,
      }),
    ),
    ...input.sessions.map((item) =>
      makeE2eFact({
        factType: "session_state",
        nodeId: input.nodeId,
        observedAt: item.session.updatedAt,
        subject: { sessionId: item.session.sessionId },
        payload: item.session,
      }),
    ),
    ...input.turns.map((item) =>
      makeE2eFact({
        factType: "turn_observation",
        nodeId: input.nodeId,
        observedAt: item.turn.endedAt ?? item.turn.startedAt,
        subject: { sessionId: item.turn.sessionId, turnId: item.turn.turnId },
        payload: item.turn,
      }),
    ),
    ...input.toolCalls.map((item) =>
      makeE2eFact({
        factType: "tool_call_observation",
        nodeId: input.nodeId,
        observedAt: item.toolCall.endedAt ?? item.toolCall.startedAt,
        subject: {
          sessionId: item.toolCall.sessionId,
          turnId: item.toolCall.turnId,
          toolCallId: item.toolCall.toolCallId,
        },
        payload: item.toolCall,
      }),
    ),
    ...input.transcriptEntries.map((item) =>
      makeE2eFact({
        factType: "transcript_entry",
        nodeId: input.nodeId,
        observedAt: item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          ...(item.entry.turnId !== undefined
            ? { turnId: item.entry.turnId }
            : {}),
          entryId: item.entry.entryId,
        },
        payload: item.entry,
      }),
    ),
    ...input.milestones.map((item) =>
      makeE2eFact({
        factType: "milestone",
        nodeId: input.nodeId,
        observedAt: item.milestone.observedAt,
        subject: {
          sessionId: item.milestone.sessionId,
          ...(item.milestone.turnId !== undefined
            ? { turnId: item.milestone.turnId }
            : {}),
          milestoneId: item.milestone.milestoneId,
        },
        payload: item.milestone,
      }),
    ),
    ...input.usageLedger.map((item) =>
      makeE2eFact({
        factType: "usage_ledger",
        nodeId: input.nodeId,
        observedAt: item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          turnId: item.entry.turnId,
          ledgerId: item.entry.ledgerId,
        },
        payload: item.entry,
      }),
    ),
    ...input.quotaSnapshots.map((snap) =>
      makeE2eFact({
        factType: "quota_snapshot",
        nodeId: input.nodeId,
        observedAt: snap.observedAt,
        subject: { snapshotId: snap.snapshotId, harness: snap.harness },
        payload: snap,
      }),
    ),
  ];
  return {
    nodeId: input.nodeId,
    sentAt: input.sentAt,
    blobs: [...input.blobs],
    facts,
    ...(input.catalog !== undefined || input.diagnostics !== undefined
      ? {
          telemetry: {
            sentAt: input.sentAt,
            ...(input.catalog !== undefined ? { catalog: input.catalog } : {}),
            ...(input.diagnostics !== undefined
              ? { diagnostics: input.diagnostics }
              : {}),
          },
        }
      : {}),
  };
}

const INGEST_TOKEN = "e2e-ingest-token";
const READ_TOKEN = "e2e-read-token";

function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function waitForExit(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<{
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode };
  }
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for process ${String(child.pid)} to exit.`,
        ),
      );
    }, timeoutMs);
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function startBuiltHubServer(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly baseUrl: string;
  readonly stopGracefully: () => Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
  readonly forceKill: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      PORT: "0",
      HOST: "127.0.0.1",
      STAR_HUB_DB_PATH: options.dbPath,
      STAR_HUB_INGEST_TOKEN: options.ingestToken,
      STAR_HUB_READ_TOKEN: options.readToken,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderrBuffer = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuffer += chunk;
  });

  const forceKill = async () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
      await waitForExit(server, 5000).catch(() => undefined);
    }
  };

  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Hub server timed out before listening. stderr=${stderrBuffer}`,
          ),
        );
      }, 10_000);

      const rl = createInterface({ input: server.stdout });
      rl.on("line", (line) => {
        const match = /http:\/\/[^\s]+:\d+/u.exec(line);
        if (match !== null) {
          clearTimeout(timer);
          rl.close();
          resolve(match[0]);
        }
      });

      server.once("close", (code, signal) => {
        clearTimeout(timer);
        rl.close();
        reject(
          new Error(
            `Hub server exited before listening (code=${String(code)}, signal=${String(signal)}): ${stderrBuffer}`,
          ),
        );
      });
    });

    return {
      baseUrl,
      stopGracefully: async () => {
        if (server.exitCode === null && server.signalCode === null) {
          server.kill("SIGTERM");
        }
        return await waitForExit(server, 10_000);
      },
      forceKill,
    };
  } catch (error) {
    await forceKill();
    throw error;
  }
}

/**
 * Cross-package compile-time Hono RPC positive & negative checks verified by
 * `@star/e2e#typecheck` against `@star/api/rpc` (`dist/rpc.d.ts`).
 */
export async function verifyCrossPackageHubRpcTypes(
  baseUrl: string,
): Promise<void> {
  const client = hc<HubApi>(baseUrl);

  const diagRes = await client.api.v2.diagnostics.$get(undefined, {
    headers: bearer(READ_TOKEN),
  });
  if (diagRes.status === 200) {
    const diag = await diagRes.json();
    assert.ok(diag.storage.dbBytes >= 0);
    // @ts-expect-error missingField does not exist on HubDiagnostics
    const bad: unknown = diag.missingField;
    assert.equal(bad, undefined);
  }

  const turnRes = await client.api.v2.turns[":turnId"].$get(
    { param: { turnId: "trn_1" } },
    { headers: bearer(READ_TOKEN) },
  );
  if (turnRes.status === 200) {
    const turnDetail = await turnRes.json();
    assert.equal(turnDetail.turn.turnId, "trn_1");
    // @ts-expect-error invalidTurnProp does not exist on HubTurnDetailResponse
    const badTurn: unknown = turnDetail.invalidTurnProp;
    assert.equal(badTurn, undefined);
  }

  // @ts-expect-error missing required attachmentId path param
  await client.api.v2.attachments[":attachmentId"].$get({ param: {} });

  await client.api.v2.turns[":turnId"].$get({
    param: { turnId: "trn_1" },
    // @ts-expect-error unexpected query field must fail compilation
    query: { badFilter: "true" },
  });

  await client.api.v2.ingest.batch.$post({
    json: buildE2eBatch({
      nodeId: "node-e2e",
      // @ts-expect-error sentAt must be ISO string, not number
      sentAt: 12345,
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

  // @ts-expect-error /healthz only supports $get, not $post
  await client.healthz.$post();

  // @ts-expect-error /api/v1 routes were removed in Hub archive protocol v2
  await client.api.v1.diagnostics.$get();
}

void describe("E2E built @star/api/server restart persistence & @star/api/rpc", () => {
  void it(
    "persists multi-turn sessions, multi-provider catalog, unknown fields, and binary attachments across SIGTERM and restart",
    { timeout: 45_000 },
    async (t) => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "star-e2e-hub-"));
      const dbPath = path.join(tempDir, "nested", "vol", "hub.sqlite");
      let activeStop: (() => Promise<void>) | undefined;

      t.after(async () => {
        if (activeStop !== undefined) {
          await activeStop();
        }
        rmSync(tempDir, { recursive: true, force: true });
      });

      // 1. Start built Hub server instance #1.
      const hub1 = await startBuiltHubServer({
        dbPath,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });
      activeStop = hub1.forceKill;

      const client1 = hc<HubApi>(hub1.baseUrl);
      const health1 = await client1.healthz.$get();
      assert.equal(health1.status, 200);
      assert.equal(health1.headers.get("x-star-archive-protocol"), "3");
      assert.deepStrictEqual(await health1.json(), { status: "ok" });

      // Verify auth separation and mandatory v2 protocol header over live TCP HTTP.
      const unauthDiag = await client1.api.v2.diagnostics.$get();
      assert.equal(unauthDiag.status, 401);
      assert.equal(unauthDiag.headers.get("x-star-archive-protocol"), "3");
      const wrongRoleDiag = await client1.api.v2.diagnostics.$get(undefined, {
        headers: bearer(INGEST_TOKEN),
      });
      assert.equal(wrongRoleDiag.status, 403);
      assert.equal(wrongRoleDiag.headers.get("x-star-archive-protocol"), "3");

      // Prepare rich sample with multi-turn, multi-provider catalog, unknown fields, and binary attachment.
      const t0 = "2026-12-13T06:00:00.000Z";
      const t1 = "2026-12-13T06:00:10.000Z";
      const t2 = "2026-12-13T06:00:20.000Z";

      const thoughtText = "Public thought text preserved across restart.";
      const thoughtBuf = Buffer.from(thoughtText, "utf8");
      const thoughtHash = sha256Hex(thoughtBuf);

      const plainText = "Plain assistant reply without extension fields.";
      const plainBuf = Buffer.from(plainText, "utf8");
      const plainHash = sha256Hex(plainBuf);

      const binaryAttachment = Buffer.concat([
        Buffer.from("E2E-BIN\u0000\u00ff", "binary"),
        Buffer.from("restart-lossless-bytes-".repeat(150), "utf8"),
      ]);
      const binaryHash = sha256Hex(binaryAttachment);

      const catalog: RawCatalog = {
        nodeId: "node-e2e-1",
        observedAt: t2,
        harnesses: [
          {
            harness: "opencode",
            status: "ready",
            version: "2.4.5",
            observedAt: t2,
          },
        ],
        models: [
          {
            harness: "opencode",
            model: "star-one/same/id",
            provider: "star-one",
            displayName: "same/id",
            supportedEfforts: ["low", "high"],
            enabled: true,
            observedAt: t2,
          },
          {
            harness: "opencode",
            model: "star-two/same/id",
            provider: "star-two",
            displayName: "same/id",
            supportedEfforts: [],
            enabled: true,
            observedAt: t2,
          },
        ],
      };

      const batch: HubIngestBatchRequest = buildE2eBatch({
        nodeId: "node-e2e-1",
        sentAt: t2,
        blobs: [
          {
            blobHash: thoughtHash,
            byteLength: thoughtBuf.byteLength,
            encoding: "base64",
            contentBase64: thoughtBuf.toString("base64"),
          },
          {
            blobHash: plainHash,
            byteLength: plainBuf.byteLength,
            encoding: "base64",
            contentBase64: plainBuf.toString("base64"),
          },
          {
            blobHash: binaryHash,
            byteLength: binaryAttachment.byteLength,
            encoding: "base64",
            contentBase64: binaryAttachment.toString("base64"),
          },
        ],
        attachments: [
          {
            attachmentId: "att_e2e_bin",
            sessionId: "ses_e2e_1",
            turnId: "trn_e2e_1",
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: "e2e.bin",
            byteLength: binaryAttachment.byteLength,
            sha256: binaryHash,
            blobHash: binaryHash,
          },
          {
            attachmentId: "att_e2e_ext",
            sessionId: "ses_e2e_1",
            turnId: "trn_e2e_2",
            delivery: "external_reference",
            externalUri: "https://example.invalid/e2e.log",
          },
        ],
        sessions: [
          {
            factHash: sha256Hex("ses_e2e_1"),
            session: {
              sessionId: "ses_e2e_1",
              nodeId: "node-e2e-1",
              lifecycle: "closed",
              summaryStatus: "closed",
              executionTarget: {
                harness: "opencode",
                model: "star-one/same/id",
                effort: "high",
              },
              effortSelection: "explicit",
              observedTarget: {
                harnessVersion: "2.4.5",
                provider: "star-one",
                model: "star-one/same/id",
                effort: "high",
                nativeSessionId: "oc_e2e_1",
              },
              workspace: {
                mode: "worktree",
                requestedCwd: "/repo",
                effectiveCwd: "/wt/ses_e2e_1",
                worktreePath: "/wt/ses_e2e_1",
                baseCommit: "1234567",
                keepWorktree: true,
                worktreeRetained: true,
              },
              archiveMode: "hub",
              archiveHubUrl: hub1.baseUrl,
              allowNestedDispatch: false,
              nativeContextRecoverable: true,
              turnCount: 2,
              latestTurnId: "trn_e2e_2",
              latestTurnStatus: "interrupted",
              createdAt: t0,
              updatedAt: t2,
              closedAt: t2,
            },
          },
        ],
        turns: [
          {
            factHash: sha256Hex("trn_e2e_1"),
            turn: {
              turnId: "trn_e2e_1",
              sessionId: "ses_e2e_1",
              turnSeq: 1,
              status: "completed",
              replyDeliveryStatus: "delivered",
              requestedTarget: {
                harness: "opencode",
                model: "star-one/same/id",
                effort: "high",
              },
              effortSelection: "explicit",
              observedTarget: {
                harnessVersion: "2.4.5",
                provider: "star-one",
                model: "star-one/same/id",
                effort: "high",
                nativeSessionId: "oc_e2e_1",
              },
              promptText: "Run first task",
              resultText: "First task complete",
              hasTranscriptGap: false,
              startedAt: t0,
              endedAt: t1,
            },
          },
          {
            factHash: sha256Hex("trn_e2e_2"),
            turn: {
              turnId: "trn_e2e_2",
              sessionId: "ses_e2e_1",
              turnSeq: 2,
              status: "interrupted",
              replyDeliveryStatus: "unknown",
              requestedTarget: {
                harness: "opencode",
                model: "star-one/same/id",
                effort: "high",
              },
              effortSelection: "explicit",
              error: {
                code: "interrupted",
                message: "Interrupted by user",
              },
              hasTranscriptGap: true,
              startedAt: t1,
              endedAt: t2,
            },
          },
        ],
        toolCalls: [
          {
            factHash: sha256Hex("tc_e2e_p"),
            toolCall: {
              toolCallId: "tc_e2e_p",
              sessionId: "ses_e2e_1",
              turnId: "trn_e2e_1",
              toolName: "run_code",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 40,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("tc_e2e_c"),
            toolCall: {
              toolCallId: "tc_e2e_c",
              sessionId: "ses_e2e_1",
              turnId: "trn_e2e_1",
              parentToolCallId: "tc_e2e_p",
              toolName: "tools.read",
              status: "completed",
              startedAt: t0,
              endedAt: t1,
              durationMs: 12,
              completeness: "complete",
            },
          },
        ],
        transcriptEntries: [
          {
            factHash: sha256Hex("ent_e2e_thought"),
            entry: {
              entryId: "ent_e2e_thought",
              sessionId: "ses_e2e_1",
              sequence: 1,
              turnId: "trn_e2e_1",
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
              vendorE2eMeta: { tag: "persisted", count: 7 },
            },
          },
          {
            factHash: sha256Hex("ent_e2e_plain"),
            entry: {
              entryId: "ent_e2e_plain",
              sessionId: "ses_e2e_1",
              sequence: 2,
              turnId: "trn_e2e_1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              kind: "assistant_message",
              role: "final",
              contentBlobHash: plainHash,
              byteLength: plainBuf.byteLength,
              completeness: "complete",
            },
          },
          {
            factHash: sha256Hex("ent_e2e_att"),
            entry: {
              entryId: "ent_e2e_att",
              sessionId: "ses_e2e_1",
              sequence: 3,
              turnId: "trn_e2e_1",
              observedAt: t1,
              source: "harness",
              harness: "opencode",
              kind: "attachment",
              role: "standalone",
              contentBlobHash: binaryHash,
              byteLength: binaryAttachment.byteLength,
              completeness: "complete",
              attachment: {
                attachmentId: "att_e2e_bin",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "e2e.bin",
                byteLength: binaryAttachment.byteLength,
                sha256: binaryHash,
              },
            },
          },
        ],
        milestones: [
          {
            factHash: sha256Hex("mil_e2e_1"),
            milestone: {
              milestoneId: "mil_e2e_1",
              sessionId: "ses_e2e_1",
              sequence: 1,
              turnId: "trn_e2e_1",
              kind: "turn.status_changed",
              observedAt: t1,
              turnStatus: "completed",
              summary: "E2E turn 1 completed",
            },
          },
        ],
        usageLedger: [
          {
            factHash: sha256Hex("ldg_e2e_1"),
            entry: {
              ledgerId: "ldg_e2e_1",
              nodeId: "node-e2e-1",
              sessionId: "ses_e2e_1",
              turnId: "trn_e2e_1",
              harness: "opencode",
              harnessVersion: "2.4.5",
              provider: "star-one",
              model: "star-one/same/id",
              observedAt: t1,
              tokens: {
                inputTokens: 80,
                outputTokens: 30,
                totalTokens: 110,
              },
              cost: {
                rawAmount: 0.001,
                currency: "USD",
                source: "harness_reported_estimate",
              },
              quotaSnapshotId: "qsn_e2e_1",
            },
          },
        ],
        quotaSnapshots: [
          {
            snapshotId: "qsn_e2e_1",
            nodeId: "node-e2e-1",
            harness: "opencode",
            observedAt: t2,
            windows: [
              {
                scope: "provider",
                provider: "opencode-go",
                windowKey: "weekly",
                usedPercent: 11,
              },
            ],
          },
        ],
        catalog,
        diagnostics: {
          nodeId: "node-e2e-1",
          pid: 7777,
          startedAt: t0,
          observedAt: t2,
          tracingEnabled: false,
          workerPool: {
            hits: 2,
            misses: 1,
            evictions: 0,
            managedProcesses: [],
          },
          phaseTimingsMs: { dbInitMs: 1.1 },
          storage: {
            dbBytes: 8192,
            blobBytes: 2048,
            capacityBlocked: false,
          },
          outbox: {
            configuredHubUrl: hub1.baseUrl,
            pendingCount: 0,
            pendingBytes: 0,
            ackedCount: 15,
            lastSyncAt: t2,
          },
          harnesses: catalog.harnesses,
          transcriptGapsCount: 0,
        },
      });

      const ingestRes = await client1.api.v2.ingest.batch.$post(
        { json: batch },
        { headers: bearer(INGEST_TOKEN) },
      );
      assert.equal(ingestRes.status, 200);
      if (ingestRes.status === 200) {
        const ack = await ingestRes.json();
        assert.equal(ack.unconfirmed.length, 0);
        assert.equal(ack.conflicts.length, 0);
      }

      // 2. Gracefully stop Hub #1 with SIGTERM and verify clean exit + persisted SQLite file.
      const exit1 = await hub1.stopGracefully();
      assert.equal(exit1.code, 0);
      assert.equal(exit1.signal, null);
      assert.equal(existsSync(dbPath), true);

      // 3. Restart Hub #2 reusing the exact same STAR_HUB_DB_PATH.
      const hub2 = await startBuiltHubServer({
        dbPath,
        ingestToken: INGEST_TOKEN,
        readToken: READ_TOKEN,
      });
      activeStop = hub2.forceKill;

      const client2 = hc<HubApi>(hub2.baseUrl);
      const health2 = await client2.healthz.$get();
      assert.equal(health2.status, 200);
      assert.deepStrictEqual(await health2.json(), { status: "ok" });

      // 4. Read back all archived entities by ID from restarted Hub with READ_TOKEN.
      const diagRes = await client2.api.v2.diagnostics.$get(undefined, {
        headers: bearer(READ_TOKEN),
      });
      assert.equal(diagRes.status, 200);
      if (diagRes.status === 200) {
        const diag = await diagRes.json();
        assert.equal(diag.storage.sessionsCount, 1);
        assert.equal(diag.storage.turnsCount, 2);
        assert.equal(diag.storage.transcriptEntriesCount, 3);
        assert.ok(
          (diag.storage.compressedBlobBytes ?? Infinity) <
            diag.storage.blobBytes,
        );
        assert.equal(diag.nodes[0]?.nodeId, "node-e2e-1");
        assert.equal(diag.nodes[0]?.lastHeartbeatAt, t2);
      }

      const nodeRes = await client2.api.v2.nodes[":nodeId"].$get(
        { param: { nodeId: "node-e2e-1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(nodeRes.status, 200);
      if (nodeRes.status === 200) {
        const nodeDetail = await nodeRes.json();
        assert.equal(nodeDetail.catalog?.models.length, 2);
        assert.equal(nodeDetail.quotaSnapshots.length, 1);
        assert.equal(nodeDetail.sessions[0]?.summaryStatus, "closed");
      }

      const sessionRes = await client2.api.v2.sessions[":sessionId"].$get(
        { param: { sessionId: "ses_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(sessionRes.status, 200);
      if (sessionRes.status === 200) {
        const sessionDetail = await sessionRes.json();
        assert.equal(sessionDetail.session.summaryStatus, "closed");
        assert.equal(sessionDetail.turnsCount, 2);
        assert.equal(sessionDetail.latestTurn?.turnId, "trn_e2e_2");
        assert.equal(sessionDetail.latestTurn?.status, "interrupted");
        assert.equal(sessionDetail.toolCallsCount, 2);
        assert.equal(sessionDetail.transcriptEntriesCount, 3);
        assert.equal(sessionDetail.transcriptGapsCount, 0);
        assert.equal(sessionDetail.milestonesCount, 1);
        assert.equal(sessionDetail.usageLedgerCount, 1);
      }

      const sesTurnsRes = await client2.api.v2.sessions[
        ":sessionId"
      ].turns.$get(
        { param: { sessionId: "ses_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(sesTurnsRes.status, 200);
      if (sesTurnsRes.status === 200) {
        const sesTurns = await sesTurnsRes.json();
        assert.equal(sesTurns.items[0]?.status, "completed");
        assert.equal(sesTurns.items[1]?.status, "interrupted");
      }

      const sesToolsRes = await client2.api.v2.sessions[
        ":sessionId"
      ].tools.$get(
        { param: { sessionId: "ses_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(sesToolsRes.status, 200);
      if (sesToolsRes.status === 200) {
        const sesTools = await sesToolsRes.json();
        assert.equal(
          sesTools.items.find((tc) => tc.toolCallId === "tc_e2e_c")
            ?.parentToolCallId,
          "tc_e2e_p",
        );
      }

      const sesLedgerRes = await client2.api.v2.sessions[
        ":sessionId"
      ].ledger.$get(
        { param: { sessionId: "ses_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(sesLedgerRes.status, 200);
      if (sesLedgerRes.status === 200) {
        const sesLedger = await sesLedgerRes.json();
        assert.equal(
          sesLedger.items[0]?.cost?.source,
          "harness_reported_estimate",
        );
      }

      const turnRes = await client2.api.v2.turns[":turnId"].$get(
        { param: { turnId: "trn_e2e_2" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(turnRes.status, 200);
      if (turnRes.status === 200) {
        const turnDetail = await turnRes.json();
        assert.equal(turnDetail.sessionContext.sessionId, "ses_e2e_1");
        assert.equal(turnDetail.sessionContext.lifecycle, "closed");
        assert.equal(turnDetail.turn.status, "interrupted");
        assert.equal(turnDetail.turn.hasTranscriptGap, true);
      }

      const sesMilRes = await client2.api.v2.sessions[
        ":sessionId"
      ].milestones.$get(
        { param: { sessionId: "ses_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(sesMilRes.status, 200);
      if (sesMilRes.status === 200) {
        const sesMil = await sesMilRes.json();
        assert.equal(sesMil.milestones[0]?.milestoneId, "mil_e2e_1");
      }

      const trn1MilRes = await client2.api.v2.turns[":turnId"].milestones.$get(
        { param: { turnId: "trn_e2e_1" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(trn1MilRes.status, 200);
      if (trn1MilRes.status === 200) {
        const trn1Mil = await trn1MilRes.json();
        assert.equal(trn1Mil.milestones[0]?.milestoneId, "mil_e2e_1");
      }

      const thoughtRead = await client2.api.v2["transcript-entries"][
        ":entryId"
      ].$get(
        { param: { entryId: "ent_e2e_thought" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(thoughtRead.status, 200);
      if (thoughtRead.status === 200) {
        const rec = await thoughtRead.json();
        assert.equal(rec.contentText, thoughtText);
        assert.deepStrictEqual(rec.vendorE2eMeta, {
          tag: "persisted",
          count: 7,
        });
      }

      const attRead = await client2.api.v2.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_e2e_bin" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(attRead.status, 200);
      assert.equal(attRead.headers.get("x-content-sha256"), binaryHash);
      const readBytes = Buffer.from(await attRead.arrayBuffer());
      assert.equal(Buffer.compare(readBytes, binaryAttachment), 0);

      const extAttRead = await client2.api.v2.attachments[":attachmentId"].$get(
        { param: { attachmentId: "att_e2e_ext" } },
        { headers: bearer(READ_TOKEN) },
      );
      assert.equal(extAttRead.status, 422);

      const exit2 = await hub2.stopGracefully();
      assert.equal(exit2.code, 0);
      assert.equal(exit2.signal, null);
      activeStop = undefined;
    },
  );

  void it(
    "refuses to start on a legacy 0.2.0 Hub database without modifying its bytes or creating WAL sidecars",
    { timeout: 15_000 },
    async (t) => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "star-e2e-legacy-hub-"));
      const legacyDbPath = path.join(tempDir, "hub.sqlite");
      t.after(() => {
        rmSync(tempDir, { recursive: true, force: true });
      });

      const legacyBytes = Buffer.from("legacy-0.2.0-inline-attachment-bytes");
      const legacyHash = sha256Hex(legacyBytes);
      const legacyDb = new DatabaseSync(legacyDbPath);
      try {
        legacyDb.exec(`
          CREATE TABLE hub_blobs (
            blob_hash TEXT PRIMARY KEY,
            raw_sha256 TEXT NOT NULL,
            raw_byte_length INTEGER NOT NULL,
            compression TEXT NOT NULL,
            encoding TEXT NOT NULL,
            content BLOB NOT NULL
          ) STRICT;
          CREATE TABLE hub_attachments (
            attachment_id TEXT PRIMARY KEY,
            blob_hash TEXT REFERENCES hub_blobs(blob_hash)
          ) STRICT;
          CREATE TABLE hub_nodes (node_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_quota_snapshots (snapshot_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_sessions (session_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_turns (turn_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_tool_calls (
            session_id TEXT NOT NULL,
            tool_call_id TEXT NOT NULL,
            PRIMARY KEY (session_id, tool_call_id)
          ) STRICT;
          CREATE TABLE hub_transcript_entries (entry_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_milestones (milestone_id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE hub_usage_ledger (ledger_id TEXT PRIMARY KEY) STRICT;
        `);
        legacyDb
          .prepare(
            `INSERT INTO hub_blobs (blob_hash, raw_sha256, raw_byte_length, compression, encoding, content)
             VALUES (?, ?, ?, 'none', 'binary', ?)`,
          )
          .run(legacyHash, legacyHash, legacyBytes.byteLength, legacyBytes);
        legacyDb
          .prepare(
            `INSERT INTO hub_attachments (attachment_id, blob_hash) VALUES (?, ?)`,
          )
          .run("att_legacy_e2e_1", legacyHash);
      } finally {
        legacyDb.close();
      }

      const beforeSha256 = sha256Hex(readFileSync(legacyDbPath));
      const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const child = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          PORT: "0",
          HOST: "127.0.0.1",
          STAR_HUB_DB_PATH: legacyDbPath,
          STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
          STAR_HUB_READ_TOKEN: READ_TOKEN,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const exit = await waitForExit(child, 5000);
      assert.equal(exit.code, 1);
      assert.match(stderr, /LEGACY_HUB_STORAGE_UNSUPPORTED/u);
      assert.equal(existsSync(`${legacyDbPath}-wal`), false);
      assert.equal(existsSync(`${legacyDbPath}-shm`), false);
      const afterSha256 = sha256Hex(readFileSync(legacyDbPath));
      assert.equal(afterSha256, beforeSha256);
    },
  );

  void it(
    "fails fast when required auth tokens are missing or identical",
    { timeout: 15_000 },
    async () => {
      const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const missingEnvChild = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          PORT: "0",
          HOST: "127.0.0.1",
          STAR_HUB_INGEST_TOKEN: "",
          STAR_HUB_READ_TOKEN: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      missingEnvChild.stderr?.setEncoding("utf8");
      missingEnvChild.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const missingExit = await waitForExit(missingEnvChild, 5000);
      assert.equal(missingExit.code, 1);
      assert.match(stderr, /STAR_HUB_INGEST_TOKEN/);

      const sameTokenChild = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          PORT: "0",
          HOST: "127.0.0.1",
          STAR_HUB_INGEST_TOKEN: "identical-token",
          STAR_HUB_READ_TOKEN: "identical-token",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let sameStderr = "";
      sameTokenChild.stderr?.setEncoding("utf8");
      sameTokenChild.stderr?.on("data", (chunk: string) => {
        sameStderr += chunk;
      });
      const sameExit = await waitForExit(sameTokenChild, 5000);
      assert.equal(sameExit.code, 1);
      assert.match(sameStderr, /must be distinct/);
    },
  );
});
