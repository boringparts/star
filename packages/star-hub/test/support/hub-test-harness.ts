import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import {
  archiveFactSchema,
  buildSafeAttachmentExportPath,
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
  type ObservedTarget,
  type QuotaSnapshot,
  type RawCatalog,
  type ToolCall,
  type TranscriptRecord,
  type Turn,
  type UsageLedgerEntry,
  type WorktreeReclamationFactPayload,
} from "@star/protocol";
import { hc } from "hono/client";

export type TestSessionInput = Omit<AgentSession, "allowNestedDispatch"> & {
  readonly allowNestedDispatch?: boolean;
};

export type TestBatchInput = {
  readonly nodeId: string;
  readonly sentAt: string;
  readonly blobs?: readonly HubIngestBlob[];
  readonly attachments?: readonly HubIngestAttachment[];
  readonly sessions?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly session: TestSessionInput;
  }[];
  readonly turns?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly turn: Turn;
    readonly observedTarget?: ObservedTarget;
  }[];
  readonly transcriptEntries?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly entry: TranscriptRecord;
  }[];
  readonly toolCalls?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly toolCall: ToolCall;
  }[];
  readonly milestones?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly milestone: MilestoneEvent;
  }[];
  readonly usageLedger?: readonly {
    readonly factId?: string;
    readonly factHash?: string;
    readonly observedAt?: string;
    readonly entry: UsageLedgerEntry;
  }[];
  readonly quotaSnapshots?: readonly QuotaSnapshot[];
  readonly worktreeReclamations?: readonly {
    readonly factId?: string;
    readonly sessionId: string;
    readonly observedAt: string;
    readonly payload: WorktreeReclamationFactPayload;
  }[];
  readonly catalog?: RawCatalog;
  readonly diagnostics?: DaemonDiagnostics;
};

function makeFact(options: {
  readonly factId?: string | undefined;
  readonly factType: ArchiveFactType;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}): ArchiveFact {
  const subject = canonicalizeValue(options.subject) as Record<string, unknown>;
  const payload = canonicalizeValue(options.payload) as Record<string, unknown>;
  const factId =
    options.factId ??
    `fct_${canonicalSha256({
      factType: options.factType,
      nodeId: options.nodeId,
      observedAt: options.observedAt,
      subject,
      payload,
    }).slice(0, 24)}`;
  const placeholderSha256 =
    "0000000000000000000000000000000000000000000000000000000000000000";
  const normalized = archiveFactSchema.parse({
    factId,
    factType: options.factType,
    nodeId: options.nodeId,
    observedAt: options.observedAt,
    contentSha256: placeholderSha256,
    subject,
    payload,
  });
  const contentSha256 = computeArchiveFactContentSha256({
    factId: normalized.factId,
    factType: normalized.factType,
    nodeId: normalized.nodeId,
    observedAt: normalized.observedAt,
    subject: normalized.subject,
    payload: normalized.payload,
  });
  return {
    ...normalized,
    contentSha256,
  };
}

export function buildTestBatch(input: TestBatchInput): HubIngestBatchRequest {
  const facts: ArchiveFact[] = [];
  for (const att of input.attachments ?? []) {
    facts.push(
      makeFact({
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
    );
  }
  for (const item of input.sessions ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "session_state",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.session.updatedAt,
        subject: { sessionId: item.session.sessionId },
        payload: item.session,
      }),
    );
  }
  for (const item of input.turns ?? []) {
    const turn: Turn =
      item.observedTarget !== undefined
        ? {
            ...item.turn,
            observedTarget: {
              ...item.turn.observedTarget,
              ...item.observedTarget,
            },
          }
        : item.turn;
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "turn_observation",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? turn.endedAt ?? turn.startedAt,
        subject: { sessionId: turn.sessionId, turnId: turn.turnId },
        payload: turn,
      }),
    );
  }
  for (const item of input.toolCalls ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "tool_call_observation",
        nodeId: input.nodeId,
        observedAt:
          item.observedAt ?? item.toolCall.endedAt ?? item.toolCall.startedAt,
        subject: {
          sessionId: item.toolCall.sessionId,
          turnId: item.toolCall.turnId,
          toolCallId: item.toolCall.toolCallId,
        },
        payload: item.toolCall,
      }),
    );
  }
  for (const item of input.transcriptEntries ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "transcript_entry",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          ...(item.entry.turnId !== undefined
            ? { turnId: item.entry.turnId }
            : {}),
          entryId: item.entry.entryId,
        },
        payload: item.entry,
      }),
    );
  }
  for (const item of input.milestones ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "milestone",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.milestone.observedAt,
        subject: {
          sessionId: item.milestone.sessionId,
          ...(item.milestone.turnId !== undefined
            ? { turnId: item.milestone.turnId }
            : {}),
          milestoneId: item.milestone.milestoneId,
        },
        payload: item.milestone,
      }),
    );
  }
  for (const item of input.usageLedger ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "usage_ledger",
        nodeId: input.nodeId,
        observedAt: item.observedAt ?? item.entry.observedAt,
        subject: {
          sessionId: item.entry.sessionId,
          turnId: item.entry.turnId,
          ledgerId: item.entry.ledgerId,
        },
        payload: item.entry,
      }),
    );
  }
  for (const snap of input.quotaSnapshots ?? []) {
    facts.push(
      makeFact({
        factType: "quota_snapshot",
        nodeId: input.nodeId,
        observedAt: snap.observedAt,
        subject: {
          snapshotId: snap.snapshotId,
          harness: snap.harness,
        },
        payload: snap,
      }),
    );
  }
  for (const item of input.worktreeReclamations ?? []) {
    facts.push(
      makeFact({
        factId: item.factId,
        factType: "worktree_reclamation",
        nodeId: input.nodeId,
        observedAt: item.observedAt,
        subject: { sessionId: item.sessionId },
        payload: item.payload,
      }),
    );
  }
  return {
    nodeId: input.nodeId,
    sentAt: input.sentAt,
    blobs: [...(input.blobs ?? [])],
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

export const TEST_INGEST_TOKEN = "star-hub-test-ingest-token";
export const TEST_READ_TOKEN = "star-hub-test-read-token";
export const MULTI_SLASH_MODEL = "vendor/same/id+v #1";
export const LARGE_SECRET_BODY =
  "LARGE-DETAIL-BODY-MUST-NOT-BE-IN-LIST-".repeat(220);

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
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

export type StartedHubServer = {
  readonly baseUrl: string;
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly stop: () => Promise<void>;
};

/**
 * Starts a real built `@star/api/server` process bound to `127.0.0.1:0` with
 * an isolated SQLite DB under `os.tmpdir()`.
 */
export async function startBuiltHubServer(options?: {
  readonly dbPath?: string;
  readonly ingestToken?: string;
  readonly readToken?: string;
}): Promise<StartedHubServer> {
  const ownedDir =
    options?.dbPath === undefined
      ? mkdtempSync(path.join(tmpdir(), "star-hub-api-"))
      : undefined;
  const dbPath = options?.dbPath ?? path.join(ownedDir!, "data", "hub.sqlite");
  const ingestToken = options?.ingestToken ?? TEST_INGEST_TOKEN;
  const readToken = options?.readToken ?? TEST_READ_TOKEN;
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));

  const server = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: dbPath,
        STAR_HUB_INGEST_TOKEN: ingestToken,
        STAR_HUB_READ_TOKEN: readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderrBuffer = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuffer += chunk;
  });

  const cleanup = async () => {
    server.stdout?.destroy();
    server.stderr?.destroy();
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      const exited = await waitForExit(server, 2_000).catch(() => undefined);
      if (
        exited === undefined &&
        server.exitCode === null &&
        server.signalCode === null
      ) {
        server.kill("SIGKILL");
        await waitForExit(server, 2_000).catch(() => undefined);
      }
    }
    server.unref();
    if (ownedDir !== undefined) {
      rmSync(ownedDir, { recursive: true, force: true });
    }
  };

  const onProcessExit = () => {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
    }
  };
  process.once("exit", onProcessExit);

  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const rl = createInterface({ input: server.stdout });
      const timer = setTimeout(() => {
        server.off("close", onEarlyClose);
        rl.close();
        reject(
          new Error(
            `Built Hub server timed out before listening. stderr=${stderrBuffer}`,
          ),
        );
      }, 15_000);

      const onEarlyClose = (
        code: number | null,
        signal: NodeJS.Signals | null,
      ) => {
        clearTimeout(timer);
        rl.close();
        reject(
          new Error(
            `Built Hub server exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuffer}`,
          ),
        );
      };

      rl.on("line", (line) => {
        const match = /http:\/\/[^\s]+:\d+/u.exec(line);
        if (match !== null) {
          clearTimeout(timer);
          server.off("close", onEarlyClose);
          rl.close();
          resolve(match[0]);
        }
      });

      server.once("close", onEarlyClose);
    });

    return {
      baseUrl,
      dbPath,
      ingestToken,
      readToken,
      stop: async () => {
        process.off("exit", onProcessExit);
        await cleanup();
      },
    };
  } catch (error) {
    process.off("exit", onProcessExit);
    await cleanup();
    throw error;
  }
}

export type TrapHttpServer = {
  readonly url: string;
  readonly requestCount: () => number;
  readonly close: () => Promise<void>;
};

/** Starts a local HTTP trap server that counts any accidental fetch to external references. */
export async function startExternalTrapServer(): Promise<TrapHttpServer> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.statusCode = 500;
    res.end("External reference must never be fetched");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for trap server.");
  }

  return {
    url: `http://127.0.0.1:${String(addr.port)}/remote-artifact.log`,
    requestCount: () => hits,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

export type SeededHubDataset = {
  readonly attachmentBytes: Uint8Array;
  readonly attachmentSha256: string;
  readonly attachmentRelPath: string;
  readonly fullThoughtText: string;
  readonly summaryThoughtText: string;
  readonly crossPageEntriesCount: number;
  readonly totalPrimaryNodeEntries: number;
};

/**
 * Populates Hub A via the public `POST /api/v2/ingest/batch` contract with
 * multi-node catalogs, dual-provider same-name models, single-provider & account
 * quota isolation, unknown/lost turns, thought variants, unknown native types,
 * parent/child tool calls, inline & external attachments, and >100 cross-page
 * export records.
 */
export async function seedPrimaryHubDataset(options: {
  readonly baseUrl: string;
  readonly ingestToken: string;
  readonly externalTrapUrl: string;
}): Promise<SeededHubDataset> {
  const client = hc<HubApi>(options.baseUrl);
  const authHeaders = { authorization: `Bearer ${options.ingestToken}` };

  const t0 = "2026-12-13T10:00:00.000Z";
  const t1 = "2026-12-13T10:01:00.000Z";
  const t2 = "2026-12-13T10:02:00.000Z";
  const t3 = "2026-12-13T10:03:00.000Z";
  const t4 = "2026-12-13T10:04:00.000Z";
  const t5 = "2026-12-13T10:05:00.000Z";

  const fullThoughtText = "Detailed internal reasoning text from harness.";
  const summaryThoughtText = "Condensed reasoning summary from harness.";
  const largeBodyBuf = Buffer.from(LARGE_SECRET_BODY, "utf8");
  const largeBodyHash = sha256Hex(largeBodyBuf);
  const fullThoughtBuf = Buffer.from(fullThoughtText, "utf8");
  const fullThoughtHash = sha256Hex(fullThoughtBuf);
  const summaryThoughtBuf = Buffer.from(summaryThoughtText, "utf8");
  const summaryThoughtHash = sha256Hex(summaryThoughtBuf);

  const attachmentBytes = Buffer.concat([
    Buffer.from("STAR-BIN\u0000\u00ff\u00fe", "binary"),
    Buffer.from("offline-verified-attachment-payload-".repeat(80), "utf8"),
  ]);
  const attachmentSha256 = sha256Hex(attachmentBytes);
  const attachmentRelPath = buildSafeAttachmentExportPath(
    "att_hub_bin",
    "report/v1.bin",
  );

  const catalogAlpha: RawCatalog = {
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
      {
        harness: "agy",
        status: "auth_failed",
        message: "Google OAuth login required",
        observedAt: t3,
      },
    ],
    models: [
      {
        harness: "opencode",
        model: MULTI_SLASH_MODEL,
        provider: "star-one",
        displayName: "same/id",
        supportedEfforts: ["low", "high"],
        defaultEffort: "low",
        enabled: true,
        observedAt: t3,
      },
      {
        harness: "opencode",
        model: "star-two/same/id",
        provider: "star-two",
        displayName: "same/id",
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
  };

  // Build 105 transcript entries on ses_cross_page to force multiple export pages (>100 rows & >32 chunk lines).
  const crossPageCount = 105;
  const crossPageBlobBuf = Buffer.from("cross-page-step-entry", "utf8");
  const crossPageBlobHash = sha256Hex(crossPageBlobBuf);
  const crossPageEntries: {
    readonly factHash: string;
    readonly entry: TranscriptRecord;
  }[] = [];
  for (let seq = 1; seq <= crossPageCount; seq += 1) {
    const entryId = `ent_cp_${String(seq).padStart(3, "0")}`;
    const sec = String((seq - 1) % 60).padStart(2, "0");
    const min = String(10 + Math.floor((seq - 1) / 60)).padStart(2, "0");
    const observedAt = `2026-12-13T10:${min}:${sec}.000Z`;
    crossPageEntries.push({
      factHash: sha256Hex(entryId),
      entry: {
        entryId,
        sessionId: "ses_cross_page",
        sequence: seq,
        turnId: "trn_cp_1",
        observedAt,
        source: "harness",
        harness: "codex",
        harnessVersion: "0.177.0",
        kind: "assistant_message",
        role: "standalone",
        contentBlobHash: crossPageBlobHash,
        byteLength: crossPageBlobBuf.byteLength,
        completeness: "complete",
      },
    });
  }

  const batchAlpha: HubIngestBatchRequest = buildTestBatch({
    nodeId: "node-alpha",
    sentAt: t4,
    blobs: [
      {
        blobHash: largeBodyHash,
        byteLength: largeBodyBuf.byteLength,
        encoding: "base64",
        contentBase64: largeBodyBuf.toString("base64"),
      },
      {
        blobHash: fullThoughtHash,
        byteLength: fullThoughtBuf.byteLength,
        encoding: "base64",
        contentBase64: fullThoughtBuf.toString("base64"),
      },
      {
        blobHash: summaryThoughtHash,
        byteLength: summaryThoughtBuf.byteLength,
        encoding: "base64",
        contentBase64: summaryThoughtBuf.toString("base64"),
      },
      {
        blobHash: attachmentSha256,
        byteLength: attachmentBytes.byteLength,
        encoding: "base64",
        contentBase64: attachmentBytes.toString("base64"),
      },
      {
        blobHash: crossPageBlobHash,
        byteLength: crossPageBlobBuf.byteLength,
        encoding: "base64",
        contentBase64: crossPageBlobBuf.toString("base64"),
      },
    ],
    attachments: [
      {
        attachmentId: "att_hub_bin",
        sessionId: "ses_alpha_multi",
        turnId: "trn_alpha_1",
        delivery: "inline_bytes",
        mediaType: "application/octet-stream",
        originalName: "report/v1.bin",
        byteLength: attachmentBytes.byteLength,
        sha256: attachmentSha256,
        blobHash: attachmentSha256,
        relativeExportPath: attachmentRelPath,
      },
      {
        attachmentId: "att_hub_ext",
        sessionId: "ses_alpha_multi",
        turnId: "trn_alpha_2",
        delivery: "external_reference",
        mediaType: "text/plain",
        originalName: "remote-artifact.log",
        externalUri: options.externalTrapUrl,
      },
    ],
    sessions: [
      {
        factHash: sha256Hex("ses_alpha_multi"),
        session: {
          sessionId: "ses_alpha_multi",
          nodeId: "node-alpha",
          lifecycle: "open",
          summaryStatus: "running",
          executionTarget: {
            harness: "opencode",
            model: MULTI_SLASH_MODEL,
            effort: "high",
          },
          effortSelection: "explicit",
          observedTarget: {
            harnessVersion: "2.4.5",
            provider: "star-one",
            model: MULTI_SLASH_MODEL,
            effort: "high",
            nativeSessionId: "oc_alpha_multi",
          },
          workspace: {
            mode: "worktree",
            requestedCwd: "/workspace/demo",
            effectiveCwd: "/data/worktrees/demo/ses_alpha_multi",
            worktreePath: "/data/worktrees/demo/ses_alpha_multi",
            baseCommit: "1111aaaa",
            keepWorktree: true,
            worktreeRetained: true,
          },
          archiveMode: "hub",
          archiveHubUrl: options.baseUrl,
          nativeContextRecoverable: true,
          turnCount: 2,
          latestTurnId: "trn_alpha_2",
          latestTurnStatus: "lost",
          createdAt: t0,
          updatedAt: t2,
        },
      },
      {
        factHash: sha256Hex("ses_alpha_unknown"),
        session: {
          sessionId: "ses_alpha_unknown",
          nodeId: "node-alpha",
          lifecycle: "open",
          summaryStatus: "unknown",
          executionTarget: {
            harness: "codex",
            model: "gpt-5-codex",
          },
          effortSelection: "harness_default",
          observedTarget: {
            harnessVersion: "0.177.0",
            model: "gpt-5-codex-rerouted",
            effort: "medium",
            nativeSessionId: "thr_unknown_1",
          },
          workspace: {
            mode: "inherit",
            requestedCwd: "/workspace/demo",
            effectiveCwd: "/workspace/demo",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          archiveHubUrl: options.baseUrl,
          nativeContextRecoverable: false,
          turnCount: 1,
          latestTurnId: "trn_unknown_1",
          latestTurnStatus: "unknown",
          createdAt: t1,
          updatedAt: t3,
        },
      },
      {
        factHash: sha256Hex("ses_cross_page"),
        session: {
          sessionId: "ses_cross_page",
          nodeId: "node-alpha",
          lifecycle: "closed",
          summaryStatus: "closed",
          executionTarget: {
            harness: "codex",
            model: "gpt-5-codex",
          },
          effortSelection: "harness_default",
          observedTarget: {
            harnessVersion: "0.177.0",
            model: "gpt-5-codex",
          },
          workspace: {
            mode: "inherit",
            requestedCwd: "/workspace/demo",
            effectiveCwd: "/workspace/demo",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          archiveHubUrl: options.baseUrl,
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_cp_1",
          latestTurnStatus: "completed",
          createdAt: t2,
          updatedAt: t4,
          closedAt: t4,
        },
      },
    ],
    turns: [
      {
        factHash: sha256Hex("trn_alpha_1"),
        turn: {
          turnId: "trn_alpha_1",
          sessionId: "ses_alpha_multi",
          turnSeq: 1,
          status: "completed",
          requestedTarget: {
            harness: "opencode",
            model: MULTI_SLASH_MODEL,
            effort: "high",
          },
          effortSelection: "explicit",
          observedTarget: {
            harnessVersion: "2.4.5",
            provider: "star-one",
            model: MULTI_SLASH_MODEL,
            effort: "high",
            nativeSessionId: "oc_alpha_multi",
          },
          promptText: LARGE_SECRET_BODY,
          resultText: LARGE_SECRET_BODY,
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
          sessionId: "ses_alpha_multi",
          turnSeq: 2,
          status: "lost",
          requestedTarget: {
            harness: "opencode",
            model: MULTI_SLASH_MODEL,
            effort: "high",
          },
          effortSelection: "explicit",
          error: {
            code: "process_crashed",
            message: "Worker group exited unexpectedly",
          },
          replyDeliveryStatus: "unknown",
          hasTranscriptGap: true,
          startedAt: t1,
          endedAt: t2,
        },
      },
      {
        factHash: sha256Hex("trn_unknown_1"),
        turn: {
          turnId: "trn_unknown_1",
          sessionId: "ses_alpha_unknown",
          turnSeq: 1,
          status: "unknown",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5-codex",
          },
          effortSelection: "harness_default",
          observedTarget: {
            harnessVersion: "0.177.0",
            model: "gpt-5-codex-rerouted",
            effort: "medium",
          },
          replyDeliveryStatus: "pending",
          hasTranscriptGap: false,
          startedAt: t1,
        },
      },
      {
        factHash: sha256Hex("trn_cp_1"),
        turn: {
          turnId: "trn_cp_1",
          sessionId: "ses_cross_page",
          turnSeq: 1,
          status: "completed",
          requestedTarget: {
            harness: "codex",
            model: "gpt-5-codex",
          },
          effortSelection: "harness_default",
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: t2,
          endedAt: t4,
        },
      },
    ],
    toolCalls: [
      {
        factHash: sha256Hex("tc_alpha_parent"),
        toolCall: {
          toolCallId: "tc_alpha_parent",
          sessionId: "ses_alpha_multi",
          turnId: "trn_alpha_1",
          toolName: "run_code",
          status: "completed",
          startedAt: t0,
          endedAt: t1,
          durationMs: 140,
          completeness: "complete",
        },
      },
      {
        factHash: sha256Hex("tc_alpha_child"),
        toolCall: {
          toolCallId: "tc_alpha_child",
          sessionId: "ses_alpha_multi",
          turnId: "trn_alpha_1",
          parentToolCallId: "tc_alpha_parent",
          toolName: "tools.read",
          status: "completed",
          startedAt: t0,
          endedAt: t1,
          durationMs: 30,
          completeness: "truncated_by_harness",
        },
      },
    ],
    transcriptEntries: [
      {
        factHash: sha256Hex("ent_alpha_thought"),
        entry: {
          entryId: "ent_alpha_thought",
          sessionId: "ses_alpha_multi",
          sequence: 1,
          turnId: "trn_alpha_1",
          observedAt: t0,
          source: "harness",
          harness: "opencode",
          harnessVersion: "2.4.5",
          kind: "thought",
          role: "standalone",
          contentBlobHash: fullThoughtHash,
          byteLength: fullThoughtBuf.byteLength,
          completeness: "complete",
        },
      },
      {
        factHash: sha256Hex("ent_alpha_thought_summary"),
        entry: {
          entryId: "ent_alpha_thought_summary",
          sessionId: "ses_alpha_multi",
          sequence: 2,
          turnId: "trn_alpha_1",
          observedAt: t0,
          source: "harness",
          harness: "opencode",
          harnessVersion: "2.4.5",
          kind: "thought_summary",
          role: "standalone",
          contentBlobHash: summaryThoughtHash,
          byteLength: summaryThoughtBuf.byteLength,
          completeness: "complete",
        },
      },
      {
        factHash: sha256Hex("ent_alpha_msg"),
        entry: {
          entryId: "ent_alpha_msg",
          sessionId: "ses_alpha_multi",
          sequence: 3,
          turnId: "trn_alpha_1",
          observedAt: t1,
          source: "harness",
          harness: "opencode",
          harnessVersion: "2.4.5",
          kind: "assistant_message",
          role: "final",
          contentBlobHash: largeBodyHash,
          byteLength: largeBodyBuf.byteLength,
          completeness: "truncated_by_harness",
          omittedBytes: 4096,
        },
      },
      {
        factHash: sha256Hex("ent_alpha_att"),
        entry: {
          entryId: "ent_alpha_att",
          sessionId: "ses_alpha_multi",
          sequence: 4,
          turnId: "trn_alpha_1",
          observedAt: t1,
          source: "harness",
          harness: "opencode",
          kind: "attachment",
          role: "standalone",
          contentBlobHash: attachmentSha256,
          byteLength: attachmentBytes.byteLength,
          completeness: "complete",
          attachment: {
            attachmentId: "att_hub_bin",
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: "report/v1.bin",
            byteLength: attachmentBytes.byteLength,
            sha256: attachmentSha256,
            relativeExportPath: attachmentRelPath,
          },
        },
      },
      {
        factHash: sha256Hex("ent_alpha_gap"),
        entry: {
          entryId: "ent_alpha_gap",
          sessionId: "ses_alpha_multi",
          sequence: 5,
          turnId: "trn_alpha_2",
          observedAt: t2,
          source: "star",
          kind: "gap",
          role: "gap",
          byteLength: 0,
          completeness: "missing_gap",
          summary: "Lost output after process crash",
        },
      },
      {
        factHash: sha256Hex("ent_alpha_ext"),
        entry: {
          entryId: "ent_alpha_ext",
          sessionId: "ses_alpha_multi",
          sequence: 6,
          turnId: "trn_alpha_2",
          observedAt: t2,
          source: "harness",
          harness: "opencode",
          kind: "attachment",
          role: "standalone",
          byteLength: 0,
          completeness: "complete",
          attachment: {
            attachmentId: "att_hub_ext",
            delivery: "external_reference",
            mediaType: "text/plain",
            originalName: "remote-artifact.log",
            externalUri: options.externalTrapUrl,
          },
        },
      },
      {
        factHash: sha256Hex("ent_unknown_counts_only"),
        entry: {
          entryId: "ent_unknown_counts_only",
          sessionId: "ses_alpha_unknown",
          sequence: 1,
          turnId: "trn_unknown_1",
          observedAt: t1,
          source: "harness",
          harness: "codex",
          harnessVersion: "0.177.0",
          kind: "thought",
          role: "standalone",
          byteLength: 0,
          completeness: "empty",
          nativePayload: { reasoningTokensOnly: 55 },
        },
      },
      {
        factHash: sha256Hex("ent_unknown_native_other"),
        entry: {
          entryId: "ent_unknown_native_other",
          sessionId: "ses_alpha_unknown",
          sequence: 2,
          turnId: "trn_unknown_1",
          observedAt: t3,
          source: "harness",
          harness: "codex",
          harnessVersion: "0.177.0",
          kind: "native_other",
          nativeType: "codex.vendor_telemetry",
          nativeItemId: "item_telemetry_1",
          role: "standalone",
          byteLength: 0,
          completeness: "unknown",
          nativePayload: { rawSignal: "throttled", retryAfterSec: 15 },
          vendorExtensionTag: { tier: "custom", preserved: true },
        },
      },
      ...crossPageEntries,
    ],
    milestones: [
      {
        factHash: sha256Hex("mil_alpha_created"),
        milestone: {
          milestoneId: "mil_alpha_created",
          sessionId: "ses_alpha_multi",
          sequence: 1,
          kind: "session.created",
          observedAt: t0,
          summary: "Session ses_alpha_multi created",
        },
      },
      {
        factHash: sha256Hex("mil_alpha_t1"),
        milestone: {
          milestoneId: "mil_alpha_t1",
          sessionId: "ses_alpha_multi",
          sequence: 2,
          turnId: "trn_alpha_1",
          kind: "turn.accepted",
          observedAt: t0,
          summary: "Turn 1 accepted",
        },
      },
      {
        factHash: sha256Hex("mil_alpha_t2"),
        milestone: {
          milestoneId: "mil_alpha_t2",
          sessionId: "ses_alpha_multi",
          sequence: 3,
          turnId: "trn_alpha_2",
          kind: "turn.status_changed",
          turnStatus: "lost",
          observedAt: t2,
          summary: "Turn 2 lost",
        },
      },
      {
        factHash: sha256Hex("mil_alpha_closed"),
        milestone: {
          milestoneId: "mil_alpha_closed",
          sessionId: "ses_alpha_multi",
          sequence: 4,
          kind: "session.closed",
          observedAt: t4,
          summary: "Session ses_alpha_multi closed",
        },
      },
    ],
    usageLedger: [
      {
        factHash: sha256Hex("ldg_alpha_1"),
        entry: {
          ledgerId: "ldg_alpha_1",
          nodeId: "node-alpha",
          sessionId: "ses_alpha_multi",
          turnId: "trn_alpha_1",
          harness: "opencode",
          harnessVersion: "2.4.5",
          provider: "star-one",
          model: MULTI_SLASH_MODEL,
          observedAt: t1,
          tokens: {
            inputTokens: 200,
            cachedInputTokens: 50,
            outputTokens: 60,
            reasoningOutputTokens: 25,
            totalTokens: 260,
          },
          cost: {
            rawAmount: 0.0032,
            currency: "USD",
            source: "harness_reported_actual",
          },
          quotaSnapshotId: "qsn_alpha_oc",
        },
      },
      {
        factHash: sha256Hex("ldg_unknown_1"),
        entry: {
          ledgerId: "ldg_unknown_1",
          nodeId: "node-alpha",
          sessionId: "ses_alpha_unknown",
          turnId: "trn_unknown_1",
          harness: "codex",
          harnessVersion: "0.177.0",
          model: "gpt-5-codex-rerouted",
          observedAt: t3,
          tokens: {
            inputTokens: 40,
            reasoningOutputTokens: 55,
            outputTokens: 0,
            totalTokens: 95,
          },
          usageIncomplete: true,
          quotaSnapshotId: "qsn_alpha_codex",
        },
      },
    ],
    quotaSnapshots: [
      {
        snapshotId: "qsn_alpha_codex",
        nodeId: "node-alpha",
        harness: "codex",
        observedAt: t4,
        windows: [
          {
            scope: "account",
            windowKey: "primary_5h",
            windowDurationMins: 300,
            usedPercent: 32,
            remainingPercent: 68,
            resetsAt: t5,
          },
        ],
      },
      {
        snapshotId: "qsn_alpha_oc",
        nodeId: "node-alpha",
        harness: "opencode",
        observedAt: t4,
        rateLimitError: "star-one approaching rolling threshold",
        windows: [
          {
            scope: "provider",
            provider: "star-one",
            windowKey: "rolling",
            usedPercent: 60,
            limited: false,
            resetsAt: t5,
          },
        ],
      },
      {
        snapshotId: "qsn_alpha_agy",
        nodeId: "node-alpha",
        harness: "agy",
        observedAt: t4,
        authError: "OAuth token expired",
        windows: [],
      },
    ],
    catalog: catalogAlpha,
    diagnostics: {
      nodeId: "node-alpha",
      pid: 9001,
      startedAt: t0,
      observedAt: t4,
      tracingEnabled: false,
      workerPool: {
        hits: 7,
        misses: 2,
        evictions: 1,
        managedProcesses: [
          {
            pid: 9102,
            harness: "opencode",
            activeSessions: 1,
          },
        ],
      },
      phaseTimingsMs: { dispatchMs: 12.5, dbSyncMs: 3.1 },
      storage: {
        dbBytes: 32_768,
        blobBytes: 8_192,
        availableDiskBytes: 50_000_000,
        capacityBlocked: false,
      },
      outbox: {
        configuredHubUrl: options.baseUrl,
        pendingCount: 3,
        pendingBytes: 1_536,
        ackedCount: 28,
        lastSyncAt: t4,
        lastSyncError: "Transient timeout on previous attempt",
      },
      harnesses: catalogAlpha.harnesses,
      transcriptGapsCount: 1,
    },
  });

  const batchBeta: HubIngestBatchRequest = buildTestBatch({
    nodeId: "node-beta",
    sentAt: t5,
    blobs: [],
    attachments: [],
    sessions: [
      {
        factHash: sha256Hex("ses_beta_1"),
        session: {
          sessionId: "ses_beta_1",
          nodeId: "node-beta",
          lifecycle: "open",
          summaryStatus: "idle",
          executionTarget: {
            harness: "mcode",
            model: "minimax/m2",
          },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: "/workspace/beta",
            effectiveCwd: "/workspace/beta",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_beta_1",
          latestTurnStatus: "completed",
          createdAt: t3,
          updatedAt: t5,
        },
      },
    ],
    turns: [
      {
        factHash: sha256Hex("trn_beta_1"),
        turn: {
          turnId: "trn_beta_1",
          sessionId: "ses_beta_1",
          turnSeq: 1,
          status: "completed",
          requestedTarget: {
            harness: "mcode",
            model: "minimax/m2",
          },
          effortSelection: "harness_default",
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: t3,
          endedAt: t5,
        },
      },
    ],
    toolCalls: [],
    transcriptEntries: [
      {
        factHash: sha256Hex("ent_beta_1"),
        entry: {
          entryId: "ent_beta_1",
          sessionId: "ses_beta_1",
          sequence: 1,
          turnId: "trn_beta_1",
          observedAt: t5,
          source: "star",
          kind: "user_prompt",
          role: "standalone",
          contentText: "Run beta check",
          byteLength: 14,
          completeness: "complete",
        },
      },
    ],
    milestones: [],
    usageLedger: [],
    quotaSnapshots: [],
    catalog: {
      nodeId: "node-beta",
      observedAt: t5,
      harnesses: [
        {
          harness: "mcode",
          status: "ready",
          version: "0.8.8",
          observedAt: t5,
        },
      ],
      models: [
        {
          harness: "mcode",
          model: "minimax/m2",
          provider: "minimax",
          supportedEfforts: [],
          enabled: true,
          observedAt: t5,
        },
      ],
    },
    diagnostics: {
      nodeId: "node-beta",
      pid: 9200,
      startedAt: t3,
      observedAt: t5,
      tracingEnabled: false,
      workerPool: {
        hits: 1,
        misses: 1,
        evictions: 0,
        managedProcesses: [],
      },
      phaseTimingsMs: { dispatchMs: 5 },
      storage: {
        dbBytes: 4_096,
        blobBytes: 512,
        capacityBlocked: true,
      },
      outbox: {
        configuredHubUrl: options.baseUrl,
        pendingCount: 0,
        pendingBytes: 0,
        ackedCount: 4,
        lastSyncAt: t5,
      },
      harnesses: [
        {
          harness: "mcode",
          status: "ready",
          version: "0.8.8",
          observedAt: t5,
        },
      ],
      transcriptGapsCount: 0,
    },
  });

  for (const batch of [batchAlpha, batchBeta]) {
    const res = await client.api.v2.ingest.batch.$post(
      { json: batch },
      { headers: authHeaders },
    );
    if (res.status !== 200) {
      const errText = await res.text().catch(() => "");
      throw new Error(
        `Failed to seed primary Hub: HTTP ${String(res.status)} ${errText}`,
      );
    }
    const ack = await res.json();
    if (ack.unconfirmed.length > 0 || ack.conflicts.length > 0) {
      throw new Error(
        `Unexpected unconfirmed/conflicts seeding primary Hub: ${JSON.stringify(ack)}`,
      );
    }
  }

  return {
    attachmentBytes,
    attachmentSha256,
    attachmentRelPath,
    fullThoughtText,
    summaryThoughtText,
    crossPageEntriesCount: crossPageCount,
    totalPrimaryNodeEntries: 8 + crossPageCount,
  };
}

/** Seeds Hub B with distinct data (`node-hub-b` only) to prove URL switching / priority. */
export async function seedSecondaryHubDataset(options: {
  readonly baseUrl: string;
  readonly ingestToken: string;
}): Promise<void> {
  const client = hc<HubApi>(options.baseUrl);
  const t0 = "2026-12-13T11:00:00.000Z";
  const batch: HubIngestBatchRequest = buildTestBatch({
    nodeId: "node-hub-b",
    sentAt: t0,
    blobs: [],
    attachments: [],
    sessions: [
      {
        factHash: sha256Hex("ses_hub_b_1"),
        session: {
          sessionId: "ses_hub_b_1",
          nodeId: "node-hub-b",
          lifecycle: "open",
          summaryStatus: "created",
          executionTarget: { harness: "codex", model: "gpt-5-codex" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: "/workspace/hub-b",
            effectiveCwd: "/workspace/hub-b",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          nativeContextRecoverable: false,
          turnCount: 0,
          createdAt: t0,
          updatedAt: t0,
        },
      },
    ],
    turns: [],
    toolCalls: [],
    transcriptEntries: [],
    milestones: [],
    usageLedger: [],
    quotaSnapshots: [],
    catalog: {
      nodeId: "node-hub-b",
      observedAt: t0,
      harnesses: [
        {
          harness: "codex",
          status: "ready",
          version: "0.177.0",
          observedAt: t0,
        },
      ],
      models: [
        {
          harness: "codex",
          model: "gpt-5-codex",
          supportedEfforts: ["high"],
          enabled: true,
          observedAt: t0,
        },
      ],
    },
  });

  const res = await client.api.v2.ingest.batch.$post(
    { json: batch },
    { headers: { authorization: `Bearer ${options.ingestToken}` } },
  );
  if (res.status !== 200) {
    throw new Error(`Failed to seed secondary Hub: HTTP ${String(res.status)}`);
  }
}
