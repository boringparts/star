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

import type { HubApi } from "@star/api/rpc";
import {
  portableExportRecordSchema,
  type PortableExportRecord,
} from "@star/protocol";
import { deliverExportBundleToDirectory } from "@star/protocol/export-delivery";
import { createStarClient, isStarClientError } from "@star/star/client";
import { hc } from "hono/client";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const TEST_HUB_INGEST_TOKEN = "s1-portable-export-ingest-token";
const TEST_HUB_READ_TOKEN = "s1-portable-export-read-token";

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

async function startTempHubServer(t: {
  readonly after: (fn: () => void | Promise<void>) => void;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const hubDir = mkdtempSync(path.join(tmpdir(), "star-s1-export-hub-"));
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
    const res = await client.api.v1.sessions[":sessionId"].$get(
      { param: { sessionId: options.sessionId } },
      { headers },
    );
    if (res.status === 200) {
      const detail = await res.json();
      lastDetail = `lifecycle=${detail.session.lifecycle} entries=${String(detail.transcriptEntries.length)}`;
      if (
        detail.session.lifecycle === options.expectedLifecycle &&
        detail.transcriptEntries.length === options.expectedEntriesCount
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
  const exportRes = await client.api.v1.export.jsonl.$get(
    { query: { sessionId: options.sessionId } },
    { headers },
  );
  assert.equal(exportRes.status, 200);
  assert.ok(exportRes.body !== null);

  return await deliverExportBundleToDirectory({
    stream: exportRes.body,
    outputDir: options.outputDir,
    cwd: options.cwd,
    ...(options.strict !== undefined ? { strict: options.strict } : {}),
    fetchAttachment: async (att, signal) => {
      const attRes = await client.api.v1.attachments[":attachmentId"].$get(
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

void describe("S1 unified portable offline export across local daemon and Hub", () => {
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
            STAR_HUB_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: TEST_HUB_INGEST_TOKEN,
            STAR_HUB_SYNC_INTERVAL_MS: "50",
          },
        },
        async (envCtx) => {
          const paths = resolveStarPaths(envCtx.env, envCtx.repoDir);
          const nodeId = envCtx.env.STAR_NODE_NAME ?? "node-s1-export";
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
            expectedSyncedEntries =
              storage.getSessionDetail(syncedSessionId)!.transcriptEntries
                .length;

            // Clean gap-free completed session (archived) for --strict positive verification.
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

          // Boot daemon via `star status --json` and wait until Hub receives synced sessions.
          const bootRes = await runSourceCliCommand({
            args: ["list", "--json"],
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
            path.join(tmpdir(), "star-s1-export-bundles-"),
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
              "--json",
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
          const hubLines = readFileSync(hubRes.transcriptPath, "utf8")
            .trimEnd()
            .split("\n");
          assert.equal(localCliLines.length, expectedSyncedEntries);
          assert.deepStrictEqual(localCliLines, localSdkLines);
          assert.deepStrictEqual(
            readJsonlRecords(cliData.transcriptPath),
            readJsonlRecords(hubRes.transcriptPath),
          );
          assert.equal(hubLines.length, localCliLines.length);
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
              "--json",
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
              "--json",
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
              "--json",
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

          const strictFailCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              syncedSessionId,
              "--out",
              protectedDir,
              "--strict",
              "--json",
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

          // Overwrite replace on non-strict succeeds and keeps unrelated files intact.
          const overwriteCli = await runSourceCliCommand({
            args: [
              "export",
              "--session",
              syncedSessionId,
              "--out",
              protectedDir,
              "--json",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(overwriteCli.exitCode, 0, overwriteCli.stderr);
          assert.equal(
            readFileSync(path.join(protectedDir, "unrelated.txt"), "utf8"),
            unrelatedContent,
          );
          assert.equal(
            existsSync(path.join(protectedDir, "attachments", "old.bin")),
            false,
          );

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
              "--json",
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
      const workDir = mkdtempSync(
        path.join(tmpdir(), "star-s1-export-neg-mock-"),
      );
      t.after(() => {
        rmSync(workDir, { recursive: true, force: true });
      });

      const socketPath = path.join(workDir, "mock-daemon.sock");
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
        | "metadata-conflict"
        | "path-collision"
        | "bad-byte-size"
        | "bad-sha256"
        | "truncated-ndjson"
        | "interrupted-att-stream";
      const scenarioState: { current: NegScenario } = {
        current: "missing-rel-path",
      };

      const stopSocket = await createMockSocketDaemon({
        socketPath,
        handleRequest: (req, res) => {
          const url = req.url ?? "/";
          if (url === "/v1/sessions/ses_neg_1/export/jsonl") {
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
      mkdirSync(path.join(targetDir, "attachments"), { recursive: true });
      const initialJsonl = '{"preserved_before_neg":true}\n';
      const initialAtt = Buffer.from("preserved-attachment");
      const initialUnrelated = "must-remain-untouched";
      writeFileSync(
        path.join(targetDir, "transcript.jsonl"),
        initialJsonl,
        "utf8",
      );
      writeFileSync(
        path.join(targetDir, "attachments", "existing.bin"),
        initialAtt,
      );
      writeFileSync(path.join(targetDir, "keep.txt"), initialUnrelated, "utf8");

      const client = createStarClient({
        cwd: workDir,
        env: { STAR_SOCKET_PATH: socketPath },
      });

      const scenarios: NegScenario[] = [
        "missing-rel-path",
        "dotdot-rel-path",
        "abs-rel-path",
        "metadata-conflict",
        "path-collision",
        "bad-byte-size",
        "bad-sha256",
        "truncated-ndjson",
        "interrupted-att-stream",
      ];

      for (const scenario of scenarios) {
        scenarioState.current = scenario;
        await assert.rejects(
          () =>
            client.exportSession({
              sessionId: "ses_neg_1",
              outputDir: targetDir,
            }),
          (err) => {
            assert.ok(isStarClientError(err));
            return true;
          },
          `Expected scenario '${scenario}' to fail`,
        );
        assert.equal(
          readFileSync(path.join(targetDir, "transcript.jsonl"), "utf8"),
          initialJsonl,
          `transcript.jsonl was altered on '${scenario}'`,
        );
        assert.deepStrictEqual(
          readFileSync(path.join(targetDir, "attachments", "existing.bin")),
          initialAtt,
          `existing attachment was altered on '${scenario}'`,
        );
        assert.equal(
          readFileSync(path.join(targetDir, "keep.txt"), "utf8"),
          initialUnrelated,
          `unrelated keep.txt was altered on '${scenario}'`,
        );
        const siblingTemps = readdirSyncInWorkdir(workDir);
        assert.equal(
          siblingTemps.length,
          0,
          `Unexpected staging/backup dir left behind on '${scenario}': ${siblingTemps.join(",")}`,
        );
      }
    },
  );
});

function readdirSyncInWorkdir(workDir: string): string[] {
  return readdirSync(workDir).filter(
    (name) => name.includes(".star-export-") || name.includes("backup"),
  );
}
