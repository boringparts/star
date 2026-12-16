import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import {
  portableExportRecordSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  type TranscriptEntryIndex,
  type TranscriptPageResponse,
} from "@star/protocol";
import { hc } from "hono/client";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { buildIsolatedPathWithoutHarnesses } from "../support/codex-test-env.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

async function startBuiltHubServer(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Hub startup timeout: ${stderrBuf}`));
    }, 15_000);
    if (server.stdout === null) {
      clearTimeout(timer);
      reject(new Error("Missing stdout on Hub child process"));
      return;
    }
    const rl = createInterface({ input: server.stdout });
    rl.on("line", (line) => {
      const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(match[1]);
      }
    });
    server.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Hub exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
        ),
      );
    });
  });
  return {
    baseUrl,
    async stop() {
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (server.exitCode === null && server.signalCode === null) {
              server.kill("SIGKILL");
            }
            resolve();
          }, 5000);
          server.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

async function waitForCondition<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) {
      return value;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

async function collectAllSdkTranscriptPages(
  client: ReturnType<typeof createStarClient>,
  input: {
    readonly id?: string;
    readonly sessionId?: string;
    readonly turnId?: string;
    readonly limit?: number;
  },
): Promise<TranscriptEntryIndex[]> {
  const collected: TranscriptEntryIndex[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await client.listTranscript({
      ...input,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    collected.push(...page.items);
    if (page.nextCursor === undefined) {
      break;
    }
    cursor = page.nextCursor;
  }
  return collected;
}

function createGatedCodexMockScript(options: {
  readonly eqStartedGate: string;
  readonly releaseEqGate: string;
}): string {
  return `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}

const eqStartedGate = ${JSON.stringify(options.eqStartedGate)};
const releaseEqGate = ${JSON.stringify(options.releaseEqGate)};

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "codex-cli 0.177.0", codexHome: process.env.CODEX_HOME });
    return;
  }
  if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
    return;
  }
  if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "openai" }, origins: {} });
    return;
  }
  if (msg.method === "model/list") {
    reply(msg.id, {
      data: [{
        id: "gpt-5.4",
        model: "gpt-5.4",
        displayName: "GPT 5.4",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    reply(msg.id, { rateLimits: null, rateLimitsByLimitId: {} });
    return;
  }
  if (msg.method === "thread/start") {
    reply(msg.id, {
      thread: { id: "thr_page_sync", cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "openai" },
      model: msg.params.model,
      modelProvider: "openai",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const turnId = "nt_1";
    reply(msg.id, { turn: { id: turnId, status: "inProgress", items: [] } });
    notify("turn/started", { threadId: "thr_page_sync", turn: { id: turnId, status: "inProgress", items: [] } });

    void (async () => {
      // Emit 52 distinct reasoning deltas/items so total entries > 50, plus one streaming delta for item_eq.
      for (let i = 1; i <= 52; i += 1) {
        notify("item/completed", {
          threadId: "thr_page_sync",
          turnId,
          item: {
            id: "rs_bulk_" + String(i),
            type: "reasoning",
            text: "step-" + String(i),
          },
        });
      }
      notify("item/agentMessage/delta", {
        threadId: "thr_page_sync",
        turnId,
        itemId: "item_eq",
        delta: "Equivalent body",
      });
      writeFileSync(eqStartedGate, "ready", "utf8");
      while (!existsSync(releaseEqGate)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      notify("item/completed", {
        threadId: "thr_page_sync",
        turnId,
        item: {
          id: "item_eq",
          type: "agentMessage",
          text: "Equivalent body",
        },
      });
      notify("turn/completed", {
        threadId: "thr_page_sync",
        turnId,
        turn: { id: turnId, status: "completed", items: [], itemsView: "summary" },
      });
    })();
  }
});
`;
}

void describe("Local paginated transcript index (SDK, CLI, Daemon, and Hub parity)", () => {
  void it(
    "paginates >50 multi-turn entries with default/custom limits, verifies turn ownership, preserves deltas/gaps/tools/attachments, drills down cross-page, and matches export",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const attachmentBytes = Buffer.from("LOCAL_PAGE_ATT_BYTES", "utf8");
        const turn1Updates: Record<string, unknown>[] = [
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc_page_local_1",
            title: "read_readme",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "README.md" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_page_local_1",
            title: "read_readme",
            kind: "read",
            status: "completed",
            rawOutput: "README_OK",
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "resource",
              resource: {
                uri: "file:///tmp/page-att.bin",
                mimeType: "application/octet-stream",
                blob: attachmentBytes.toString("base64"),
              },
            },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "gap-placeholder" },
            _meta: {
              transcriptGap: true,
              gapSummary: "Turn 1 controlled gap for transcript index",
            },
          },
        ];
        // Emit 50+ distinct thought chunks across turn 1 so total entries exceed 50.
        for (let i = 1; i <= 52; i += 1) {
          turn1Updates.push({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: `thought-step-${String(i)}\n` },
          });
        }

        envCtx.writeFakeConfig({
          harnessVersion: "2.1.0",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "turn-1-bulk",
              emitResultAsDelta: false,
              updates: turn1Updates,
              resultText: "TURN1_BULK_DONE",
            },
            {
              matchPrompt: "turn-2-interrupt",
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "partial-chunk-before-stop" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_dangling_interrupt",
                  title: "long_tool",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { cmd: "sleep" },
                },
              ],
              hangUntilInterrupt: true,
            },
          ],
        });

        const client = createStarClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Empty session returns empty page with no nextCursor and no bundled arrays.
        const emptySession = await client.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
        });
        const emptyPage = await client.listTranscript({
          sessionId: emptySession.session.sessionId,
        });
        assert.deepStrictEqual(emptyPage, {
          sessionId: emptySession.session.sessionId,
          items: [],
        });

        const inv = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "turn-1-bulk",
        });
        assert.equal(inv.turn.status, "completed");
        const sessionId = inv.session.sessionId;
        const turn1Id = inv.turn.turnId;

        // Second turn interrupted mid-stream leaves delta fragment (without final) + interrupted tool + gap.
        const turn2 = await client.sendTurn({
          sessionId,
          prompt: "turn-2-interrupt",
        });
        const turn2Id = turn2.turn.turnId;
        await waitForCondition(
          async () => {
            const page = await client.listTranscript({ turnId: turn2Id });
            return page.items.some((i) => i.role === "delta") &&
              page.items.some((i) => i.toolCallId === "tc_dangling_interrupt")
              ? true
              : undefined;
          },
          10_000,
          "turn 2 delta and dangling tool persisted before interrupt",
        );
        await client.interrupt({ sessionId, turnId: turn2Id });
        const wait2 = await client.waitForTurns({
          ids: [turn2Id],
          mode: "all",
          timeoutMs: 10_000,
        });
        assert.equal(wait2.satisfied, true);

        // Default page limit = 50 -> page 1 has 50 items, page 2 has remaining items.
        const page1 = await client.listTranscript({ id: sessionId });
        assert.equal(page1.items.length, 50);
        assert.ok(page1.nextCursor !== undefined);
        const page1Raw = page1 as Record<string, unknown>;
        for (const forbiddenKey of [
          "turns",
          "toolCalls",
          "milestones",
          "usageLedger",
          "uniqueBlobCount",
          "totalBlobBytes",
        ]) {
          assert.equal(forbiddenKey in page1Raw, false);
        }
        const page2 = await client.listTranscript({
          id: sessionId,
          cursor: page1.nextCursor,
        });
        assert.ok(page2.items.length > 0);
        assert.equal(page2.nextCursor, undefined);

        const fullItems = [...page1.items, ...page2.items];
        assert.ok(fullItems.length > 50);
        assert.deepStrictEqual(
          fullItems.map((i) => i.sequence),
          Array.from({ length: fullItems.length }, (_, idx) => idx + 1),
        );

        // CLI pagination matches SDK identically, and text mode prints NextCursor & locator fields.
        const cliP1Res = await runSourceCliCommand({
          args: ["transcript", sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliP1Res.exitCode, 0, cliP1Res.stderr);
        const cliP1 = transcriptPageResponseSchema.parse(
          JSON.parse(cliP1Res.stdout).data,
        );
        assert.deepStrictEqual(cliP1, page1);

        const cliP1Text = await runSourceCliCommand({
          args: ["transcript", sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliP1Text.exitCode, 0);
        assert.ok(cliP1Text.stdout.includes(`NextCursor: ${page1.nextCursor}`));

        const cliP2Res = await runSourceCliCommand({
          args: [
            "transcript",
            sessionId,
            "--cursor",
            page1.nextCursor,
            "--limit",
            "50",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliP2Res.exitCode, 0, cliP2Res.stderr);
        assert.deepStrictEqual(JSON.parse(cliP2Res.stdout).data, page2);

        // Turn-filtered pagination via `--turn` and positional `<turnId>`, including delta-only & interrupted entries.
        const t2Sdk = await client.listTranscript({
          sessionId,
          turnId: turn2Id,
          limit: 1,
        });
        assert.equal(t2Sdk.turnId, turn2Id);
        assert.equal(t2Sdk.items.length, 1);
        assert.ok(t2Sdk.nextCursor !== undefined);

        const t2CliP1 = await runSourceCliCommand({
          args: ["transcript", sessionId, "--turn", turn2Id, "--limit", "1"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t2CliP1.exitCode, 0, t2CliP1.stderr);
        assert.deepStrictEqual(JSON.parse(t2CliP1.stdout).data, t2Sdk);

        const t2AllFromPos = await (async () => {
          const items: TranscriptEntryIndex[] = [];
          let cursor: string | undefined = t2Sdk.nextCursor;
          items.push(...t2Sdk.items);
          while (cursor !== undefined) {
            const nextCli = await runSourceCliCommand({
              args: ["transcript", turn2Id, "--limit", "2", "--cursor", cursor],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(nextCli.exitCode, 0, nextCli.stderr);
            const parsed = transcriptPageResponseSchema.parse(
              JSON.parse(nextCli.stdout).data,
            );
            items.push(...parsed.items);
            cursor = parsed.nextCursor;
          }
          return items;
        })();
        assert.equal(
          t2AllFromPos.every((i) => i.turnId === turn2Id),
          true,
        );
        assert.ok(
          t2AllFromPos.some(
            (i) => i.kind === "assistant_message" && i.role === "delta",
          ),
        );
        assert.equal(
          t2AllFromPos.some(
            (i) => i.kind === "assistant_message" && i.role === "final",
          ),
          false,
        );
        assert.ok(
          t2AllFromPos.some((i) => i.toolCallId === "tc_dangling_interrupt"),
        );
        const danglingTool = await client.getToolCall({
          id: turn2Id,
          toolCallId: "tc_dangling_interrupt",
        });
        assert.equal(danglingTool.toolCall.status, "interrupted");
        assert.equal(danglingTool.toolCall.completeness, "partial_interrupted");
        assert.ok(
          fullItems.some(
            (i) =>
              i.kind === "gap" &&
              i.completeness === "missing_gap" &&
              i.turnId === turn1Id,
          ),
        );

        // Cross-page drill-down: entry, attachment, and tool.
        const attItem = fullItems.find((i) => i.attachment !== undefined);
        assert.ok(attItem?.attachment !== undefined);
        const toolItem = fullItems.find(
          (i) => i.toolCallId === "tc_page_local_1",
        );
        assert.ok(toolItem !== undefined);
        const page2Item = page2.items[0]!;

        const entryDetail = await client.getTranscriptEntry({
          entryId: page2Item.entryId,
          sessionId,
        });
        assert.equal(entryDetail.entryId, page2Item.entryId);

        const attBytesOut = await client.getAttachment({
          attachmentId: attItem.attachment.attachmentId,
          sessionId,
        });
        assert.deepStrictEqual(Buffer.from(attBytesOut.bytes), attachmentBytes);

        const toolDetail = await client.getToolCall({
          id: turn1Id,
          toolCallId: toolItem.toolCallId!,
        });
        assert.equal(toolDetail.toolCall.toolCallId, "tc_page_local_1");
        assert.equal(toolDetail.output.contentText, "README_OK");

        // Export parity: every exported JSONL entry matches paged index entries 1:1.
        const exportDir = path.join(envCtx.rootDir, "tx-export");
        const exported = await client.exportSession({
          sessionId,
          outputDir: exportDir,
        });
        const exportedRecords = readFileSync(exported.transcriptPath, "utf8")
          .trim()
          .split("\n")
          .map((line) => portableExportRecordSchema.parse(JSON.parse(line)));
        assert.deepStrictEqual(
          exportedRecords.map((r) => ({
            entryId: r.entryId,
            sequence: r.sequence,
            turnId: r.turnId,
            kind: r.kind,
            role: r.role,
            completeness: r.completeness,
          })),
          fullItems.map((i) => ({
            entryId: i.entryId,
            sequence: i.sequence,
            turnId: i.turnId,
            kind: i.kind,
            role: i.role,
            completeness: i.completeness,
          })),
        );

        // Validation and cursor rejection checks.
        await assert.rejects(
          () => client.listTranscript({}),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );
        await assert.rejects(
          () => client.listTranscript({ id: sessionId, sessionId }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "CONFLICTING_OPTIONS",
        );
        await assert.rejects(
          () =>
            client.listTranscript({
              sessionId: emptySession.session.sessionId,
              cursor: page1.nextCursor,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CURSOR",
        );
        await assert.rejects(
          () =>
            client.listTranscript({
              sessionId,
              turnId: turn2Id,
              cursor: page1.nextCursor,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CURSOR",
        );
        await assert.rejects(
          () =>
            client.listTranscript({
              sessionId,
              cursor: `${page1.nextCursor}=`,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CURSOR",
        );
        await assert.rejects(
          () =>
            client.listTranscript({
              sessionId: emptySession.session.sessionId,
              turnId: turn1Id,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "state_conflict" &&
            err.code === "TURN_SESSION_MISMATCH",
        );
        await assert.rejects(
          () =>
            client.listTranscript({
              id: turn1Id,
              turnId: turn2Id,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "TARGET_MISMATCH",
        );

        // CLI usageFailure (exit 2) vs limit>1000 / invalid cursor (exit 1).
        const badLimitZero = await runSourceCliCommand({
          args: ["transcript", sessionId, "--limit", "0"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badLimitZero.exitCode, 2);
        const badLimitOver = await runSourceCliCommand({
          args: ["transcript", sessionId, "--limit", "1001"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badLimitOver.exitCode, 1);

        // Missing session/turn checked before cursor validation -> 404 notFound.
        const missingWithBadCursor = await runSourceCliCommand({
          args: ["transcript", "ses_missing_404", "--cursor", "not-valid!!!"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingWithBadCursor.exitCode, 1);
        assert.equal(
          JSON.parse(missingWithBadCursor.stderr).variant,
          "notFound",
        );

        await client.closeSession({ sessionId });
        await client.closeSession({
          sessionId: emptySession.session.sessionId,
        });
        await client.gc({ idleMs: 0 });
      });
    },
  );

  void it(
    "preserves delta + final replacesEquivalentEntryIds across >50 entries on both local and Hub, and keeps Hub index/entries readable after node daemon stops",
    { timeout: 60_000 },
    async (t) => {
      const hubDir = mkdtempSync(path.join(tmpdir(), "star-tx-hub-"));
      const mockDir = mkdtempSync(path.join(tmpdir(), "star-tx-codex-"));
      const ingestToken = "tx-ingest-token";
      const readToken = "tx-read-token";
      const hub = await startBuiltHubServer({
        dbPath: path.join(hubDir, "hub.sqlite"),
        ingestToken,
        readToken,
      });

      try {
        const eqStartedGate = path.join(mockDir, "eq-started.flag");
        const releaseEqGate = path.join(mockDir, "release-eq.flag");
        const codexBinDir = path.join(mockDir, "bin");
        mkdirSync(codexBinDir, { recursive: true });
        const codexBinPath = path.join(codexBinDir, "codex");
        writeFileSync(
          codexBinPath,
          createGatedCodexMockScript({ eqStartedGate, releaseEqGate }),
          "utf8",
        );
        chmodSync(codexBinPath, 0o755);

        const sanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          mockDir,
        );
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              PATH: [
                codexBinDir,
                ...(sanitizedPath ? [sanitizedPath] : []),
              ].join(path.delimiter),
              STAR_HUB_INGEST_URL: hub.baseUrl,
              STAR_HUB_INGEST_TOKEN: ingestToken,
              STAR_HUB_SYNC_INTERVAL_MS: "100",
            },
          },
          async (envCtx) => {
            const client = createStarClient({
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            const hubRead = hc<HubApi>(hub.baseUrl, {
              headers: { authorization: `Bearer ${readToken}` },
            });

            const started = await client.invoke({
              harness: "codex",
              model: "gpt-5.4",
              workspace: "inherit",
              prompt: "gated-equiv-50plus",
            });
            const sessionId = started.session.sessionId;
            const turnId = started.turn.turnId;

            await waitForCondition(
              async () => (existsSync(eqStartedGate) ? true : undefined),
              10_000,
              "gated delta emitted",
            );

            // Wait until the initial delta is confirmed on Hub so the arriving final references it via replacesEquivalentEntryIds.
            await waitForCondition(
              async () => {
                const res = await hubRead.api.v1.sessions[
                  ":sessionId"
                ].transcript.$get({
                  param: { sessionId },
                  query: { limit: "100" },
                });
                if (res.status !== 200) {
                  return undefined;
                }
                const page = transcriptPageResponseSchema.parse(
                  await res.json(),
                );
                const hasDelta = page.items.some(
                  (i) => i.nativeItemId === "item_eq" && i.role === "delta",
                );
                if (!hasDelta) {
                  return undefined;
                }
                const status = await client.getSessionStatus({ sessionId });
                return status.archiveSync?.state === "confirmed"
                  ? true
                  : undefined;
              },
              15_000,
              "initial delta confirmed on Hub",
            );

            writeFileSync(releaseEqGate, "go", "utf8");
            const waited = await client.waitForTurns({
              ids: [turnId],
              mode: "all",
              timeoutMs: 10_000,
            });
            assert.equal(waited.satisfied, true);

            // Wait for final + turn settlement confirmation on Hub.
            await waitForCondition(
              async () => {
                const status = await client.getSessionStatus({ sessionId });
                return status.archiveSync?.state === "confirmed" &&
                  status.latestTurn?.status === "completed"
                  ? true
                  : undefined;
              },
              15_000,
              "final transcript confirmed on Hub",
            );

            const localItems = await collectAllSdkTranscriptPages(client, {
              sessionId,
              limit: 25,
            });
            assert.ok(localItems.length > 50);

            const eqDelta = localItems.find(
              (i) => i.nativeItemId === "item_eq" && i.role === "delta",
            );
            const eqFinal = localItems.find(
              (i) => i.nativeItemId === "item_eq" && i.role === "final",
            );
            assert.ok(eqDelta !== undefined && eqFinal !== undefined);
            assert.deepStrictEqual(eqFinal.replacesEquivalentEntryIds, [
              eqDelta.entryId,
            ]);

            // Text output displays replacesEquivalentEntryIds on the final entry.
            const lastCliPage = await runSourceCliCommand({
              args: [
                "transcript",
                sessionId,
                "--limit",
                "50",
                "--cursor",
                (await client.listTranscript({ sessionId, limit: 50 }))
                  .nextCursor!,
                "--output",
                "text",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(lastCliPage.exitCode, 0);
            assert.ok(
              lastCliPage.stdout.includes(`replaces=${eqDelta.entryId}`),
            );

            // Stop local daemon completely, then read full paginated index + raw entry from Hub!
            await envCtx.stopDaemonGracefully();

            const hubItems: TranscriptEntryIndex[] = [];
            let hubCursor: string | undefined;
            while (true) {
              const res = await hubRead.api.v1.sessions[
                ":sessionId"
              ].transcript.$get({
                param: { sessionId },
                query: {
                  limit: "25",
                  ...(hubCursor !== undefined ? { cursor: hubCursor } : {}),
                },
              });
              assert.equal(res.status, 200);
              const page: TranscriptPageResponse =
                transcriptPageResponseSchema.parse(await res.json());
              hubItems.push(...page.items);
              if (page.nextCursor === undefined) {
                break;
              }
              hubCursor = page.nextCursor;
            }

            assert.deepStrictEqual(
              hubItems.map((i) => ({
                entryId: i.entryId,
                sequence: i.sequence,
                kind: i.kind,
                role: i.role,
                replacesEquivalentEntryIds: i.replacesEquivalentEntryIds,
              })),
              localItems.map((i) => ({
                entryId: i.entryId,
                sequence: i.sequence,
                kind: i.kind,
                role: i.role,
                replacesEquivalentEntryIds: i.replacesEquivalentEntryIds,
              })),
            );

            const hubEntryRes = await hubRead.api.v1["transcript-entries"][
              ":entryId"
            ].$get({
              param: { entryId: eqFinal.entryId },
            });
            assert.equal(hubEntryRes.status, 200);
            const hubEntry = transcriptRecordSchema.parse(
              await hubEntryRes.json(),
            );
            assert.equal(hubEntry.contentText, "Equivalent body");
          },
        );
      } finally {
        await hub.stop();
        rmSync(hubDir, { recursive: true, force: true });
        rmSync(mockDir, { recursive: true, force: true });
      }
    },
  );
});
