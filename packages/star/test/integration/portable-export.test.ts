import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "@boringparts/star/client";
import type { HubApi } from "@star/api/rpc";
import {
  archiveExportRecordSchema,
  LOCAL_IPC_PROTOCOL_VERSION,
  portableExportRecordSchema,
  type ArchiveExportRecord,
  type PortableExportRecord,
} from "@star/protocol";
import { deliverArchiveExportBundleToDirectory } from "@star/protocol/export-delivery";
import { hc } from "hono/client";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const TEST_HUB_INGEST_TOKEN = "portable-export-ingest-token";
const TEST_HUB_READ_TOKEN = "portable-export-read-token";

type StructuredEnvelope<T> = {
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
};

function parseStructured<T>(raw: string): StructuredEnvelope<T> {
  return JSON.parse(raw) as StructuredEnvelope<T>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function readJsonlRecords(transcriptPath: string): PortableExportRecord[] {
  const raw = readFileSync(transcriptPath, "utf8");
  if (raw.length === 0) {
    return [];
  }
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => portableExportRecordSchema.parse(JSON.parse(line)));
}

function readArchiveTranscriptRecords(
  archivePath: string,
): Extract<ArchiveExportRecord, { readonly recordType: "transcript_entry" }>[] {
  const raw = readFileSync(archivePath, "utf8");
  if (raw.length === 0) {
    return [];
  }
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
    .filter(
      (
        record,
      ): record is Extract<
        ArchiveExportRecord,
        { readonly recordType: "transcript_entry" }
      > => record.recordType === "transcript_entry",
    )
    .toSorted((left, right) => left.sequence - right.sequence);
}

function projectCommonTranscriptShape(
  record:
    | PortableExportRecord
    | Extract<ArchiveExportRecord, { readonly recordType: "transcript_entry" }>,
): Record<string, unknown> {
  return {
    entryId: record.entryId,
    sessionId: record.sessionId,
    sequence: record.sequence,
    turnId: record.turnId,
    observedAt: record.observedAt,
    source: record.source,
    harness: record.harness,
    harnessVersion: record.harnessVersion,
    kind: record.kind,
    nativeType: record.nativeType,
    nativeItemId: record.nativeItemId,
    toolCallId: record.toolCallId,
    parentToolCallId: record.parentToolCallId,
    role: record.role,
    contentBlobHash: record.contentBlobHash,
    replacesEquivalentEntryIds: record.replacesEquivalentEntryIds,
    byteLength: record.byteLength,
    completeness: record.completeness,
    omittedBytes: record.omittedBytes,
    summary: record.summary,
    attachment: record.attachment,
    contentText: record.contentText,
    nativePayload: record.nativePayload,
  };
}

async function startTempHubServer(t: {
  readonly after: (fn: () => void | Promise<void>) => void;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const hubDir = mkdtempSync(path.join(tmpdir(), "star-export-hub-"));
  const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const proc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", hubEntry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: path.join(hubDir, "hub.sqlite"),
        STAR_HUB_INGEST_TOKEN: TEST_HUB_INGEST_TOKEN,
        STAR_HUB_READ_TOKEN: TEST_HUB_READ_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stopped = false;
  const stop = async () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (proc.exitCode === null) {
      proc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          resolve();
        }, 5000);
        proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    rmSync(hubDir, { recursive: true, force: true });
  };

  t.after(stop);

  let stderrBuf = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });

  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(`Temporary Hub did not start in time. stderr=${stderrBuf}`),
        ),
      15_000,
    );
    const rl = createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(match[1]);
      }
    });
    proc.once("close", (code) => {
      clearTimeout(timer);
      rl.close();
      reject(
        new Error(
          `Temporary Hub exited early (${String(code)}). stderr=${stderrBuf}`,
        ),
      );
    });
  });

  return { baseUrl, stop };
}

async function waitForHubSessionSynced(options: {
  readonly hubUrl: string;
  readonly sessionId: string;
  readonly expectedEntriesCount: number;
  readonly expectedLifecycle: string;
}): Promise<void> {
  const client = hc<HubApi>(options.hubUrl);
  const headers = { authorization: `Bearer ${TEST_HUB_READ_TOKEN}` };
  const deadline = Date.now() + 20_000;
  let lastDetail = "";
  while (Date.now() < deadline) {
    const res = await client.api.v2.sessions[":sessionId"].$get(
      { param: { sessionId: options.sessionId } },
      { headers },
    );
    if (res.status === 200) {
      const detail = await res.json();
      lastDetail = `lifecycle=${detail.session.lifecycle} entries=${String(detail.transcriptEntriesCount)}`;
      if (
        detail.session.lifecycle === options.expectedLifecycle &&
        detail.transcriptEntriesCount === options.expectedEntriesCount
      ) {
        return;
      }
    } else {
      lastDetail = `status=${String(res.status)}`;
    }
    await new Promise((r) => setTimeout(r, 75));
  }
  throw new Error(
    `Timed out waiting for Hub sync of ${options.sessionId}: ${lastDetail}`,
  );
}

async function startTempTrapServer(t: {
  readonly after: (fn: () => void | Promise<void>) => void;
}): Promise<{
  readonly url: string;
  readonly getHits: () => number;
}> {
  let hits = 0;
  const server = http.createServer((_req, res) => {
    hits += 1;
    res.statusCode = 500;
    res.end("external reference must never be fetched");
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address() as { readonly port: number };
  return {
    url: `http://127.0.0.1:${String(addr.port)}/external/asset.bin`,
    getHits: () => hits,
  };
}

async function exportFromHubViaSharedDelivery(options: {
  readonly hubUrl: string;
  readonly sessionId: string;
  readonly outputDir: string;
  readonly cwd: string;
  readonly strict?: boolean | undefined;
}) {
  const client = hc<HubApi>(options.hubUrl);
  const headers = { authorization: `Bearer ${TEST_HUB_READ_TOKEN}` };
  const exportRes = await client.api.v2.export.execution.$get(
    { query: { sessionId: options.sessionId } },
    { headers },
  );
  assert.equal(exportRes.status, 200);
  assert.ok(exportRes.body !== null);

  return await deliverArchiveExportBundleToDirectory({
    stream: exportRes.body,
    outputDir: options.outputDir,
    exportKind: "execution_window",
    cwd: options.cwd,
    ...(options.strict !== undefined ? { strict: options.strict } : {}),
    fetchAttachment: async (att, signal) => {
      const attRes = await client.api.v2.attachments[":attachmentId"].$get(
        { param: { attachmentId: att.attachmentId } },
        {
          headers,
          ...(signal !== undefined ? { init: { signal } } : {}),
        },
      );
      assert.equal(attRes.status, 200);
      assert.ok(attRes.body !== null);
      const declaredLen = attRes.headers.get("content-length")?.trim();
      const headerSha = attRes.headers
        .get("x-content-sha256")
        ?.trim()
        .toLowerCase();
      return {
        bytes: attRes.body,
        ...(declaredLen !== undefined && /^\d+$/u.test(declaredLen)
          ? { byteLength: Number(declaredLen) }
          : {}),
        ...(headerSha !== undefined && headerSha.length > 0
          ? { sha256: headerSha }
          : {}),
      };
    },
  });
}

async function createMockSocketDaemon(options: {
  readonly socketPath: string;
  readonly handleRequest: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => void;
}): Promise<() => Promise<void>> {
  const server = http.createServer(options.handleRequest);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => resolve());
  });
  return async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

void describe("Unified portable offline export across local daemon and Hub", () => {
  void it(
    "matches local SDK/CLI exports and Hub exports line-by-line & byte-for-byte, isolates local_only/empty/unarchived sessions, handles --strict & notFound, and survives offline relocation",
    { timeout: 90_000 },
    async (t) => {
      const hub = await startTempHubServer(t);
      const trap = await startTempTrapServer(t);

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: TEST_HUB_INGEST_TOKEN,
            STAR_HUB_SYNC_INTERVAL_MS: "50",
          },
        },
        async (envCtx) => {
          const paths = resolveStarPaths(envCtx.env, envCtx.repoDir);
          const nodeId = envCtx.env.STAR_NODE_NAME ?? "node-export";
          const storage = new StarStorage({
            dbPath: paths.dbPath,
            stateDir: paths.stateDir,
            nodeId,
            minFreeDiskBytes: 0,
          });

          const attBytes1 = Buffer.from(
            "inline binary attachment 1\u0000\xff",
            "binary",
          );
          const attBytes2 = Buffer.from("colliding name attachment 2", "utf8");

          let syncedSessionId = "";
          let cleanStrictSessionId = "";
          let partialInterruptedSessionId = "";
          let truncatedGapSessionId = "";
          let openSessionId = "";
          let localOnlySessionId = "";
          let emptySessionId = "";
          let expectedSyncedEntries = 0;

          try {
            const emptyRes = storage.acceptCreate({
              sessionId: "ses_export_empty",
              requestHash: "req_export_empty",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "local_only",
            });
            assert.equal(emptyRes.kind, "accepted");
            if (emptyRes.kind !== "accepted") return;
            emptySessionId = emptyRes.session.sessionId;

            const syncedInvoke = storage.acceptInvoke({
              requestHash: "req_export_synced_t1",
              requestedTarget: {
                harness: "mcode",
                model: "acme/shared-model",
                effort: "high",
              },
              effortSelection: "explicit",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "turn 1 prompt for portable export",
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(syncedInvoke.kind, "accepted");
            if (syncedInvoke.kind !== "accepted") return;
            syncedSessionId = syncedInvoke.session.sessionId;
            const turn1Id = syncedInvoke.turn.turnId;

            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              observedAt: "2026-05-01T00:00:01.000Z",
              source: "harness",
              harness: "mcode",
              harnessVersion: "1.2.3",
              kind: "thought_summary",
              role: "final",
              contentText: "Analyzed workspace state.",
              completeness: "complete",
            });
            storage.upsertToolCall({
              toolCallId: "tc_export_1",
              sessionId: syncedSessionId,
              turnId: turn1Id,
              toolName: "read_file",
              status: "completed",
              completeness: "complete",
              startedAt: "2026-05-01T00:00:02.000Z",
              endedAt: "2026-05-01T00:00:03.000Z",
            });
            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              observedAt: "2026-05-01T00:00:02.500Z",
              source: "harness",
              harness: "mcode",
              kind: "tool_call",
              role: "final",
              toolCallId: "tc_export_1",
              contentText: '{"path":"README.md"}',
              completeness: "complete",
              nativeType: "native_tool_call_v2",
              nativePayload: { rawToolName: "read_file", nested: { ok: true } },
              extraFields: { customTraceKey: "custom-value-1" },
            });
            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              observedAt: "2026-05-01T00:00:03.000Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_inline_one",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "../report?.bin",
                bytes: attBytes1,
              },
            });
            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              observedAt: "2026-05-01T00:00:03.100Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_inline_two",
                delivery: "inline_bytes",
                mediaType: "text/plain",
                originalName: "report?.bin",
                bytes: attBytes2,
              },
            });
            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              observedAt: "2026-05-01T00:00:03.200Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_ext_one",
                delivery: "external_reference",
                mediaType: "application/octet-stream",
                originalName: "remote.bin",
                externalUri: trap.url,
              },
            });
            storage.appendUsageLedger({
              sessionId: syncedSessionId,
              turnId: turn1Id,
              harness: "mcode",
              observedAt: "2026-05-01T00:00:04.000Z",
              tokens: { inputTokens: 120, outputTokens: 35, totalTokens: 155 },
            });
            storage.settleTurn({
              turnId: turn1Id,
              status: "completed",
              resultText: "Turn 1 completed with attachments.",
              observedTarget: {
                harnessVersion: "1.2.3",
                provider: "acme",
                model: "acme/fallback-model",
                effort: "medium",
                nativeSessionId: "nat_sess_parity_1",
              },
              targetDivergence: {
                requested: {
                  harness: "mcode",
                  model: "acme/shared-model",
                  effort: "high",
                },
                observed: {
                  harnessVersion: "1.2.3",
                  provider: "acme",
                  model: "acme/fallback-model",
                  effort: "medium",
                  nativeSessionId: "nat_sess_parity_1",
                },
                reason: "model_substituted",
              },
              nativeContextRecoverable: true,
            });

            // Turn 2 adds a failed turn + missing_gap entry for gap parity & --strict rejection.
            const t2 = storage.acceptSend({
              sessionId: syncedSessionId,
              requestHash: "req_export_synced_t2",
              prompt: "turn 2 prompt triggering gap and error",
            });
            assert.equal(t2.kind, "accepted");
            if (t2.kind !== "accepted") return;
            const turn2Id = t2.turn.turnId;

            storage.appendTranscriptEntry({
              sessionId: syncedSessionId,
              turnId: turn2Id,
              observedAt: "2026-05-01T00:00:05.000Z",
              source: "star",
              kind: "gap",
              role: "gap",
              completeness: "missing_gap",
              omittedBytes: 512,
              contentText: "Synthetic gap marker for parity verification.",
            });
            storage.settleTurn({
              turnId: turn2Id,
              status: "failed",
              error: {
                code: "harness_error",
                message: "Turn 2 terminated with structured error",
              },
              hasTranscriptGap: true,
              nativeContextRecoverable: false,
            });
            storage.closeSession(syncedSessionId);
            const syncedTx = storage.listTranscriptPage({
              scope: "session",
              sessionId: syncedSessionId,
              limit: 1000,
            });
            assert.equal(syncedTx.ok, true);
            expectedSyncedEntries = syncedTx.ok
              ? syncedTx.page.items.length
              : 0;

            // Clean gap-free completed session with streaming unknown deltas and started tool call entry.
            const cleanRes = storage.acceptInvoke({
              requestHash: "req_export_clean",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "clean strict check",
              archiveMode: "local_only",
            });
            assert.equal(cleanRes.kind, "accepted");
            if (cleanRes.kind !== "accepted") return;
            cleanStrictSessionId = cleanRes.session.sessionId;
            storage.upsertToolCall({
              toolCallId: "tc_clean_strict_1",
              sessionId: cleanStrictSessionId,
              turnId: cleanRes.turn.turnId,
              toolName: "read_file",
              status: "completed",
              completeness: "complete",
              startedAt: "2026-05-01T00:00:05.500Z",
              endedAt: "2026-05-01T00:00:05.800Z",
            });
            storage.appendTranscriptEntry({
              sessionId: cleanStrictSessionId,
              turnId: cleanRes.turn.turnId,
              observedAt: "2026-05-01T00:00:05.500Z",
              source: "harness",
              harness: "mcode",
              kind: "tool_call",
              role: "standalone",
              toolCallId: "tc_clean_strict_1",
              contentText: '{"path":"package.json"}',
              completeness: "unknown",
            });
            storage.appendTranscriptEntry({
              sessionId: cleanStrictSessionId,
              turnId: cleanRes.turn.turnId,
              observedAt: "2026-05-01T00:00:05.900Z",
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "delta",
              contentText: "All complete ",
              completeness: "unknown",
            });
            storage.appendTranscriptEntry({
              sessionId: cleanStrictSessionId,
              turnId: cleanRes.turn.turnId,
              observedAt: "2026-05-01T00:00:06.000Z",
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "final",
              contentText: "All complete without gaps.",
              completeness: "complete",
            });
            storage.settleTurn({
              turnId: cleanRes.turn.turnId,
              status: "completed",
              resultText: "All complete without gaps.",
              nativeContextRecoverable: true,
            });
            storage.closeSession(cleanStrictSessionId);

            // Session with partial_interrupted delta (no gap entry -> gapsCount=0, complete=false, --strict rejects).
            const partialRes = storage.acceptInvoke({
              requestHash: "req_export_partial",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "partial interrupted check",
              archiveMode: "local_only",
            });
            assert.equal(partialRes.kind, "accepted");
            if (partialRes.kind !== "accepted") return;
            partialInterruptedSessionId = partialRes.session.sessionId;
            storage.appendTranscriptEntry({
              sessionId: partialInterruptedSessionId,
              turnId: partialRes.turn.turnId,
              observedAt: "2026-05-01T00:00:06.100Z",
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "delta",
              contentText: "partial chunk",
              completeness: "partial_interrupted",
            });
            storage.settleTurn({
              turnId: partialRes.turn.turnId,
              status: "interrupted",
              resultText: "partial chunk",
              hasTranscriptGap: false,
              nativeContextRecoverable: true,
            });
            storage.closeSession(partialInterruptedSessionId);

            // Session with truncated_by_harness + omittedBytes (gapsCount=1, complete=false, --strict rejects).
            const truncRes = storage.acceptInvoke({
              requestHash: "req_export_trunc",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "truncated check",
              archiveMode: "local_only",
            });
            assert.equal(truncRes.kind, "accepted");
            if (truncRes.kind !== "accepted") return;
            truncatedGapSessionId = truncRes.session.sessionId;
            storage.appendTranscriptEntry({
              sessionId: truncatedGapSessionId,
              turnId: truncRes.turn.turnId,
              observedAt: "2026-05-01T00:00:06.200Z",
              source: "harness",
              harness: "mcode",
              kind: "thought",
              role: "final",
              contentText: "truncated thought",
              completeness: "truncated_by_harness",
              omittedBytes: 128,
            });
            storage.settleTurn({
              turnId: truncRes.turn.turnId,
              status: "completed",
              resultText: "done with truncation",
              hasTranscriptGap: false,
              nativeContextRecoverable: true,
            });
            storage.closeSession(truncatedGapSessionId);

            // Unarchived open session that syncs to Hub cleanly.
            const openRes = storage.acceptInvoke({
              requestHash: "req_export_open",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "open session unarchived",
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(openRes.kind, "accepted");
            if (openRes.kind !== "accepted") return;
            openSessionId = openRes.session.sessionId;
            storage.settleTurn({
              turnId: openRes.turn.turnId,
              status: "completed",
              resultText: "Open session settled turn.",
              nativeContextRecoverable: true,
            });

            // Local-only session that must never sync to Hub.
            const localRes = storage.acceptInvoke({
              requestHash: "req_export_local_only",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "local only prompt",
              archiveMode: "local_only",
            });
            assert.equal(localRes.kind, "accepted");
            if (localRes.kind !== "accepted") return;
            localOnlySessionId = localRes.session.sessionId;
            storage.appendTranscriptEntry({
              sessionId: localOnlySessionId,
              turnId: localRes.turn.turnId,
              observedAt: "2026-05-01T00:00:07.000Z",
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "final",
              contentText: "Stays local only.",
              completeness: "complete",
            });
            storage.settleTurn({
              turnId: localRes.turn.turnId,
              status: "completed",
              resultText: "Stays local only.",
              nativeContextRecoverable: true,
            });
            storage.closeSession(localOnlySessionId);
          } finally {
            storage.close();
          }

          // Boot daemon via `star list` and wait until Hub receives synced sessions.
          const bootRes = await runSourceCliCommand({
            args: ["list"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(bootRes.exitCode, 0, bootRes.stderr);

          await waitForHubSessionSynced({
            hubUrl: hub.baseUrl,
            sessionId: syncedSessionId,
            expectedEntriesCount: expectedSyncedEntries,
            expectedLifecycle: "closed",
          });
          await waitForHubSessionSynced({
            hubUrl: hub.baseUrl,
            sessionId: openSessionId,
            expectedEntriesCount: 1,
            expectedLifecycle: "open",
          });

          const client = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });

          const exportWorkRoot = mkdtempSync(
            path.join(tmpdir(), "star-export-bundles-"),
          );
          t.after(() => {
            rmSync(exportWorkRoot, { recursive: true, force: true });
          });

          const localCliDir = path.join(exportWorkRoot, "local-cli");
          const localSdkDir = path.join(exportWorkRoot, "local-sdk");
          const hubOutDir = path.join(exportWorkRoot, "hub-out");

          const cliRes = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              syncedSessionId,
              "--out",
              localCliDir,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliRes.exitCode, 0, cliRes.stderr);
          const cliData = parseStructured<{
            readonly sessionId: string;
            readonly outDir: string;
            readonly transcriptPath: string;
            readonly recordsCount: number;
            readonly gapsCount: number;
            readonly complete: boolean;
            readonly inlineAttachmentsDownloaded: number;
            readonly externalReferencesCount: number;
            readonly totalAttachmentBytes: number;
            readonly attachmentPaths: readonly string[];
          }>(cliRes.stdout).data;

          const sdkRes = await client.exportSession({
            sessionId: syncedSessionId,
            outputDir: localSdkDir,
          });
          const hubRes = await exportFromHubViaSharedDelivery({
            hubUrl: hub.baseUrl,
            sessionId: syncedSessionId,
            outputDir: hubOutDir,
            cwd: envCtx.repoDir,
          });

          assert.equal(cliData.sessionId, syncedSessionId);
          assert.equal(sdkRes.sessionId, syncedSessionId);
          assert.equal(cliData.gapsCount, 1);
          assert.equal(sdkRes.gapsCount, 1);
          assert.equal(hubRes.gapsCount, 1);
          assert.equal(cliData.complete, false);
          assert.equal(sdkRes.complete, false);
          assert.equal(hubRes.complete, false);
          assert.equal(cliData.inlineAttachmentsDownloaded, 2);
          assert.equal(cliData.externalReferencesCount, 1);
          assert.equal(
            cliData.totalAttachmentBytes,
            attBytes1.byteLength + attBytes2.byteLength,
          );
          assert.deepStrictEqual(
            cliData.attachmentPaths,
            hubRes.attachmentPaths,
          );
          assert.deepStrictEqual(
            sdkRes.attachmentPaths,
            hubRes.attachmentPaths,
          );
          assert.equal(trap.getHits(), 0);

          const localCliLines = readFileSync(cliData.transcriptPath, "utf8")
            .trimEnd()
            .split("\n");
          const localSdkLines = readFileSync(sdkRes.transcriptPath, "utf8")
            .trimEnd()
            .split("\n");
          const hubTxRecords = readArchiveTranscriptRecords(hubRes.archivePath);
          assert.equal(localCliLines.length, expectedSyncedEntries);
          assert.deepStrictEqual(localCliLines, localSdkLines);
          assert.equal(hubTxRecords.length, localCliLines.length);
          for (const tx of hubTxRecords) {
            assert.equal("usageLedger" in tx, false);
          }
          assert.deepStrictEqual(
            readJsonlRecords(cliData.transcriptPath).map(
              projectCommonTranscriptShape,
            ),
            hubTxRecords.map(projectCommonTranscriptShape),
          );
          for (const relPath of hubRes.attachmentPaths) {
            assert.deepStrictEqual(
              readFileSync(path.join(localCliDir, relPath)),
              readFileSync(path.join(hubOutDir, relPath)),
            );
            assert.deepStrictEqual(
              readFileSync(path.join(localSdkDir, relPath)),
              readFileSync(path.join(hubOutDir, relPath)),
            );
          }

          // Local-only session succeeds locally while Hub holds zero records for it.
          const localOnlyDir = path.join(exportWorkRoot, "local-only");
          const localOnlySdk = await client.exportSession({
            sessionId: localOnlySessionId,
            outputDir: localOnlyDir,
          });
          assert.ok(localOnlySdk.recordsCount >= 2);
          const hubLocalOnlyDir = path.join(exportWorkRoot, "hub-local-only");
          const hubLocalOnly = await exportFromHubViaSharedDelivery({
            hubUrl: hub.baseUrl,
            sessionId: localOnlySessionId,
            outputDir: hubLocalOnlyDir,
            cwd: envCtx.repoDir,
          });
          assert.equal(hubLocalOnly.recordsCount, 0);

          // Unarchived open session exports cleanly too.
          const openExportRes = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              openSessionId,
              "--out",
              path.join(exportWorkRoot, "open-session"),
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(openExportRes.exitCode, 0, openExportRes.stderr);

          // Empty 0-record session produces an empty valid transcript.jsonl with complete=true.
          const emptyExportDir = path.join(exportWorkRoot, "empty-session");
          const emptySdk = await client.exportSession({
            sessionId: emptySessionId,
            outputDir: emptyExportDir,
          });
          assert.equal(emptySdk.recordsCount, 0);
          assert.equal(emptySdk.complete, true);
          assert.equal(readFileSync(emptySdk.transcriptPath, "utf8"), "");

          // Nonexistent session returns structured NOT_FOUND without touching destination.
          const missingDestDir = path.join(exportWorkRoot, "never-created");
          const missingCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              "ses_does_not_exist",
              "--out",
              missingDestDir,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(missingCli.exitCode, 1);
          assert.equal(
            parseStructured<unknown>(missingCli.stderr).variant,
            "notFound",
          );
          assert.equal(existsSync(missingDestDir), false);
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: "ses_does_not_exist",
                outputDir: missingDestDir,
              }),
            (err) => isStarClientError(err) && err.category === "not_found",
          );

          // --strict succeeds on gap-free session and rejects synced gapped session without clobbering existing files.
          const cleanStrictDir = path.join(exportWorkRoot, "strict-clean");
          const cleanStrictRes = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              cleanStrictSessionId,
              "--out",
              cleanStrictDir,
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cleanStrictRes.exitCode, 0, cleanStrictRes.stderr);
          const cleanStrictData = parseStructured<{
            readonly complete: boolean;
            readonly gapsCount: number;
          }>(cleanStrictRes.stdout).data;
          assert.equal(cleanStrictData.complete, true);
          assert.equal(cleanStrictData.gapsCount, 0);

          const cleanStrictSdk = await client.exportSession({
            sessionId: cleanStrictSessionId,
            outputDir: path.join(exportWorkRoot, "strict-clean-sdk"),
            strict: true,
          });
          assert.equal(cleanStrictSdk.complete, true);
          assert.equal(cleanStrictSdk.gapsCount, 0);

          // partial_interrupted reports gapsCount=0, complete=false, and fails --strict / strict: true.
          const partialNonStrictSdk = await client.exportSession({
            sessionId: partialInterruptedSessionId,
            outputDir: path.join(exportWorkRoot, "partial-non-strict"),
          });
          assert.equal(partialNonStrictSdk.gapsCount, 0);
          assert.equal(partialNonStrictSdk.complete, false);
          const partialStrictFailCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              partialInterruptedSessionId,
              "--out",
              path.join(exportWorkRoot, "partial-strict-cli-fail"),
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(partialStrictFailCli.exitCode, 1);
          assert.equal(
            parseStructured<{ readonly code: string }>(
              partialStrictFailCli.stderr,
            ).data.code,
            "EXPORT_INCOMPLETE",
          );
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: partialInterruptedSessionId,
                outputDir: path.join(exportWorkRoot, "partial-strict-sdk-fail"),
                strict: true,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXPORT_INCOMPLETE",
          );

          // truncated_by_harness + omittedBytes reports gapsCount=1, complete=false, and fails --strict / strict: true.
          const truncNonStrictSdk = await client.exportSession({
            sessionId: truncatedGapSessionId,
            outputDir: path.join(exportWorkRoot, "trunc-non-strict"),
          });
          assert.equal(truncNonStrictSdk.gapsCount, 1);
          assert.equal(truncNonStrictSdk.complete, false);
          const truncStrictFailCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              truncatedGapSessionId,
              "--out",
              path.join(exportWorkRoot, "trunc-strict-cli-fail"),
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(truncStrictFailCli.exitCode, 1);
          assert.equal(
            parseStructured<{ readonly code: string }>(
              truncStrictFailCli.stderr,
            ).data.code,
            "EXPORT_INCOMPLETE",
          );
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: truncatedGapSessionId,
                outputDir: path.join(exportWorkRoot, "trunc-strict-sdk-fail"),
                strict: true,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXPORT_INCOMPLETE",
          );

          // --strict on unrelated-only directory rejects gapped session without creating export artifacts or altering unrelated files.
          const strictProtectedDir = path.join(
            exportWorkRoot,
            "strict-unrelated-only",
          );
          mkdirSync(strictProtectedDir, { recursive: true });
          writeFileSync(
            path.join(strictProtectedDir, "unrelated.txt"),
            "unrelated-file-must-survive",
            "utf8",
          );
          const strictFailCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              syncedSessionId,
              "--out",
              strictProtectedDir,
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(strictFailCli.exitCode, 1);
          const strictFailure = parseStructured<{ readonly code: string }>(
            strictFailCli.stderr,
          );
          assert.equal(strictFailure.variant, "conflict");
          assert.equal(strictFailure.data.code, "EXPORT_INCOMPLETE");
          assert.equal(
            existsSync(path.join(strictProtectedDir, "transcript.jsonl")),
            false,
          );
          assert.equal(
            existsSync(path.join(strictProtectedDir, "attachments")),
            false,
          );
          assert.equal(
            readFileSync(
              path.join(strictProtectedDir, "unrelated.txt"),
              "utf8",
            ),
            "unrelated-file-must-survive",
          );

          // Existing empty directory and unrelated-only directory succeed for both non-empty and 0-record (--strict) exports.
          const emptyExistingDir = path.join(
            exportWorkRoot,
            "existing-empty-ok",
          );
          mkdirSync(emptyExistingDir, { recursive: true });
          const emptyDirRes = await client.exportSession({
            sessionId: emptySessionId,
            outputDir: emptyExistingDir,
            strict: true,
          });
          assert.equal(emptyDirRes.recordsCount, 0);
          assert.equal(emptyDirRes.complete, true);
          assert.equal(
            readFileSync(
              path.join(emptyExistingDir, "transcript.jsonl"),
              "utf8",
            ),
            "",
          );
          assert.equal(
            existsSync(path.join(emptyExistingDir, "attachments")),
            false,
          );

          const siblingOnlyDir = path.join(
            exportWorkRoot,
            "existing-sibling-only-ok",
          );
          mkdirSync(siblingOnlyDir, { recursive: true });
          writeFileSync(
            path.join(siblingOnlyDir, "unrelated.txt"),
            "sibling-kept",
            "utf8",
          );
          const siblingEmptyCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              emptySessionId,
              "--out",
              siblingOnlyDir,
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(siblingEmptyCli.exitCode, 0, siblingEmptyCli.stderr);
          assert.equal(
            readFileSync(path.join(siblingOnlyDir, "transcript.jsonl"), "utf8"),
            "",
          );
          assert.equal(
            readFileSync(path.join(siblingOnlyDir, "unrelated.txt"), "utf8"),
            "sibling-kept",
          );
          assert.equal(
            existsSync(path.join(siblingOnlyDir, "attachments")),
            false,
          );

          // Destination conflict protection: refuse overwriting existing transcript.jsonl or attachments (including empty items, unrelated same-name items, and symlinks) for both non-empty and 0-record exports.
          const protectedDir = path.join(exportWorkRoot, "protected-existing");
          mkdirSync(path.join(protectedDir, "attachments"), {
            recursive: true,
          });
          const oldTranscript = '{"preserved":true}\n';
          const oldAttBytes = Buffer.from("existing-attachment-bytes");
          const unrelatedContent = "unrelated-file-must-survive";
          writeFileSync(
            path.join(protectedDir, "transcript.jsonl"),
            oldTranscript,
            "utf8",
          );
          writeFileSync(
            path.join(protectedDir, "attachments", "old.bin"),
            oldAttBytes,
          );
          writeFileSync(
            path.join(protectedDir, "unrelated.txt"),
            unrelatedContent,
            "utf8",
          );

          for (const targetSession of [syncedSessionId, emptySessionId]) {
            for (const useStrict of [false, true]) {
              const conflictCli = await runSourceCliCommand({
                args: [
                  "export",
                  "--session",
                  targetSession,
                  "--out",
                  protectedDir,
                  ...(useStrict ? ["--strict"] : []),
                ],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(conflictCli.exitCode, 1);
              const conflictParsed = parseStructured<{ readonly code: string }>(
                conflictCli.stderr,
              );
              assert.equal(conflictParsed.variant, "conflict");
              assert.equal(
                conflictParsed.data.code,
                "EXPORT_DESTINATION_EXISTS",
              );

              await assert.rejects(
                () =>
                  client.exportSession({
                    sessionId: targetSession,
                    outputDir: protectedDir,
                    ...(useStrict ? { strict: true } : {}),
                  }),
                (err) =>
                  isStarClientError(err) &&
                  err.category === "state_conflict" &&
                  err.code === "EXPORT_DESTINATION_EXISTS",
              );
            }
          }
          assert.equal(
            readFileSync(path.join(protectedDir, "transcript.jsonl"), "utf8"),
            oldTranscript,
          );
          assert.deepStrictEqual(
            readFileSync(path.join(protectedDir, "attachments", "old.bin")),
            oldAttBytes,
          );
          assert.equal(
            readFileSync(path.join(protectedDir, "unrelated.txt"), "utf8"),
            unrelatedContent,
          );

          const conflictTextCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              cleanStrictSessionId,
              "--out",
              protectedDir,
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(conflictTextCli.exitCode, 1);
          assert.match(
            conflictTextCli.stderr,
            /\[EXPORT_DESTINATION_EXISTS\]/u,
          );

          // Protect empty transcript.jsonl, empty attachments/, same-name unrelated file/dir, and symlinked items.
          const emptyFileConflictDir = path.join(
            exportWorkRoot,
            "empty-file-conflict",
          );
          mkdirSync(emptyFileConflictDir, { recursive: true });
          writeFileSync(
            path.join(emptyFileConflictDir, "transcript.jsonl"),
            "",
            "utf8",
          );
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: syncedSessionId,
                outputDir: emptyFileConflictDir,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(
            readFileSync(
              path.join(emptyFileConflictDir, "transcript.jsonl"),
              "utf8",
            ),
            "",
          );
          assert.equal(
            existsSync(path.join(emptyFileConflictDir, "attachments")),
            false,
          );

          const emptyAttDirConflict = path.join(
            exportWorkRoot,
            "empty-att-dir-conflict",
          );
          mkdirSync(path.join(emptyAttDirConflict, "attachments"), {
            recursive: true,
          });
          const emptyAttCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              emptySessionId,
              "--out",
              emptyAttDirConflict,
              "--strict",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(emptyAttCli.exitCode, 1);
          assert.equal(
            parseStructured<{ readonly code: string }>(emptyAttCli.stderr).data
              .code,
            "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(
            existsSync(path.join(emptyAttDirConflict, "transcript.jsonl")),
            false,
          );

          const unrelatedNamedAttDir = path.join(
            exportWorkRoot,
            "unrelated-named-att",
          );
          mkdirSync(unrelatedNamedAttDir, { recursive: true });
          writeFileSync(
            path.join(unrelatedNamedAttDir, "attachments"),
            "KEEP_UNRELATED_ATT_FILE",
            "utf8",
          );
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: emptySessionId,
                outputDir: unrelatedNamedAttDir,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(
            readFileSync(
              path.join(unrelatedNamedAttDir, "attachments"),
              "utf8",
            ),
            "KEEP_UNRELATED_ATT_FILE",
          );

          const symItemTarget = path.join(exportWorkRoot, "sym-item-target");
          writeFileSync(symItemTarget, "DO_NOT_TOUCH", "utf8");
          const symItemDir = path.join(exportWorkRoot, "sym-item-conflict");
          mkdirSync(symItemDir, { recursive: true });
          symlinkSync(symItemTarget, path.join(symItemDir, "transcript.jsonl"));
          await assert.rejects(
            () =>
              client.exportSession({
                sessionId: cleanStrictSessionId,
                outputDir: symItemDir,
              }),
            (err) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(readFileSync(symItemTarget, "utf8"), "DO_NOT_TOUCH");

          assert.deepStrictEqual(readdirSyncInWorkdir(exportWorkRoot), []);

          // Symlink destination rejection via CLI & SDK.
          const symDest = path.join(exportWorkRoot, "sym-dest");
          symlinkSync(cleanStrictDir, symDest);
          const symFail = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              cleanStrictSessionId,
              "--out",
              symDest,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(symFail.exitCode, 1);

          // Move exported bundle, stop daemon and Hub, and verify full offline integrity.
          const daemonStatus = await client.getDaemonStatus();
          if (daemonStatus.pid !== undefined) {
            process.kill(daemonStatus.pid, "SIGTERM");
            const stopDeadline = Date.now() + 5000;
            while (Date.now() < stopDeadline) {
              try {
                process.kill(daemonStatus.pid, 0);
              } catch {
                break;
              }
              await new Promise((r) => setTimeout(r, 25));
            }
          }
          await hub.stop();

          const movedOfflineDir = path.join(exportWorkRoot, "moved-offline");
          renameSync(localCliDir, movedOfflineDir);

          const offlineRecords = readJsonlRecords(
            path.join(movedOfflineDir, "transcript.jsonl"),
          );
          assert.equal(offlineRecords.length, expectedSyncedEntries);
          let prevSeq = 0;
          for (const rec of offlineRecords) {
            assert.ok(rec.sequence > prevSeq);
            prevSeq = rec.sequence;
            if (rec.attachment?.delivery === "inline_bytes") {
              assert.ok(rec.attachment.relativeExportPath !== undefined);
              const bytes = readFileSync(
                path.join(movedOfflineDir, rec.attachment.relativeExportPath),
              );
              if (rec.attachment.byteLength !== undefined) {
                assert.equal(bytes.byteLength, rec.attachment.byteLength);
              }
              if (rec.attachment.sha256 !== undefined) {
                assert.equal(
                  sha256Hex(bytes),
                  rec.attachment.sha256.toLowerCase(),
                );
              }
            }
          }
          assert.equal(trap.getHits(), 0);
        },
      );
    },
  );

  void it(
    "rejects missing/unsafe/conflicting attachment metadata, size/hash mismatch, NDJSON truncation, and interrupted attachment stream without modifying pre-existing exports or unrelated files",
    { timeout: 30_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-export-neg-mock-"));
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const mockStateDir = path.join(workDir, "state");
      const mockHomeDir = path.join(workDir, "home");
      mkdirSync(mockStateDir, { recursive: true });
      mkdirSync(mockHomeDir, { recursive: true });
      const socketPath = path.join(workDir, "mock-daemon.sock");
      const mockStateHash = resolveStarPaths(
        {
          HOME: mockHomeDir,
          STAR_STATE_DIR: mockStateDir,
          STAR_SOCKET_PATH: socketPath,
        },
        workDir,
      ).stateDirRealpathHash;
      const sampleBytes = Buffer.from("sample-attachment-payload", "utf8");
      const sampleSha = sha256Hex(sampleBytes);

      const makeBaseRecord = (seq: number) => ({
        entryId: `ent_neg_${String(seq)}`,
        nodeId: "node_neg_1",
        sessionId: "ses_neg_1",
        turnId: "turn_neg_1",
        sequence: seq,
        observedAt: `2026-05-01T00:00:0${String(seq)}.000Z`,
        source: "harness",
        harness: "mcode",
        byteLength: 5,
        sessionLifecycle: "closed",
        sessionSummaryStatus: "closed",
        executionTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: workDir,
          effectiveCwd: workDir,
          keepWorktree: false,
          worktreeRetained: false,
        },
      });

      type NegScenario =
        | "missing-rel-path"
        | "dotdot-rel-path"
        | "abs-rel-path"
        | "ext-traversal-rel-path"
        | "ext-dangling-rel-path"
        | "ext-collision-rel-path"
        | "metadata-conflict"
        | "path-collision"
        | "bad-byte-size"
        | "bad-sha256"
        | "truncated-ndjson"
        | "interrupted-att-stream";
      const scenarioState: { current: NegScenario; exportHits: number } = {
        current: "missing-rel-path",
        exportHits: 0,
      };

      const stopSocket = await createMockSocketDaemon({
        socketPath,
        handleRequest: (req, res) => {
          const url = req.url ?? "/";
          if (url === "/healthz") {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                status: "ok",
                protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
                pid: process.pid,
                nodeId: "node_neg_1",
                daemonInstanceId: "dmn_neg_mock",
                stateDirRealpathHash: mockStateHash,
              }),
            );
            return;
          }
          if (url === "/v1/sessions/ses_neg_1/export/jsonl") {
            scenarioState.exportHits += 1;
            res.statusCode = 200;
            res.setHeader(
              "content-type",
              "application/x-ndjson; charset=utf-8",
            );
            if (scenarioState.current === "missing-rel-path") {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_m",
                    delivery: "inline_bytes",
                    byteLength: sampleBytes.byteLength,
                    sha256: sampleSha,
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "dotdot-rel-path") {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_d",
                    delivery: "inline_bytes",
                    relativeExportPath: "attachments/../escape.bin",
                    byteLength: sampleBytes.byteLength,
                    sha256: sampleSha,
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "abs-rel-path") {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_a",
                    delivery: "inline_bytes",
                    relativeExportPath: "/etc/passwd",
                    byteLength: sampleBytes.byteLength,
                    sha256: sampleSha,
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "ext-traversal-rel-path") {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_ext_trav",
                    delivery: "external_reference",
                    externalUri: "https://example.invalid/ext-trav.bin",
                    relativeExportPath: "../../etc/passwd",
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "ext-dangling-rel-path") {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_ext_dang",
                    delivery: "external_reference",
                    externalUri: "https://example.invalid/ext-dang.bin",
                    relativeExportPath: "attachments/dangling.bin",
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "ext-collision-rel-path") {
              const r1 = JSON.stringify({
                ...makeBaseRecord(1),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_in_shared",
                  delivery: "inline_bytes",
                  relativeExportPath: "attachments/shared.bin",
                  byteLength: sampleBytes.byteLength,
                  sha256: sampleSha,
                },
              });
              const r2 = JSON.stringify({
                ...makeBaseRecord(2),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_ext_col",
                  delivery: "external_reference",
                  externalUri: "https://example.invalid/ext-col.bin",
                  relativeExportPath: "attachments/shared.bin",
                },
              });
              res.end(`${r1}\n${r2}\n`);
              return;
            }
            if (scenarioState.current === "metadata-conflict") {
              const r1 = JSON.stringify({
                ...makeBaseRecord(1),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_dup",
                  delivery: "inline_bytes",
                  relativeExportPath: "attachments/same.bin",
                  byteLength: sampleBytes.byteLength,
                  sha256: sampleSha,
                },
              });
              const r2 = JSON.stringify({
                ...makeBaseRecord(2),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_dup",
                  delivery: "inline_bytes",
                  relativeExportPath: "attachments/same.bin",
                  byteLength: sampleBytes.byteLength + 1,
                  sha256: sampleSha,
                },
              });
              res.end(`${r1}\n${r2}\n`);
              return;
            }
            if (scenarioState.current === "path-collision") {
              const r1 = JSON.stringify({
                ...makeBaseRecord(1),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_1",
                  delivery: "inline_bytes",
                  relativeExportPath: "attachments/collide.bin",
                  byteLength: sampleBytes.byteLength,
                  sha256: sampleSha,
                },
              });
              const r2 = JSON.stringify({
                ...makeBaseRecord(2),
                kind: "attachment",
                role: "standalone",
                completeness: "complete",
                attachment: {
                  attachmentId: "att_2",
                  delivery: "inline_bytes",
                  relativeExportPath: "attachments/collide.bin",
                  byteLength: sampleBytes.byteLength,
                  sha256: sampleSha,
                },
              });
              res.end(`${r1}\n${r2}\n`);
              return;
            }
            if (
              scenarioState.current === "bad-byte-size" ||
              scenarioState.current === "bad-sha256" ||
              scenarioState.current === "interrupted-att-stream"
            ) {
              res.end(
                `${JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "attachment",
                  role: "standalone",
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_stream_neg",
                    delivery: "inline_bytes",
                    relativeExportPath: "attachments/att.bin",
                    byteLength: sampleBytes.byteLength,
                    sha256:
                      scenarioState.current === "bad-sha256"
                        ? "0".repeat(64)
                        : sampleSha,
                  },
                })}\n`,
              );
              return;
            }
            if (scenarioState.current === "truncated-ndjson") {
              res.end(
                JSON.stringify({
                  ...makeBaseRecord(1),
                  kind: "assistant_message",
                  role: "final",
                  contentText: "truncated without trailing newline",
                  completeness: "complete",
                }),
              );
              return;
            }
          }
          if (url === "/v1/attachments/att_stream_neg") {
            if (scenarioState.current === "bad-byte-size") {
              res.statusCode = 200;
              res.setHeader("content-length", "3");
              res.end("bad");
              return;
            }
            if (scenarioState.current === "bad-sha256") {
              res.statusCode = 200;
              res.setHeader("content-length", String(sampleBytes.byteLength));
              res.end(sampleBytes);
              return;
            }
            if (scenarioState.current === "interrupted-att-stream") {
              res.statusCode = 200;
              res.setHeader("content-length", String(sampleBytes.byteLength));
              res.write(sampleBytes.subarray(0, 5));
              res.destroy(new Error("simulated socket reset"));
              return;
            }
          }
          res.statusCode = 404;
          res.end();
        },
      });
      t.after(stopSocket);

      const targetDir = path.join(workDir, "target-out");
      mkdirSync(targetDir, { recursive: true });
      const initialUnrelated = "must-remain-untouched";
      writeFileSync(path.join(targetDir, "keep.txt"), initialUnrelated, "utf8");

      const client = createStarClient({
        cwd: workDir,
        env: {
          HOME: mockHomeDir,
          STAR_STATE_DIR: mockStateDir,
          STAR_SOCKET_PATH: socketPath,
        },
      });

      const scenarios: readonly {
        readonly name: NegScenario;
        readonly expectedCategory: string;
        readonly expectedCode?: string;
      }[] = [
        {
          name: "missing-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "MISSING_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "dotdot-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "UNSAFE_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "abs-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "UNSAFE_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "ext-traversal-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "UNEXPECTED_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "ext-dangling-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "UNEXPECTED_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "ext-collision-rel-path",
          expectedCategory: "invalid_response",
          expectedCode: "UNEXPECTED_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "metadata-conflict",
          expectedCategory: "invalid_response",
          expectedCode: "CONFLICTING_ATTACHMENT_METADATA",
        },
        {
          name: "path-collision",
          expectedCategory: "invalid_response",
          expectedCode: "CONFLICTING_ATTACHMENT_EXPORT_PATH",
        },
        {
          name: "bad-byte-size",
          expectedCategory: "invalid_response",
          expectedCode: "ATTACHMENT_SIZE_MISMATCH",
        },
        {
          name: "bad-sha256",
          expectedCategory: "invalid_response",
          expectedCode: "ATTACHMENT_CHECKSUM_MISMATCH",
        },
        {
          name: "truncated-ndjson",
          expectedCategory: "invalid_response",
          expectedCode: "EXPORT_STREAM_TRUNCATED",
        },
        {
          name: "interrupted-att-stream",
          expectedCategory: "transport_failed",
        },
      ];

      for (const scenario of scenarios) {
        scenarioState.current = scenario.name;
        const hitsBefore = scenarioState.exportHits;
        await assert.rejects(
          () =>
            client.exportSession({
              sessionId: "ses_neg_1",
              outputDir: targetDir,
            }),
          (err) => {
            assert.ok(isStarClientError(err));
            assert.equal(err.category, scenario.expectedCategory);
            if (scenario.expectedCode !== undefined) {
              assert.equal(err.code, scenario.expectedCode);
            }
            return true;
          },
          `Expected scenario '${scenario.name}' to fail`,
        );
        assert.equal(
          scenarioState.exportHits,
          hitsBefore + 1,
          `Expected export endpoint to be called for '${scenario.name}'`,
        );
        assert.equal(
          existsSync(path.join(targetDir, "transcript.jsonl")),
          false,
          `transcript.jsonl was created on '${scenario.name}'`,
        );
        assert.equal(
          existsSync(path.join(targetDir, "attachments")),
          false,
          `attachments dir was created on '${scenario.name}'`,
        );
        assert.equal(
          readFileSync(path.join(targetDir, "keep.txt"), "utf8"),
          initialUnrelated,
          `unrelated keep.txt was altered on '${scenario.name}'`,
        );
        const siblingTemps = readdirSyncInWorkdir(workDir);
        assert.equal(
          siblingTemps.length,
          0,
          `Unexpected staging/backup dir left behind on '${scenario.name}': ${siblingTemps.join(",")}`,
        );
      }

      // Pre-flight conflict check rejects before contacting daemon (zero exportHits).
      const preflightConflictDir = path.join(workDir, "preflight-conflict");
      mkdirSync(path.join(preflightConflictDir, "attachments"), {
        recursive: true,
      });
      const initialJsonl = '{"preserved_before_neg":true}\n';
      const initialAtt = Buffer.from("preserved-attachment");
      writeFileSync(
        path.join(preflightConflictDir, "transcript.jsonl"),
        initialJsonl,
        "utf8",
      );
      writeFileSync(
        path.join(preflightConflictDir, "attachments", "existing.bin"),
        initialAtt,
      );
      writeFileSync(
        path.join(preflightConflictDir, "keep.txt"),
        initialUnrelated,
        "utf8",
      );
      const hitsBeforeConflict = scenarioState.exportHits;
      await assert.rejects(
        () =>
          client.exportSession({
            sessionId: "ses_neg_1",
            outputDir: preflightConflictDir,
          }),
        (err) =>
          isStarClientError(err) &&
          err.category === "state_conflict" &&
          err.code === "EXPORT_DESTINATION_EXISTS",
      );
      assert.equal(scenarioState.exportHits, hitsBeforeConflict);
      assert.equal(
        readFileSync(
          path.join(preflightConflictDir, "transcript.jsonl"),
          "utf8",
        ),
        initialJsonl,
      );
      assert.deepStrictEqual(
        readFileSync(
          path.join(preflightConflictDir, "attachments", "existing.bin"),
        ),
        initialAtt,
      );
      assert.equal(
        readFileSync(path.join(preflightConflictDir, "keep.txt"), "utf8"),
        initialUnrelated,
      );
    },
  );

  void it(
    "matches local and Hub exports line-by-line when attachments and text entries share identical SHA-256 payloads in both orders",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startTempHubServer(t);
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: TEST_HUB_INGEST_TOKEN,
            STAR_HUB_SYNC_INTERVAL_MS: "50",
          },
        },
        async (envCtx) => {
          const paths = resolveStarPaths(envCtx.env, envCtx.repoDir);
          const nodeId = envCtx.env.STAR_NODE_NAME ?? "node-hash-parity";
          const storage = new StarStorage({
            dbPath: paths.dbPath,
            stateDir: paths.stateDir,
            nodeId,
            minFreeDiskBytes: 0,
          });

          const sharedA = "SHARED_PAYLOAD_TEXT";
          const sharedB = "initial prompt";
          const captionC = "Explicit attachment C caption";
          const bytesA = Buffer.from(sharedA, "utf8");
          const bytesB = Buffer.from(sharedB, "utf8");
          const bytesC = Buffer.from(
            "attachment-c-raw-bytes\u0000\xff",
            "binary",
          );

          let sessionId = "";
          let attAEntryId = "";
          let textAEntryId = "";
          let attBEntryId = "";
          let attCEntryId = "";
          let attDEntryId = "";
          let expectedEntries = 0;
          let localIteratedRecords: PortableExportRecord[] = [];

          try {
            // Turn 1 starts with promptText = sharedB ('utf8' first -> Counterexample B).
            const inv1 = storage.acceptInvoke({
              requestHash: "req_parity_t1",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: sharedB,
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(inv1.kind, "accepted");
            if (inv1.kind !== "accepted") return;
            sessionId = inv1.session.sessionId;

            // Counterexample A step 1: inline attachment writes sharedA ('binary' first).
            attAEntryId = storage.appendTranscriptEntry({
              sessionId,
              turnId: inv1.turn.turnId,
              observedAt: "2026-05-02T00:00:01.000Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_parity_a",
                delivery: "inline_bytes",
                originalName: "shared-a.txt",
                bytes: bytesA,
              },
            }).entryId;

            // Counterexample A step 2: assistant_message + turn.resultText reuse sharedA SHA-256.
            textAEntryId = storage.appendTranscriptEntry({
              sessionId,
              turnId: inv1.turn.turnId,
              observedAt: "2026-05-02T00:00:02.000Z",
              source: "harness",
              harness: "mcode",
              kind: "assistant_message",
              role: "final",
              contentText: sharedA,
              completeness: "complete",
            }).entryId;
            storage.settleTurn({
              turnId: inv1.turn.turnId,
              status: "completed",
              observedTarget: { nativeSessionId: "nat_parity_hash_1" },
              resultText: sharedA,
              nativeContextRecoverable: true,
            });

            // Turn 2: prompt = sharedA, then Counterexample B attachment reusing sharedB without contentText,
            // plus explicit contentText attachments (distinct and same-bytes).
            const send2 = storage.acceptSend({
              sessionId,
              requestHash: "req_parity_t2",
              prompt: sharedA,
            });
            assert.equal(send2.kind, "accepted");
            if (send2.kind !== "accepted") return;

            attBEntryId = storage.appendTranscriptEntry({
              sessionId,
              turnId: send2.turn.turnId,
              observedAt: "2026-05-02T00:00:03.000Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_parity_b",
                delivery: "inline_bytes",
                originalName: "prompt-copy.bin",
                bytes: bytesB,
              },
            }).entryId;

            attCEntryId = storage.appendTranscriptEntry({
              sessionId,
              turnId: send2.turn.turnId,
              observedAt: "2026-05-02T00:00:04.000Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              contentText: captionC,
              completeness: "complete",
              attachment: {
                attachmentId: "att_parity_c",
                delivery: "inline_bytes",
                originalName: "captioned.bin",
                bytes: bytesC,
              },
            }).entryId;

            attDEntryId = storage.appendTranscriptEntry({
              sessionId,
              turnId: send2.turn.turnId,
              observedAt: "2026-05-02T00:00:05.000Z",
              source: "harness",
              harness: "mcode",
              kind: "attachment",
              role: "standalone",
              contentText: sharedA,
              completeness: "complete",
              attachment: {
                attachmentId: "att_parity_d",
                delivery: "inline_bytes",
                originalName: "same-caption.txt",
                bytes: bytesA,
              },
            }).entryId;

            storage.settleTurn({
              turnId: send2.turn.turnId,
              status: "completed",
              resultText: sharedB,
              nativeContextRecoverable: true,
            });
            storage.closeSession(sessionId);

            const txPage = storage.listTranscriptPage({
              scope: "session",
              sessionId,
              limit: 1000,
            });
            assert.equal(txPage.ok, true);
            expectedEntries = txPage.ok ? txPage.page.items.length : 0;
            localIteratedRecords = [
              ...storage.iterateSessionExportRecords(sessionId),
            ];
          } finally {
            storage.close();
          }

          const bootRes = await runSourceCliCommand({
            args: ["list"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(bootRes.exitCode, 0, bootRes.stderr);

          await waitForHubSessionSynced({
            hubUrl: hub.baseUrl,
            sessionId,
            expectedEntriesCount: expectedEntries,
            expectedLifecycle: "closed",
          });

          const bundleRoot = mkdtempSync(
            path.join(tmpdir(), "star-hash-parity-"),
          );
          t.after(() => {
            rmSync(bundleRoot, { recursive: true, force: true });
          });

          const localDir = path.join(bundleRoot, "local-cli");
          const hubDir = path.join(bundleRoot, "hub-out");
          const cliRes = await runSourceCliCommand({
            args: ["export", "--session", sessionId, "--out", localDir],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliRes.exitCode, 0, cliRes.stderr);

          const hubRes = await exportFromHubViaSharedDelivery({
            hubUrl: hub.baseUrl,
            sessionId,
            outputDir: hubDir,
            cwd: envCtx.repoDir,
          });

          const localRecords = readJsonlRecords(
            path.join(localDir, "transcript.jsonl"),
          );
          const hubRecords = readArchiveTranscriptRecords(hubRes.archivePath);

          assert.equal(localRecords.length, expectedEntries);
          assert.deepStrictEqual(localRecords, localIteratedRecords);
          assert.deepStrictEqual(
            localRecords.map(projectCommonTranscriptShape),
            hubRecords.map(projectCommonTranscriptShape),
          );

          const byId = new Map(localRecords.map((r) => [r.entryId, r]));
          assert.equal(byId.get(attAEntryId)?.contentText, undefined);
          assert.equal(byId.get(attAEntryId)?.contentBlobHash, undefined);
          assert.equal(byId.get(textAEntryId)?.contentText, sharedA);
          assert.equal(byId.get(attBEntryId)?.contentText, undefined);
          assert.equal(byId.get(attBEntryId)?.contentBlobHash, undefined);
          assert.equal(byId.get(attCEntryId)?.contentText, captionC);
          assert.equal(byId.get(attDEntryId)?.contentText, sharedA);

          for (const relPath of hubRes.attachmentPaths) {
            assert.deepStrictEqual(
              readFileSync(path.join(localDir, relPath)),
              readFileSync(path.join(hubDir, relPath)),
            );
          }
        },
      );
    },
  );
});

function readdirSyncInWorkdir(workDir: string): string[] {
  return readdirSync(workDir).filter(
    (name) => name.includes(".star-export-") || name.includes("backup"),
  );
}
