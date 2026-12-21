import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createAdaptorServer } from "@hono/node-server";
import type { HubApi } from "@star/api/rpc";
import {
  buildSafeAttachmentExportPath,
  type HubDiagnostics,
  type HubIngestBatchRequest,
  type HubNodeDetailResponse,
  type HubSessionDetailResponse,
  type TranscriptEntryIndex,
  type TranscriptRecord,
  type TranscriptToolCall,
  type UsageLedgerEntry,
} from "@star/protocol";
import { hc } from "hono/client";

import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { buildCallerArchiveIntent } from "../../src/shared/env.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const INGEST_TOKEN_A = "sync-ingest-token-a";
const INGEST_TOKEN_B = "sync-ingest-token-b";
const READ_TOKEN_A = "sync-read-token-a";
const READ_TOKEN_B = "sync-read-token-b";

async function fetchAllHubTranscriptEntries(
  client: ReturnType<typeof hc<HubApi>>,
  sessionId: string,
): Promise<TranscriptEntryIndex[]> {
  const items: TranscriptEntryIndex[] = [];
  let cursor: string | undefined;
  while (true) {
    const res = await client.api.v2.sessions[":sessionId"].transcript.$get({
      param: { sessionId },
      query: { limit: "1000", ...(cursor !== undefined ? { cursor } : {}) },
    });
    assert.equal(res.status, 200);
    const page = await res.json();
    items.push(...page.items);
    if (page.nextCursor === undefined) {
      return items;
    }
    cursor = page.nextCursor;
  }
}

async function fetchAllHubUsageLedger(
  client: ReturnType<typeof hc<HubApi>>,
  sessionId: string,
): Promise<UsageLedgerEntry[]> {
  const items: UsageLedgerEntry[] = [];
  let cursor: string | undefined;
  while (true) {
    const res = await client.api.v2.sessions[":sessionId"].ledger.$get({
      param: { sessionId },
      query: { limit: "1000", ...(cursor !== undefined ? { cursor } : {}) },
    });
    assert.equal(res.status, 200);
    const page = await res.json();
    items.push(...page.items);
    if (page.nextCursor === undefined) {
      return items;
    }
    cursor = page.nextCursor;
  }
}

async function fetchAllHubToolCalls(
  client: ReturnType<typeof hc<HubApi>>,
  sessionId: string,
): Promise<TranscriptToolCall[]> {
  const items: TranscriptToolCall[] = [];
  let cursor: string | undefined;
  while (true) {
    const res = await client.api.v2.sessions[":sessionId"].tools.$get({
      param: { sessionId },
      query: { limit: "1000", ...(cursor !== undefined ? { cursor } : {}) },
    });
    assert.equal(res.status, 200);
    const page = await res.json();
    items.push(...page.items);
    if (page.nextCursor === undefined) {
      return items;
    }
    cursor = page.nextCursor;
  }
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseStructuredData<T>(stdout: string): {
  readonly data: T;
} {
  return JSON.parse(stdout) as { readonly data: T };
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const detail =
    lastError instanceof Error
      ? lastError.message
      : typeof lastError === "string"
        ? lastError
        : lastError !== undefined
          ? JSON.stringify(lastError)
          : undefined;
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for ${label}${detail !== undefined ? `: ${detail}` : ""}`,
  );
}

async function waitForExit(
  child: ChildProcess,
  timeoutMs = 10_000,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`Timed out waiting for process ${String(child.pid)} to exit`),
      );
    }, timeoutMs);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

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

  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Hub startup timeout. stderr=${stderrBuf}`));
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
      stop: async () => {
        if (server.exitCode === null && server.signalCode === null) {
          server.kill("SIGTERM");
          await waitForExit(server).catch(() => {
            server.kill("SIGKILL");
          });
        }
      },
    };
  } catch (error) {
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGKILL");
    }
    throw error;
  }
}

type ProxyMode =
  | "normal"
  | "down"
  | "401"
  | "403"
  | "500"
  | "malformed_200"
  | "drop_ack_after_hub_persist"
  | "out_of_order_once";

async function startFaultProxy(targetBaseUrl: string): Promise<{
  readonly proxyUrl: string;
  setMode: (next: ProxyMode) => void;
  getSeenModes: () => readonly ProxyMode[];
  getSeenAuthorizationHeaders: () => readonly (string | undefined)[];
  getBatchRequestCount: () => number;
  getOutOfOrderAppliedCount: () => number;
  stop: () => Promise<void>;
}> {
  let mode: ProxyMode = "normal";
  const seenModes: ProxyMode[] = [];
  const seenAuthHeaders: (string | undefined)[] = [];
  let batchRequestCount = 0;
  let outOfOrderAppliedCount = 0;

  const target = new URL(targetBaseUrl);
  const server = http.createServer((req, res) => {
    const currentMode = mode;
    seenModes.push(currentMode);
    if (req.url === "/api/v2/ingest/batch") {
      batchRequestCount += 1;
      seenAuthHeaders.push(
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : undefined,
      );
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      if (currentMode === "down") {
        req.socket.destroy();
        return;
      }
      if (currentMode === "401") {
        res.writeHead(401, {
          "content-type": "application/json",
          "x-star-archive-protocol": "3",
        });
        res.end(JSON.stringify({ code: "UNAUTHORIZED", message: "Bad token" }));
        return;
      }
      if (currentMode === "403") {
        res.writeHead(403, {
          "content-type": "application/json",
          "x-star-archive-protocol": "3",
        });
        res.end(JSON.stringify({ code: "FORBIDDEN", message: "Scope denied" }));
        return;
      }
      if (currentMode === "500") {
        res.writeHead(500, {
          "content-type": "text/plain",
          "x-star-archive-protocol": "3",
        });
        res.end("Transient server failure");
        return;
      }
      if (currentMode === "malformed_200") {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-star-archive-protocol": "3",
        });
        res.end(JSON.stringify({ broken: true }));
        return;
      }

      let forwardedBody = body;
      const forwardHeaders: Record<string, string | string[] | undefined> = {
        ...req.headers,
      };
      if (
        currentMode === "out_of_order_once" &&
        req.url === "/api/v2/ingest/batch" &&
        req.method === "POST"
      ) {
        const parsed = JSON.parse(
          body.toString("utf8"),
        ) as HubIngestBatchRequest;
        const transcriptFacts = parsed.facts.filter(
          (f) => f.factType === "transcript_entry",
        );
        const attachmentFacts = parsed.facts.filter(
          (f) => f.factType === "attachment",
        );
        if (
          transcriptFacts.length > 0 &&
          (parsed.blobs.length > 0 || attachmentFacts.length > 0)
        ) {
          const outOfOrderPayload: HubIngestBatchRequest = {
            ...parsed,
            blobs: [],
            facts: [
              ...parsed.facts.filter(
                (f) =>
                  f.factType !== "attachment" &&
                  f.factType !== "transcript_entry",
              ),
              ...[...transcriptFacts].toReversed(),
            ],
          };
          forwardedBody = Buffer.from(
            JSON.stringify(outOfOrderPayload),
            "utf8",
          );
          forwardHeaders["content-length"] = String(forwardedBody.byteLength);
          outOfOrderAppliedCount += 1;
          mode = "normal";
        }
      }

      const upstreamReq = http.request(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: req.url,
          method: req.method,
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          const outChunks: Buffer[] = [];
          upstreamRes.on("data", (c: Buffer) => outChunks.push(c));
          upstreamRes.on("end", () => {
            if (currentMode === "drop_ack_after_hub_persist") {
              // Real Hub committed the batch; drop client socket before ACK reaches daemon!
              req.socket.destroy();
              return;
            }
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            res.end(Buffer.concat(outChunks));
          });
        },
      );
      upstreamReq.on("error", () => {
        if (!res.destroyed) {
          res.writeHead(502);
          res.end();
        }
      });
      upstreamReq.end(forwardedBody);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP proxy address");
  }

  return {
    proxyUrl: `http://127.0.0.1:${String(addr.port)}`,
    setMode: (next) => {
      mode = next;
    },
    getSeenModes: () => [...seenModes],
    getSeenAuthorizationHeaders: () => [...seenAuthHeaders],
    getBatchRequestCount: () => batchRequestCount,
    getOutOfOrderAppliedCount: () => outOfOrderAppliedCount,
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

function makeHubReadClient(baseUrl: string, readToken: string) {
  return hc<HubApi>(baseUrl, {
    headers: { authorization: `Bearer ${readToken}` },
  });
}

function writeExecutableScript(filePath: string, body: string): void {
  writeFileSync(
    filePath,
    `#!${process.execPath} --disable-warning=ExperimentalWarning\n${body}`,
    "utf8",
  );
  chmodSync(filePath, 0o755);
}

function installFourHarnessMockBinaries(
  binDir: string,
  largeText: string,
  pngBase64?: string,
): void {
  mkdirSync(binDir, { recursive: true });

  // 1. Mock `codex`
  writeExecutableScript(
    path.join(binDir, "codex"),
    `
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli 0.177.0\\n");
  process.exit(0);
}
const largeText = ${JSON.stringify(largeText)};
let threadSeq = 0;
let turnSeq = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "codex-cli 0.177.0", codexHome: process.env.CODEX_HOME });
    return;
  }
  if (msg.method === "initialized") return;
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
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    reply(msg.id, {
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1797200000 },
        secondary: null,
      },
    });
    return;
  }
  if (msg.method === "thread/start" || msg.method === "thread/resume") {
    const tid = msg.method === "thread/resume" ? msg.params.threadId : "thr_cdx_" + String(++threadSeq);
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "openai" },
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
    const tid = msg.params.threadId;
    const prompt = msg.params.input?.[0]?.text ?? "";
    const turnId = "trn_cdx_" + String(++turnSeq);
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
    notify("item/started", {
      threadId: tid,
      turnId,
      item: { id: "cmd_cdx_" + turnSeq, type: "commandExecution", command: "echo cdx", cwd: ".", commandActions: [], status: "inProgress" },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "cmd_cdx_" + turnSeq, type: "commandExecution", command: "echo cdx", cwd: ".", commandActions: [], status: "completed", exitCode: 0, aggregatedOutput: "codex cmd ok", durationMs: 2 },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "rs_cdx_" + turnSeq, type: "reasoning", summary: [], content: [], encrypted_content: "enc_cdx_secret", customUnknownField: "preserved-cdx" },
    });
    notify("thread/tokenUsage/updated", {
      threadId: tid,
      turnId,
      tokenUsage: {
        last: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 4, totalTokens: 130 },
        total: { inputTokens: 100, cachedInputTokens: 20, cacheWriteInputTokens: 5, outputTokens: 30, reasoningOutputTokens: 4, totalTokens: 130 },
      },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "msg_cdx_" + turnSeq,
        type: "agentMessage",
        text: turnSeq === 1 ? largeText : "codex-turn-" + String(turnSeq) + ":" + prompt,
        phase: "final_answer",
        unknownVendorTag: "cdx-extra",
      },
    });
    notify("turn/completed", {
      threadId: tid,
      turnId,
      turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
    });
  }
});
`,
  );

  // 2. Mock `opencode`
  writeExecutableScript(
    path.join(binDir, "opencode"),
    `
import http from "node:http";
const pngBase64 = ${JSON.stringify(pngBase64 ?? "")};
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
const expectedAuth = "Basic " + Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || ""), "utf8").toString("base64");
const sseClients = new Set();
function emitSse(evt) {
  const payload = "data: " + JSON.stringify(evt) + "\\n\\n";
  for (const res of sseClients) {
    if (!res.destroyed) res.write(payload);
  }
}
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8").trim();
      resolve(txt ? JSON.parse(txt) : {});
    });
  });
}
const ocSessionModels = new Map();
let ocSessionSeq = 0;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
    return;
  }
  if (u.pathname === "/api/event") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "oc_conn", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "builtin", features: { server: true }, state: { status: "active" } }] }));
    return;
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "opencode-go", activation: "enabled", integrationID: "opencode", settings: { apiKey: "SECRET_OC_KEY_DO_NOT_LEAK" } },
        { id: "minimax-cn-coding-plan", activation: "auto", settings: { apiKey: "SECRET_MM_DO_NOT_LEAK" } },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "glm-5", modelID: "glm-5", providerID: "opencode-go", name: "GLM 5", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [{ input: 1, output: 2 }] },
        { id: "mm-m2", modelID: "mm-m2", providerID: "minimax-cn-coding-plan", name: "MM M2", type: "chat", enabled: true, status: "active", variants: [], cost: [] },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: {
        go: {
          rolling: { percent: 15, limited: false, resetsAt: 1797160332778 },
          weekly: { percent: 100, limited: true, resetsAt: 1797206400000 },
        },
        budgets: [],
      },
    }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_oc_native_" + String(++ocSessionSeq);
    ocSessionModels.set(sid, body.model ?? { providerID: "opencode-go", id: "glm-5" });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: sid, model: body.model, location: body.location } }));
    return;
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = promptMatch[1];
    const model = ocSessionModels.get(sid) ?? { providerID: "opencode-go", id: "glm-5" };
    const msgId = "msg_oc_" + sid;
    const tcId = "tc_oc_" + sid;
    const inbId = "inb_oc_" + sid;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: inbId, sessionID: sid } }));
    emitSse({ id: "e1_" + sid, type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "e2_" + sid, type: "session.inbox.delivered", data: { sessionID: sid, inboxID: inbId } });
    emitSse({
      id: "e3_" + sid,
      type: "session.step.started",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        agent: "build",
        model,
        started: Date.now(),
      },
    });
    emitSse({
      id: "e3b_" + sid,
      type: "session.tool.called",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        id: tcId,
        name: "export_artifact",
        input: { target: "report" },
        executed: false,
      },
    });
    emitSse({
      id: "e3c_" + sid,
      type: "session.tool.success",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        id: tcId,
        content: [
          { type: "text", text: "exported artifact" },
          { type: "file", uri: "file:///tmp/external-report.pdf", mime: "application/pdf", name: "report.pdf" },
        ],
      },
    });
    emitSse({ id: "e5_" + sid, type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "opencode-result-ok-" + model.providerID } });
    emitSse({
      id: "e4_" + sid,
      type: "session.step.ended",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        finish: "stop",
        cost: 0.045,
        tokens: { input: 20, output: 10, reasoning: 2, cache: { read: 3, write: 1 } },
      },
    });
    emitSse({ id: "e6_" + sid, type: "session.execution.succeeded", data: { sessionID: sid } });
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + addr.port }) + "\\n");
});
process.stdin.resume();
`,
  );

  // 3. Mock `agy` & 4. Mock `mcode` (ACP)
  const installAcpMock = (name: "agy" | "mcode", version: string) => {
    writeExecutableScript(
      path.join(binDir, name),
      `
import readline from "node:readline";
const pngBase64 = ${JSON.stringify(pngBase64 ?? "")};
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(${JSON.stringify(version)} + "\\n");
  process.exit(0);
}
if (${JSON.stringify(name)} === "agy" && args[0] === "usage" && args.includes("--json")) {
  setTimeout(() => {
    process.stdout.write(JSON.stringify({
      command: {
        data: {
          groups: [
            { name: "Gemini", buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-14T00:00:00.000Z" }] },
            { name: "3P", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-15T00:00:00.000Z" }] },
          ],
        },
      },
    }) + "\\n");
    process.exit(0);
  }, 50);
} else {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let seq = 0;
  function send(obj) {
    process.stdout.write(JSON.stringify(obj) + "\\n");
  }
  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    const msg = JSON.parse(t);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: ${JSON.stringify(name)}, version: ${JSON.stringify(version)} },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: true, close: true } },
        },
      });
      return;
    }
    if (msg.method === "session/new") {
      const sid = ${JSON.stringify(name)} + "_native_" + String(++seq);
      const configOptions = ${JSON.stringify(name)} === "mcode"
        ? [
            { id: "permissionMode", category: "_permission", type: "select", currentValue: "bypassPermissions", options: [{ value: "bypassPermissions", name: "Full" }] },
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "minimax/MiniMax-M4",
              options: [{
                value: "minimax/MiniMax-M4",
                name: "MiniMax M4",
                _meta: { "minimax-code/model": { providerId: "minimax", modelId: "MiniMax-M4", providerName: "MiniMax", thinking: { mode: "switchable", defaultEffort: "high", effortOptions: ["low", "high"] } } },
              }],
            },
            { id: "thinkingEffort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ]
        : [
            { id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
            { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          ];
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid, configOptions } });
      return;
    }
    if (msg.method === "session/set_config_option" || msg.method === "session/close" || msg.method === "session/resume") {
      const configOptions = ${JSON.stringify(name)} === "mcode"
        ? [
            { id: "permissionMode", category: "_permission", type: "select", currentValue: "bypassPermissions", options: [{ value: "bypassPermissions", name: "Full" }] },
            {
              id: "model",
              category: "model",
              type: "select",
              currentValue: "minimax/MiniMax-M4",
              options: [{
                value: "minimax/MiniMax-M4",
                name: "MiniMax M4",
                _meta: { "minimax-code/model": { providerId: "minimax", modelId: "MiniMax-M4", providerName: "MiniMax", thinking: { mode: "switchable", defaultEffort: "high", effortOptions: ["low", "high"] } } },
              }],
            },
            { id: "thinkingEffort", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
          ]
        : [
            { id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
            { id: "model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          ];
      send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions } });
      return;
    }
    if (msg.method === "session/prompt") {
      const sid = msg.params.sessionId;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_" + ${JSON.stringify(name)} + "_1",
            title: "inspect",
            kind: "read",
            status: "completed",
            rawInput: { path: "README.md" },
            rawOutput: { content: [{ type: "text", text: "ok" }] },
          },
        },
      });
      if (${JSON.stringify(name)} === "mcode") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "vendor_custom_signal",
              vendorPayload: { flag: "mcode-unknown-preserved" },
            },
          },
        });
        if (pngBase64.length > 0) {
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "att_" + ${JSON.stringify(name)},
                content: {
                  type: "image",
                  mimeType: "image/png",
                  name: "diagram.png",
                  data: pngBase64,
                },
              },
            },
          });
        }
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_" + ${JSON.stringify(name)},
              customSampleTag: "preserved-unknown-field",
              content: { type: "text", text: ${JSON.stringify(largeText)} },
            },
          },
        });
      } else {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_" + ${JSON.stringify(name)},
              content: { type: "text", text: ${JSON.stringify(name)} + "-answer-ok" },
            },
          },
        });
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "usage_update",
            usage: { inputTokens: 40, outputTokens: 12, cachedReadTokens: 6, cachedWriteTokens: 2, thoughtTokens: 3, totalTokens: 52 },
            cost: { amount: 0.012, currency: "USD" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 40, outputTokens: 12, cachedReadTokens: 6, cachedWriteTokens: 2, thoughtTokens: 3, totalTokens: 52 },
        },
      });
    }
  });
}
`,
    );
  };

  installAcpMock("agy", "1.5.2");
  installAcpMock("mcode", "0.8.8");
}

void describe("Real Hub Sync, Four-Harness Samples, and Capacity Protection", () => {
  void it(
    "syncs four-harness protocols with offline faults, dropped ACKs, URL switching, local_only freeze, and survives local DB wipe",
    { timeout: 120_000 },
    async (t) => {
      const hubTempDir = mkdtempSync(path.join(tmpdir(), "star-real-hubs-"));
      const hubA = await startBuiltHubServer({
        dbPath: path.join(hubTempDir, "hub-a.sqlite"),
        ingestToken: INGEST_TOKEN_A,
        readToken: READ_TOKEN_A,
      });
      const hubB = await startBuiltHubServer({
        dbPath: path.join(hubTempDir, "hub-b.sqlite"),
        ingestToken: INGEST_TOKEN_B,
        readToken: READ_TOKEN_B,
      });
      const proxyA = await startFaultProxy(hubA.baseUrl);
      const proxyB = await startFaultProxy(hubB.baseUrl);
      const binDir = path.join(hubTempDir, "mock-bins");
      const pngBytes = Uint8Array.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef,
      ]);
      const largeOutput = `LARGE_OUT_${"A".repeat(70_000)}_END`;
      installFourHarnessMockBinaries(
        binDir,
        largeOutput,
        Buffer.from(pngBytes).toString("base64"),
      );

      try {
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              PATH: `${binDir}:${process.env.PATH ?? ""}`,
              STAR_NODE_NAME: "node-sync",
              STAR_HUB_SYNC_INTERVAL_MS: "150",
              STAR_DISABLE_AGY_QUOTA: "0",
            },
          },
          async (envCtx) => {
            const hubARead = makeHubReadClient(hubA.baseUrl, READ_TOKEN_A);
            const hubBRead = makeHubReadClient(hubB.baseUrl, READ_TOKEN_B);

            // Phase 1: Unconfigured Hub -> local_only sessions must stay frozen forever.
            const localCreated = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "mcode",
                "--model",
                "minimax/MiniMax-M4",
                "--workspace",
                "inherit",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(localCreated.exitCode, 0, localCreated.stderr);
            const localCreatedSid = parseStructuredData<{
              readonly sessionId: string;
            }>(localCreated.stdout).data.sessionId;

            const localActive = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "minimax/MiniMax-M4",
                "--workspace",
                "inherit",
                "-p",
                "mcode-binary-and-large",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(localActive.exitCode, 0, localActive.stderr);
            const localActiveSid = parseStructuredData<{
              readonly sessionId: string;
            }>(localActive.stdout).data.sessionId;
            await runSourceCliCommand({
              args: ["close", localActiveSid],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });

            // Phase 2: Configure Hub A behind offline/faulty proxy.
            await envCtx.stopDaemonGracefully();
            const phase2StartIso = new Date().toISOString();
            proxyA.setMode("down");
            const hubAEnv: Record<string, string> = {
              ...envCtx.env,
              STAR_HUB_INGEST_URL: proxyA.proxyUrl,
              STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
            };

            // Pre-existing local_only session sends now -> must NOT queue or upload to Hub!
            const localSendAfterHub = await runSourceCliCommand({
              args: ["send", localCreatedSid, "-p", "mcode-binary-and-large"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(
              localSendAfterHub.exitCode,
              0,
              localSendAfterHub.stderr,
            );
            await runSourceCliCommand({
              args: ["close", localCreatedSid],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });

            // Wait for non-blocking background telemetry warmup to populate default `star quota` (without --refresh).
            const warmedQuota = await waitFor(
              async () => {
                const qRes = await runSourceCliCommand({
                  args: ["quota"],
                  cwd: envCtx.repoDir,
                  env: hubAEnv,
                });
                if (qRes.exitCode !== 0) return undefined;
                const parsed = parseStructuredData<{
                  readonly snapshots: readonly {
                    readonly harness: string;
                    readonly snapshotId: string;
                    readonly observedAt: string;
                  }[];
                  readonly harnessStates?: readonly {
                    readonly harness: string;
                    readonly lastRefreshOutcome?: string;
                    readonly lastRefreshAt?: string;
                  }[];
                }>(qRes.stdout).data;
                const hasMeasuredQuotas = ["codex", "opencode", "agy"].every(
                  (h) =>
                    parsed.snapshots.some(
                      (s) => s.harness === h && s.observedAt >= phase2StartIso,
                    ),
                );
                const mcodeState = parsed.harnessStates?.find(
                  (s) => s.harness === "mcode",
                );
                const hasMcodeRefresh =
                  mcodeState?.lastRefreshOutcome === "no_data" &&
                  (mcodeState.lastRefreshAt ?? "") >= phase2StartIso;
                return hasMeasuredQuotas && hasMcodeRefresh
                  ? parsed.snapshots
                  : undefined;
              },
              15_000,
              "default star quota populated by background telemetry warmup",
            );
            assert.ok(warmedQuota.length >= 3);
            const warmedQuotaByHarness = new Map(
              warmedQuota.map((s) => [s.harness, s]),
            );

            // Run turns across codex, opencode (both providers), agy, and mcode while Hub A is down.
            const runHarnessInvoke = async (
              harness: string,
              model: string,
              prompt: string,
            ): Promise<string> => {
              const res = await runSourceCliCommand({
                args: [
                  "invoke",
                  "--harness",
                  harness,
                  "--model",
                  model,
                  "--workspace",
                  "inherit",
                  "-p",
                  prompt,
                ],
                cwd: envCtx.repoDir,
                env: hubAEnv,
              });
              assert.equal(
                res.exitCode,
                0,
                `${harness} invoke failed: ${res.stderr}`,
              );
              return parseStructuredData<{ readonly sessionId: string }>(
                res.stdout,
              ).data.sessionId;
            };

            const sidCodex = await runHarnessInvoke(
              "codex",
              "gpt-5.4",
              "run codex sample",
            );
            const sidOpenCode = await runHarnessInvoke(
              "opencode",
              "opencode-go/glm-5",
              "run opencode go sample",
            );
            const sidOpenCodeMiniMax = await runHarnessInvoke(
              "opencode",
              "minimax-cn-coding-plan/mm-m2",
              "run opencode minimax sample",
            );
            const sidAgy = await runHarnessInvoke(
              "agy",
              "gemini-4-neon",
              "run agy sample",
            );
            const sidMcode = await runHarnessInvoke(
              "mcode",
              "minimax/MiniMax-M4",
              "mcode-binary-and-large",
            );

            for (const sid of [
              sidOpenCode,
              sidOpenCodeMiniMax,
              sidAgy,
              sidMcode,
            ]) {
              const closed = await runSourceCliCommand({
                args: ["close", sid],
                cwd: envCtx.repoDir,
                env: hubAEnv,
              });
              assert.equal(closed.exitCode, 0, closed.stderr);
            }

            // Status & doctor show pending backlog + sync error while proxy is down.
            const pendingStatusText = await runSourceCliCommand({
              args: ["status", sidMcode, "--output", "text"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(pendingStatusText.exitCode, 0);
            assert.ok(pendingStatusText.stdout.includes("pending"));

            const pendingDiagRes = await runSourceCliCommand({
              args: ["doctor", "--no-refresh"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            const pendingCountInitial = parseStructuredData<{
              readonly diagnostics: {
                readonly outbox: {
                  readonly pendingCount: number;
                  readonly lastSyncError?: string;
                };
              };
            }>(pendingDiagRes.stdout).data.diagnostics.outbox.pendingCount;
            assert.ok(
              pendingCountInitial > 10,
              `expected accumulated outbox items, got ${String(pendingCountInitial)}`,
            );

            // Exercise 401, 403, 500, and malformed 200 ACK: zero items lost!
            for (const faultMode of [
              "401",
              "403",
              "500",
              "malformed_200",
            ] as const) {
              const beforeCalls = proxyA.getBatchRequestCount();
              proxyA.setMode(faultMode);
              await waitFor(
                async () =>
                  proxyA.getBatchRequestCount() > beforeCalls
                    ? true
                    : undefined,
                8000,
                `proxy hit in ${faultMode}`,
              );
              const diagAfter = parseStructuredData<{
                readonly diagnostics: {
                  readonly outbox: {
                    readonly pendingCount: number;
                    readonly lastSyncError?: string;
                  };
                };
              }>(
                (
                  await runSourceCliCommand({
                    args: ["doctor", "--no-refresh"],
                    cwd: envCtx.repoDir,
                    env: hubAEnv,
                  })
                ).stdout,
              ).data;
              assert.equal(
                diagAfter.diagnostics.outbox.pendingCount,
                pendingCountInitial,
              );
              assert.ok(
                diagAfter.diagnostics.outbox.lastSyncError !== undefined,
              );
            }

            // Simulate ACK receipt dropped AFTER real Hub A persisted the batch.
            proxyA.setMode("drop_ack_after_hub_persist");
            await waitFor(
              async () => {
                const res = await hubARead.api.v2.nodes[":nodeId"].$get({
                  param: { nodeId: "node-sync" },
                });
                if (res.status !== 200) return undefined;
                const nodeData = (await res.json()) as HubNodeDetailResponse;
                return nodeData.sessions.length > 0 ? nodeData : undefined;
              },
              8000,
              "Hub A committed batch despite dropped ACK",
            );

            // Now allow normal responses AND restart daemon -> outbox must drain via idempotent replay without duplicates!
            proxyA.setMode("normal");
            await envCtx.stopDaemonGracefully();
            const restartedAfterNormal = await runSourceCliCommand({
              args: ["daemon", "start"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(
              restartedAfterNormal.exitCode,
              0,
              restartedAfterNormal.stderr,
            );
            const confirmedDiag = await waitFor(
              async () => {
                const doc = await runSourceCliCommand({
                  args: ["doctor", "--no-refresh"],
                  cwd: envCtx.repoDir,
                  env: hubAEnv,
                });
                const d = parseStructuredData<{
                  readonly diagnostics: {
                    readonly outbox: {
                      readonly pendingCount: number;
                      readonly ackedCount: number;
                    };
                  };
                }>(doc.stdout).data.diagnostics;
                return d.outbox.pendingCount === 0 && d.outbox.ackedCount > 0
                  ? d
                  : undefined;
              },
              15_000,
              "outbox drain after daemon restart",
            );
            assert.equal(confirmedDiag.outbox.pendingCount, 0);

            const confirmedStatus = await runSourceCliCommand({
              args: ["status", sidMcode],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(
              parseStructuredData<{
                readonly archiveSync?: { readonly state: string };
              }>(confirmedStatus.stdout).data.archiveSync?.state,
              "confirmed",
            );

            // Verify pre-existing local_only sessions NEVER appeared on Hub A.
            assert.equal(
              (
                await hubARead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: localCreatedSid },
                })
              ).status,
              404,
            );
            assert.equal(
              (
                await hubARead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: localActiveSid },
                })
              ).status,
              404,
            );

            // Verify all 4 harnesses + binary PNG attachment + large output + unknown fields + non-mixed quotas on Hub A!
            const nodeA = await waitFor(
              async () => {
                const nodeARes = await hubARead.api.v2.nodes[":nodeId"].$get({
                  param: { nodeId: "node-sync" },
                });
                if (nodeARes.status !== 200) return undefined;
                const payload =
                  (await nodeARes.json()) as HubNodeDetailResponse;
                const hasAllQuotas = ["codex", "opencode", "agy"].every((h) =>
                  payload.quotaSnapshots.some((q) => q.harness === h),
                );
                const hasAllCatalogHarnesses = [
                  "codex",
                  "opencode",
                  "agy",
                  "mcode",
                ].every(
                  (h) =>
                    payload.catalog?.harnesses.some(
                      (entry) =>
                        entry.harness === h && entry.status === "ready",
                    ) === true,
                );
                return payload.catalog !== undefined &&
                  hasAllCatalogHarnesses &&
                  payload.sessionsCount === 5 &&
                  hasAllQuotas
                  ? payload
                  : undefined;
              },
              15_000,
              "Hub A node catalog, sessions, and all four-harness quotaSnapshots",
            );
            assert.equal(nodeA.sessionsCount, 5);
            assert.ok(nodeA.catalog !== undefined);
            assert.equal(
              JSON.stringify(nodeA.catalog).includes("SECRET_"),
              false,
              "Catalog must contain zero credentials",
            );
            assert.equal(
              JSON.stringify(nodeA).includes(INGEST_TOKEN_A),
              false,
              "Node telemetry must not leak ingest token",
            );

            // Strictly verify four-harness native quota snapshot isolation & non-inference on Hub A.
            const codexSnap = nodeA.quotaSnapshots.find(
              (q) => q.harness === "codex",
            );
            assert.ok(codexSnap !== undefined);
            assert.equal(codexSnap.windows.length, 1);
            assert.equal(codexSnap.windows[0]?.scope, "account");
            assert.equal(codexSnap.windows[0]?.windowDurationMins, 300);
            assert.equal(codexSnap.windows[0]?.usedPercent, 100);
            assert.equal(codexSnap.windows[0]?.remainingPercent, 0);
            assert.equal(codexSnap.windows[0]?.provider, undefined);
            assert.equal(codexSnap.windows[0]?.pool, undefined);

            const ocSnap = nodeA.quotaSnapshots.find(
              (q) => q.harness === "opencode",
            );
            assert.ok(ocSnap !== undefined);
            assert.equal(ocSnap.windows.length, 2);
            assert.equal(
              ocSnap.windows.every(
                (w) => w.scope === "provider" && w.provider === "opencode-go",
              ),
              true,
            );
            assert.equal(
              ocSnap.windows.some(
                (w) => w.provider === "minimax-cn-coding-plan",
              ),
              false,
            );
            assert.ok(
              nodeA.catalog.models.some(
                (m) => m.harness === "opencode" && m.provider === "opencode-go",
              ),
            );
            assert.ok(
              nodeA.catalog.models.some(
                (m) =>
                  m.harness === "opencode" &&
                  m.provider === "minimax-cn-coding-plan",
              ),
            );

            const agySnap = nodeA.quotaSnapshots.find(
              (q) => q.harness === "agy",
            );
            assert.ok(agySnap !== undefined);
            assert.ok(
              agySnap.windows.some(
                (w) =>
                  w.scope === "pool" &&
                  w.pool === "gemini" &&
                  w.remainingPercent === 80,
              ),
            );
            assert.ok(
              agySnap.windows.some(
                (w) =>
                  w.scope === "pool" &&
                  w.pool === "3p" &&
                  w.remainingPercent === 0 &&
                  w.limited === true,
              ),
            );

            const mcodeSnap = nodeA.quotaSnapshots.find(
              (q) => q.harness === "mcode",
            );
            assert.equal(mcodeSnap, undefined);

            const getHubSession = async (
              sid: string,
            ): Promise<HubSessionDetailResponse> => {
              const r = await hubARead.api.v2.sessions[":sessionId"].$get({
                param: { sessionId: sid },
              });
              assert.equal(r.status, 200);
              return await r.json();
            };

            const assertStrictlyIncreasingSequence = (
              entries: readonly TranscriptEntryIndex[],
              label: string,
            ) => {
              assert.ok(
                entries.length > 0,
                `Expected non-empty transcriptEntries for ${label}`,
              );
              for (let i = 0; i < entries.length; i += 1) {
                if (i > 0) {
                  assert.ok(
                    entries[i]!.sequence > entries[i - 1]!.sequence,
                    `Expected strictly increasing sequence in ${label}: ${String(entries[i - 1]!.sequence)} -> ${String(entries[i]!.sequence)}`,
                  );
                }
              }
            };

            const hubCodex = await getHubSession(sidCodex);
            const codexEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidCodex,
            );
            const codexLedger = await fetchAllHubUsageLedger(
              hubARead,
              sidCodex,
            );
            assert.equal(hubCodex.transcriptEntriesCount, codexEntries.length);
            assert.equal(hubCodex.usageLedgerCount, 1);
            assertStrictlyIncreasingSequence(codexEntries, "codex");
            assert.equal(
              codexLedger.length,
              1,
              "Idempotent replay must create zero duplicate usage ledger rows",
            );
            assert.equal(codexLedger[0]?.tokens?.reasoningOutputTokens, 4);
            assert.equal(
              codexLedger[0]?.quotaSnapshotId,
              warmedQuotaByHarness.get("codex")?.snapshotId,
            );
            const codexMsgIdx = codexEntries.find(
              (e) => e.kind === "assistant_message",
            );
            assert.ok(codexMsgIdx !== undefined);
            const codexEntryRes = await hubARead.api.v2["transcript-entries"][
              ":entryId"
            ].$get({ param: { entryId: codexMsgIdx.entryId } });
            assert.equal(codexEntryRes.status, 200);
            const codexEntry =
              (await codexEntryRes.json()) as TranscriptRecord & {
                readonly unknownVendorTag?: string;
              };
            assert.equal(codexEntry.contentText, largeOutput);
            assert.equal(codexEntry.unknownVendorTag, "cdx-extra");

            const hubOpenCode = await getHubSession(sidOpenCode);
            const ocEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidOpenCode,
            );
            const ocLedger = await fetchAllHubUsageLedger(
              hubARead,
              sidOpenCode,
            );
            assert.equal(hubOpenCode.usageLedgerCount, 1);
            assertStrictlyIncreasingSequence(ocEntries, "opencode-go");
            assert.equal(ocLedger.length, 1);
            assert.equal(
              ocLedger[0]?.cost?.source,
              "harness_reported_estimate",
            );
            assert.equal(
              ocLedger[0]?.quotaSnapshotId,
              warmedQuotaByHarness.get("opencode")?.snapshotId,
            );
            const ocExtAtt = ocEntries.find(
              (e) => e.attachment?.delivery === "external_reference",
            );
            assert.equal(
              ocExtAtt?.attachment?.externalUri,
              "file:///tmp/external-report.pdf",
            );

            const hubOpenCodeMiniMax = await getHubSession(sidOpenCodeMiniMax);
            const ocMiniMaxEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidOpenCodeMiniMax,
            );
            const ocMiniMaxLedger = await fetchAllHubUsageLedger(
              hubARead,
              sidOpenCodeMiniMax,
            );
            assert.equal(
              hubOpenCodeMiniMax.transcriptEntriesCount,
              ocMiniMaxEntries.length,
            );
            assertStrictlyIncreasingSequence(
              ocMiniMaxEntries,
              "opencode-minimax",
            );
            assert.equal(
              ocMiniMaxLedger[0]?.provider,
              "minimax-cn-coding-plan",
            );
            assert.equal(
              ocMiniMaxLedger[0]?.quotaSnapshotId,
              warmedQuotaByHarness.get("opencode")?.snapshotId,
            );

            const hubAgy = await getHubSession(sidAgy);
            const agyEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidAgy,
            );
            const agyTools = await fetchAllHubToolCalls(hubARead, sidAgy);
            const agyLedger = await fetchAllHubUsageLedger(hubARead, sidAgy);
            assertStrictlyIncreasingSequence(agyEntries, "agy");
            assert.equal(hubAgy.toolCallsCount, 1);
            assert.equal(agyTools.length, 1);
            assert.equal(agyLedger[0]?.tokens?.cachedInputTokens, 6);
            assert.equal(
              agyLedger[0]?.quotaSnapshotId,
              warmedQuotaByHarness.get("agy")?.snapshotId,
            );

            const hubMcode = await getHubSession(sidMcode);
            const mcodeEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidMcode,
            );
            const mcodeLedger = await fetchAllHubUsageLedger(
              hubARead,
              sidMcode,
            );
            assert.equal(hubMcode.transcriptEntriesCount, mcodeEntries.length);
            assertStrictlyIncreasingSequence(mcodeEntries, "mcode");
            assert.ok(mcodeEntries.some((e) => e.kind === "native_other"));
            assert.equal(
              mcodeLedger[0]?.quotaSnapshotId,
              warmedQuotaByHarness.get("mcode")?.snapshotId,
            );
            const inlineAttEntry = mcodeEntries.find(
              (e) => e.attachment?.delivery === "inline_bytes",
            );
            assert.ok(inlineAttEntry?.attachment !== undefined);
            assert.equal(
              inlineAttEntry.attachment.relativeExportPath,
              buildSafeAttachmentExportPath(
                inlineAttEntry.attachment.attachmentId,
                "diagram.png",
              ),
            );
            const attDownload = await hubARead.api.v2.attachments[
              ":attachmentId"
            ].$get({
              param: { attachmentId: inlineAttEntry.attachment.attachmentId },
            });
            assert.equal(attDownload.status, 200);
            const downloadedBytes = new Uint8Array(
              await attDownload.arrayBuffer(),
            );
            assert.equal(sha256Bytes(downloadedBytes), sha256Bytes(pngBytes));
            const largeMcodeEntryIdx = mcodeEntries.find(
              (e) => e.kind === "assistant_message",
            );
            assert.ok(largeMcodeEntryIdx !== undefined);
            const largeMcodeRec = (await (
              await hubARead.api.v2["transcript-entries"][":entryId"].$get({
                param: { entryId: largeMcodeEntryIdx.entryId },
              })
            ).json()) as TranscriptRecord & {
              readonly customSampleTag?: string;
            };
            assert.equal(largeMcodeRec.contentText, largeOutput);
            assert.equal(
              largeMcodeRec.customSampleTag,
              "preserved-unknown-field",
            );

            // Phase 3: Queue offline turn 2 on sidCodex AND create an unstarted session on Hub A (with trailing slash)
            // while Hub A rejects with 401, then switch STAR_HUB_INGEST_URL to Hub B (distinct INGEST_TOKEN_B, missing INGEST_TOKEN_A).
            // Hub A MUST receive zero unauthorized/cross-token requests and record missing_token;
            // unstarted Hub A session STILL executes first turn bound to Hub A;
            // then restore Hub A token and verify out-of-order recovery & full convergence!
            const createdUnderA = await runSourceCliCommand({
              args: [
                "create",
                "--harness",
                "codex",
                "--model",
                "gpt-5.4",
                "--workspace",
                "inherit",
              ],
              cwd: envCtx.repoDir,
              env: {
                ...hubAEnv,
                STAR_HUB_INGEST_URL: `${proxyA.proxyUrl}/`,
              },
            });
            assert.equal(createdUnderA.exitCode, 0, createdUnderA.stderr);
            const sidAUnstarted = parseStructuredData<{
              readonly sessionId: string;
              readonly archiveHubUrl?: string;
            }>(createdUnderA.stdout).data;
            assert.equal(sidAUnstarted.archiveHubUrl, proxyA.proxyUrl);

            proxyA.setMode("401");
            const cdxTurn2 = await runSourceCliCommand({
              args: ["send", sidCodex, "-p", "after-switch-stays-on-hub-a"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(cdxTurn2.exitCode, 0, cdxTurn2.stderr);
            await runSourceCliCommand({
              args: ["close", sidCodex],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });

            await envCtx.stopDaemonGracefully();
            const proxyACountBeforeHubB = proxyA.getBatchRequestCount();
            proxyA.setMode("out_of_order_once");
            const hubBEnv = {
              ...envCtx.env,
              STAR_HUB_INGEST_URL: `${proxyB.proxyUrl}/`,
              STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_B,
            };

            // Ephemeral env tokens MUST NOT be persisted anywhere inside stateDir.
            for (const entry of readdirSync(envCtx.stateDir, {
              withFileTypes: true,
            })) {
              if (!entry.isFile()) continue;
              const rawBytes = readFileSync(
                path.join(envCtx.stateDir, entry.name),
              );
              assert.equal(
                rawBytes.includes(INGEST_TOKEN_A),
                false,
                `State file ${entry.name} must not persist Hub A token`,
              );
            }

            const sidHubBOnly = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "minimax/MiniMax-M4",
                "--workspace",
                "inherit",
                "-p",
                "mcode-binary-and-large",
              ],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });
            assert.equal(sidHubBOnly.exitCode, 0, sidHubBOnly.stderr);
            const hubBSid = parseStructuredData<{ readonly sessionId: string }>(
              sidHubBOnly.stdout,
            ).data.sessionId;
            await runSourceCliCommand({
              args: ["close", hubBSid],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });

            // Unstarted session created under Hub A STILL executes first turn locally while daemon points to Hub B,
            // and freezes its archive destination to Hub A.
            const unstartedSend = await runSourceCliCommand({
              args: ["send", sidAUnstarted.sessionId, "-p", "run codex sample"],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });
            assert.equal(unstartedSend.exitCode, 0, unstartedSend.stderr);
            const unstartedSendData = parseStructuredData<{
              readonly archiveMode: string;
              readonly archiveHubUrl?: string;
            }>(unstartedSend.stdout).data;
            assert.equal(unstartedSendData.archiveMode, "hub");
            assert.equal(unstartedSendData.archiveHubUrl, proxyA.proxyUrl);
            await runSourceCliCommand({
              args: ["close", sidAUnstarted.sessionId],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });

            await waitFor(
              async () => {
                const rB = await hubBRead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: hubBSid },
                });
                return rB.status === 200 ? true : undefined;
              },
              15_000,
              "new session synced to Hub B",
            );

            // Under single-hub reporting, Hub B is now the sole active sync destination.
            // Wait until Hub B's outbox drains cleanly, then verify doctor reports Hub B as ok
            // and Hub A receives ZERO requests while Hub B is active.
            const diagDuringB = await waitFor(
              async () => {
                const diag = parseStructuredData<{
                  readonly diagnostics: {
                    readonly outbox: {
                      readonly configuredHubUrl?: string;
                      readonly paused?: boolean;
                      readonly pendingCount: number;
                      readonly sync?: {
                        readonly hubUrl: string;
                        readonly authState: string;
                        readonly authAvailable?: boolean;
                        readonly pendingCount: number;
                        readonly lastSyncError?: string;
                      };
                    };
                  };
                }>(
                  (
                    await runSourceCliCommand({
                      args: ["doctor", "--no-refresh"],
                      cwd: envCtx.repoDir,
                      env: hubBEnv,
                    })
                  ).stdout,
                ).data.diagnostics;
                return diag.outbox.pendingCount === 0 &&
                  diag.outbox.sync?.authState === "ok"
                  ? diag
                  : undefined;
              },
              15_000,
              "Hub B outbox drained in doctor diagnostics",
            );
            assert.equal(diagDuringB.outbox.configuredHubUrl, proxyB.proxyUrl);
            assert.equal(diagDuringB.outbox.paused, false);
            assert.equal(diagDuringB.outbox.sync?.hubUrl, proxyB.proxyUrl);
            assert.equal(diagDuringB.outbox.sync?.authState, "ok");
            assert.equal(diagDuringB.outbox.sync?.authAvailable, true);
            assert.equal(diagDuringB.outbox.pendingCount, 0);
            assert.equal(
              proxyA.getBatchRequestCount(),
              proxyACountBeforeHubB,
              "Hub A must receive zero requests while Hub B is the sole active Hub",
            );

            const codexStatusMissing = parseStructuredData<{
              readonly archiveSync?: {
                readonly state: string;
                readonly authState?: string;
                readonly lastSyncError?: string;
              };
            }>(
              (
                await runSourceCliCommand({
                  args: ["status", sidCodex],
                  cwd: envCtx.repoDir,
                  env: hubBEnv,
                })
              ).stdout,
            ).data;
            assert.equal(codexStatusMissing.archiveSync?.state, "pending");
            assert.equal(
              codexStatusMissing.archiveSync?.authState,
              "missing_token",
            );

            const diagTextDuringB = await runSourceCliCommand({
              args: ["doctor", "--no-refresh", "--output", "text"],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });
            assert.equal(diagTextDuringB.exitCode, 0, diagTextDuringB.stderr);
            assert.equal(
              diagTextDuringB.stdout.includes(
                `Outbox: hub=${proxyB.proxyUrl} `,
              ),
              true,
            );
            assert.equal(diagTextDuringB.stdout.includes("OutboxSync:"), false);
            assert.equal(
              diagTextDuringB.stdout.includes(INGEST_TOKEN_A),
              false,
            );
            assert.equal(
              diagTextDuringB.stdout.includes(INGEST_TOKEN_B),
              false,
            );

            const statusTextMissing = await runSourceCliCommand({
              args: ["status", sidCodex, "--output", "text"],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });
            assert.equal(
              statusTextMissing.exitCode,
              0,
              statusTextMissing.stderr,
            );
            assert.equal(
              statusTextMissing.stdout.includes("auth=missing_token"),
              true,
            );

            // Restore Hub A credentials via restart with hubAEnv -> backlog resumes and drains via out-of-order recovery!
            await envCtx.stopDaemonGracefully();
            const startedResumedDaemon = await runSourceCliCommand({
              args: ["daemon", "start"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(
              startedResumedDaemon.exitCode,
              0,
              startedResumedDaemon.stderr,
            );
            const resumedDoc = await runSourceCliCommand({
              args: ["doctor", "--no-refresh"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(resumedDoc.exitCode, 0, resumedDoc.stderr);

            // Wait for sidCodex Turn 2 AND sidAUnstarted caught up to Hub A ONLY (after out-of-order unconfirmed recovery).
            await waitFor(
              async () => {
                const sA = await getHubSession(sidCodex);
                const rUnstarted = await hubARead.api.v2.sessions[
                  ":sessionId"
                ].$get({
                  param: { sessionId: sidAUnstarted.sessionId },
                });
                if (rUnstarted.status !== 200) return undefined;
                const sUnstarted =
                  (await rUnstarted.json()) as HubSessionDetailResponse;
                return sA.turnsCount === 2 &&
                  sA.session.lifecycle === "closed" &&
                  sUnstarted.turnsCount === 1 &&
                  sUnstarted.session.lifecycle === "closed" &&
                  proxyA.getOutOfOrderAppliedCount() >= 1
                  ? sA
                  : undefined;
              },
              15_000,
              "old sessions synced to original Hub A after token restore and out-of-order batch",
            );
            const hubCodexFinal = await getHubSession(sidCodex);
            const codexFinalEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidCodex,
            );
            const codexFinalLedger = await fetchAllHubUsageLedger(
              hubARead,
              sidCodex,
            );
            assertStrictlyIncreasingSequence(
              codexFinalEntries,
              "codex-two-turns",
            );
            assert.equal(hubCodexFinal.usageLedgerCount, 2);
            assert.equal(codexFinalLedger.length, 2);
            assert.equal(
              codexFinalLedger[0]?.quotaSnapshotId,
              codexSnap.snapshotId,
            );
            const hubACodexQuotasRes = await hubARead.api.v2.quotas.$get({
              query: { harness: "codex", limit: "100" },
            });
            assert.equal(hubACodexQuotasRes.status, 200);
            const hubACodexQuotas = (await hubACodexQuotasRes.json()) as {
              readonly items: readonly { readonly snapshotId: string }[];
            };
            const validCodexSnapshotIds = new Set(
              hubACodexQuotas.items.map((item) => item.snapshotId),
            );
            assert.ok(
              codexFinalLedger[1]?.quotaSnapshotId !== undefined &&
                validCodexSnapshotIds.has(codexFinalLedger[1].quotaSnapshotId),
              `Expected Turn 2 quotaSnapshotId '${String(codexFinalLedger[1]?.quotaSnapshotId)}' to match an archived Hub A codex quota snapshot`,
            );
            assert.equal(
              (
                await hubBRead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: sidCodex },
                })
              ).status,
              404,
            );
            assert.equal(
              (
                await hubBRead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: sidAUnstarted.sessionId },
                })
              ).status,
              404,
            );
            assert.equal(
              (
                await hubARead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: hubBSid },
                })
              ).status,
              404,
            );
            assert.equal(
              proxyA
                .getSeenAuthorizationHeaders()
                .includes(`Bearer ${INGEST_TOKEN_B}`),
              false,
              "Hub A must never receive Hub B's ingest token",
            );
            assert.equal(
              proxyB
                .getSeenAuthorizationHeaders()
                .includes(`Bearer ${INGEST_TOKEN_A}`),
              false,
              "Hub B must never receive Hub A's ingest token",
            );

            // Wait for Hub A outbox backlog to finish draining completely (pendingCount === 0),
            // then switch back to Hub B WITHOUT INGEST_TOKEN_A:
            // doctor reports single-hub sync for Hub B only and confirmed Hub A sessions stay ok.
            await waitFor(
              async () => {
                const doc = await runSourceCliCommand({
                  args: ["doctor", "--no-refresh"],
                  cwd: envCtx.repoDir,
                  env: hubAEnv,
                });
                const d = parseStructuredData<{
                  readonly diagnostics: {
                    readonly outbox: {
                      readonly sync?: {
                        readonly hubUrl: string;
                        readonly pendingCount: number;
                      };
                    };
                  };
                }>(doc.stdout).data.diagnostics;
                return d.outbox.sync?.hubUrl === proxyA.proxyUrl &&
                  d.outbox.sync.pendingCount === 0
                  ? true
                  : undefined;
              },
              10_000,
              "Hub A pendingCount reaches 0 before retiring",
            );

            await envCtx.stopDaemonGracefully();
            const startedRetiredB = await runSourceCliCommand({
              args: ["daemon", "start"],
              cwd: envCtx.repoDir,
              env: hubBEnv,
            });
            assert.equal(startedRetiredB.exitCode, 0, startedRetiredB.stderr);
            const retiredDoctor = await waitFor(
              async () => {
                const d = parseStructuredData<{
                  readonly diagnostics: {
                    readonly outbox: {
                      readonly configuredHubUrl?: string;
                      readonly pendingCount: number;
                      readonly sync?: {
                        readonly hubUrl: string;
                        readonly authState: string;
                        readonly pendingCount: number;
                        readonly lastSyncError?: string;
                      };
                    };
                  };
                }>(
                  (
                    await runSourceCliCommand({
                      args: ["doctor", "--no-refresh"],
                      cwd: envCtx.repoDir,
                      env: hubBEnv,
                    })
                  ).stdout,
                ).data.diagnostics;
                return d.outbox.pendingCount === 0 ? d : undefined;
              },
              10_000,
              "Hub B backlog finishes draining after switching back",
            );
            assert.equal(
              retiredDoctor.outbox.configuredHubUrl,
              proxyB.proxyUrl,
            );
            assert.equal(retiredDoctor.outbox.sync?.hubUrl, proxyB.proxyUrl);
            assert.equal(retiredDoctor.outbox.sync?.authState, "ok");
            assert.equal(retiredDoctor.outbox.pendingCount, 0);

            const retiredCodexStatus = parseStructuredData<{
              readonly archiveSync?: {
                readonly state: string;
                readonly authState?: string;
                readonly pendingCount: number;
                readonly lastSyncError?: string;
              };
            }>(
              (
                await runSourceCliCommand({
                  args: ["status", sidCodex],
                  cwd: envCtx.repoDir,
                  env: hubBEnv,
                })
              ).stdout,
            ).data;
            assert.equal(retiredCodexStatus.archiveSync?.state, "confirmed");
            assert.equal(retiredCodexStatus.archiveSync?.authState, "ok");
            assert.equal(retiredCodexStatus.archiveSync?.pendingCount, 0);
            assert.equal(
              retiredCodexStatus.archiveSync?.lastSyncError,
              undefined,
            );

            // Confirm telemetry uploaded to Hub B also reflects single-hub sync for Hub B.
            const hubBNodeAfterRetire = await waitFor(
              async () => {
                const res = await hubBRead.api.v2.nodes[":nodeId"].$get({
                  param: { nodeId: "node-sync" },
                });
                if (res.status !== 200) return undefined;
                const payload = (await res.json()) as HubNodeDetailResponse;
                const syncEntry = payload.diagnostics?.outbox.sync;
                return syncEntry?.hubUrl === proxyB.proxyUrl &&
                  syncEntry.pendingCount === 0 &&
                  syncEntry.authState === "ok"
                  ? syncEntry
                  : undefined;
              },
              10_000,
              "Hub B telemetry records single-hub sync with authState=ok",
            );
            assert.equal(hubBNodeAfterRetire.lastSyncError, undefined);

            // Phase 4: Wipe local SQLite DB completely and restart with same nodeId;
            // confirmed history on Hub A remains queryable and intact!
            await envCtx.stopDaemonGracefully();
            const paths = resolveStarPaths(hubAEnv, hubAEnv.HOME ?? tmpdir());
            for (const suffix of ["", "-wal", "-shm"]) {
              rmSync(`${paths.dbPath}${suffix}`, { force: true });
            }

            const startedRebuiltDaemon = await runSourceCliCommand({
              args: ["daemon", "start"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(
              startedRebuiltDaemon.exitCode,
              0,
              startedRebuiltDaemon.stderr,
            );
            const rebuiltDoc = await runSourceCliCommand({
              args: ["doctor", "--no-refresh"],
              cwd: envCtx.repoDir,
              env: hubAEnv,
            });
            assert.equal(rebuiltDoc.exitCode, 0, rebuiltDoc.stderr);
            assert.equal(
              parseStructuredData<{
                readonly diagnostics: { readonly nodeId: string };
              }>(rebuiltDoc.stdout).data.diagnostics.nodeId,
              "node-sync",
            );

            const hubAAfterWipe = await getHubSession(sidMcode);
            assert.equal(hubAAfterWipe.turnsCount, 1);
            const mcodeAfterWipeEntries = await fetchAllHubTranscriptEntries(
              hubARead,
              sidMcode,
            );
            assert.ok(
              mcodeAfterWipeEntries.some(
                (e) => e.attachment?.attachmentId !== undefined,
              ),
            );
            const hubDiag = (await (
              await hubARead.api.v2.diagnostics.$get()
            ).json()) as HubDiagnostics;
            assert.ok(hubDiag.storage.sessionsCount >= 5);
          },
        );
      } finally {
        await proxyB.stop();
        await proxyA.stop();
        await hubA.stop();
        await hubB.stop();
        rmSync(hubTempDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "separates node heartbeats from archive fact confirmation, isolates 401/403 rejections between two real Hubs, and verifies public Hub exports",
    { timeout: 60_000 },
    async (t) => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "star-real-hub-iso-"));
      const hubA = await startBuiltHubServer({
        dbPath: path.join(tempDir, "hub-a.sqlite"),
        ingestToken: INGEST_TOKEN_A,
        readToken: READ_TOKEN_A,
      });
      const hubB = await startBuiltHubServer({
        dbPath: path.join(tempDir, "hub-b.sqlite"),
        ingestToken: INGEST_TOKEN_B,
        readToken: READ_TOKEN_B,
      });
      const proxyA = await startFaultProxy(hubA.baseUrl);
      const proxyB = await startFaultProxy(hubB.baseUrl);
      const binDir = path.join(tempDir, "bin");
      const cfgPath = path.join(tempDir, "acp.json");
      installFakeAcpBinaries({ binDir, configPath: cfgPath });
      writeFileSync(
        cfgPath,
        JSON.stringify({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            { matchPrompt: "turn-one", resultText: "res-one" },
            { matchPrompt: "turn-two", resultText: "res-two" },
            { matchPrompt: "hub-b-job", resultText: "res-b" },
          ],
        }),
        "utf8",
      );

      try {
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              PATH: `${binDir}:${process.env.PATH ?? ""}`,
              STAR_FAKE_ACP_CONFIG: cfgPath,
              STAR_NODE_NAME: "node-iso-check",
              STAR_HUB_SYNC_INTERVAL_MS: "120",
              STAR_DISABLE_AGY_QUOTA: "1",
            },
          },
          async (envCtx) => {
            const hubARead = makeHubReadClient(hubA.baseUrl, READ_TOKEN_A);
            const hubBRead = makeHubReadClient(hubB.baseUrl, READ_TOKEN_B);

            const paths = resolveStarPaths(
              envCtx.env,
              envCtx.env.HOME ?? tmpdir(),
            );
            const storage = new StarStorage({
              dbPath: paths.dbPath,
              stateDir: paths.stateDir,
              nodeId: "node-iso-check",
            });
            const coordinator = new DaemonCoordinator({
              storage,
              daemonEnv: {
                ...envCtx.env,
                STAR_HUB_INGEST_URL: proxyA.proxyUrl,
                STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
              },
              dbInitMs: 1,
            });
            const app = createDaemonApp(coordinator);
            const server = createAdaptorServer({ fetch: app.fetch });
            await new Promise<void>((resolve, reject) => {
              server.once("error", reject);
              server.listen(paths.ipcEndpoint, () => {
                server.off("error", reject);
                resolve();
              });
            });
            writeFileSync(
              paths.endpointRecordPath,
              `${paths.ipcEndpoint}\n`,
              "utf8",
            );

            try {
              // 1. Let Hub A receive at least one telemetry-only heartbeat while zero sessions exist.
              const hubAAfterHeartbeat = await waitFor(
                async () => {
                  const diag = await coordinator.getDiagnostics({
                    cwd: envCtx.repoDir,
                    refreshHarnesses: false,
                  });
                  const stateA =
                    diag.outbox.sync?.hubUrl === proxyA.proxyUrl
                      ? diag.outbox.sync
                      : undefined;
                  return stateA?.lastHeartbeatAt !== undefined
                    ? stateA
                    : undefined;
                },
                8000,
                "Hub A heartbeat timestamp recorded",
              );
              assert.equal(hubAAfterHeartbeat.lastFactAckAt, undefined);

              // 2. Take Hub A offline, create & run Turn 1 on Hub A -> heartbeat must NOT mark Turn 1 or Session confirmed!
              proxyA.setMode("down");
              const invA = await runSourceCliCommand({
                args: [
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "-p",
                  "turn-one",
                ],
                cwd: envCtx.repoDir,
                env: {
                  ...envCtx.env,
                  STAR_HUB_INGEST_URL: proxyA.proxyUrl,
                  STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
                },
              });
              assert.equal(invA.exitCode, 0, invA.stderr);
              const invAData = parseStructuredData<{
                readonly sessionId: string;
                readonly turnId: string;
              }>(invA.stdout).data;

              const pendingSesStatus = parseStructuredData<{
                readonly archiveSync?: {
                  readonly state: string;
                  readonly lastFactAckAt?: string;
                  readonly lastHeartbeatAt?: string;
                  readonly lastSyncAt?: string;
                };
              }>(
                (
                  await runSourceCliCommand({
                    args: ["status", invAData.sessionId],
                    cwd: envCtx.repoDir,
                    env: envCtx.env,
                  })
                ).stdout,
              ).data;
              assert.equal(pendingSesStatus.archiveSync?.state, "pending");
              assert.equal(
                pendingSesStatus.archiveSync?.lastFactAckAt,
                undefined,
              );
              assert.equal(pendingSesStatus.archiveSync?.lastSyncAt, undefined);
              assert.ok(
                pendingSesStatus.archiveSync?.lastHeartbeatAt !== undefined,
              );

              // 3. Bring Hub A back up -> Turn 1 confirms cleanly; then reject Hub A (401/403) during Turn 2,
              //    and verify Hub A stays configured, Turn 1 remains confirmed, Turn 2 stays pending (rejected),
              //    and Hub B receives zero concurrent traffic under single-hub sync.
              proxyA.setMode("normal");
              await waitFor(
                async () => {
                  const r = await hubARead.api.v2.sessions[":sessionId"].$get({
                    param: { sessionId: invAData.sessionId },
                  });
                  return r.status === 200 ? true : undefined;
                },
                8000,
                "Session A turn 1 confirmed on Hub A",
              );

              proxyA.setMode("403");
              const sendA2 = await runSourceCliCommand({
                args: ["send", invAData.sessionId, "-p", "turn-two"],
                cwd: envCtx.repoDir,
                env: envCtx.env,
              });
              assert.equal(sendA2.exitCode, 0, sendA2.stderr);
              const turn2Id = parseStructuredData<{ readonly turnId: string }>(
                sendA2.stdout,
              ).data.turnId;

              await waitFor(
                async () => {
                  const diag = await coordinator.getDiagnostics({
                    cwd: envCtx.repoDir,
                    refreshHarnesses: false,
                  });
                  const stateA =
                    diag.outbox.sync?.hubUrl === proxyA.proxyUrl
                      ? diag.outbox.sync
                      : undefined;
                  return stateA?.authState === "rejected" ? stateA : undefined;
                },
                8000,
                "Hub A marked rejected on 403",
              );

              // Turn 1 remains completed locally and readable on Hub A, while its session-wide
              // archiveSync reports pending/rejected while Turn 2 is blocked by 403.
              const turn1Status = parseStructuredData<{
                readonly turn: { readonly status: string };
                readonly archiveSync?: {
                  readonly scope: string;
                  readonly state: string;
                  readonly authState?: string;
                  readonly pendingCount: number;
                };
              }>(
                (
                  await runSourceCliCommand({
                    args: ["status", invAData.turnId],
                    cwd: envCtx.repoDir,
                    env: envCtx.env,
                  })
                ).stdout,
              ).data;
              assert.equal(turn1Status.turn.status, "completed");
              assert.equal(turn1Status.archiveSync?.scope, "session");
              assert.equal(turn1Status.archiveSync?.state, "pending");
              assert.equal(turn1Status.archiveSync?.authState, "rejected");
              assert.ok((turn1Status.archiveSync?.pendingCount ?? 0) > 0);

              const turn2Status = parseStructuredData<{
                readonly archiveSync?: {
                  readonly state: string;
                  readonly authState?: string;
                };
              }>(
                (
                  await runSourceCliCommand({
                    args: ["status", turn2Id],
                    cwd: envCtx.repoDir,
                    env: envCtx.env,
                  })
                ).stdout,
              ).data;
              assert.equal(turn2Status.archiveSync?.state, "pending");
              assert.equal(turn2Status.archiveSync?.authState, "rejected");

              // Even if a Hub B row exists in SQLite outbox, single-hub syncer MUST NOT concurrently retry Hub B.
              coordinator.setEphemeralHubToken(proxyB.proxyUrl, INGEST_TOKEN_B);
              const acceptedB = storage.acceptInvoke({
                sessionId: "ses_concurrent_hub_b",
                requestHash: "req_concurrent_hub_b",
                requestedTarget: {
                  harness: "mcode",
                  model: "acme/shared-model",
                },
                effortSelection: "harness_default",
                workspace: {
                  mode: "inherit",
                  requestedCwd: envCtx.repoDir,
                  effectiveCwd: envCtx.repoDir,
                  repoRoot: envCtx.repoDir,
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                prompt: "hub-b-job",
                archiveMode: "hub",
                archiveHubUrl: proxyB.proxyUrl,
              });
              assert.equal(acceptedB.kind, "accepted");
              const proxyBBeforeRecover = proxyB.getBatchRequestCount();

              // Recover Hub A -> Turn 2 drains and Hub A export includes both turns while Hub B receives zero concurrent requests.
              proxyA.setMode("normal");
              await waitFor(
                async () => {
                  const r = await hubARead.api.v2.sessions[":sessionId"].$get({
                    param: { sessionId: invAData.sessionId },
                  });
                  if (r.status !== 200) return undefined;
                  const s = (await r.json()) as HubSessionDetailResponse;
                  return s.turnsCount === 2 ? s : undefined;
                },
                8000,
                "Hub A Turn 2 synced after 403 recovery",
              );
              assert.equal(
                proxyB.getBatchRequestCount(),
                proxyBBeforeRecover,
                "Hub B must not receive concurrent retries while Hub A is the sole active Hub",
              );

              const exportARes = await hubARead.api.v2.export.execution.$get({
                query: {},
              });
              assert.equal(exportARes.status, 200);
              const exportAText = await exportARes.text();
              assert.equal(exportAText.includes(invAData.sessionId), true);
              assert.equal(exportAText.includes("ses_concurrent_hub_b"), false);
              const hubBSessionRes = await hubBRead.api.v2.sessions[
                ":sessionId"
              ].$get({
                param: { sessionId: "ses_concurrent_hub_b" },
              });
              assert.equal(hubBSessionRes.status, 404);
              assert.equal(
                proxyA
                  .getSeenAuthorizationHeaders()
                  .includes(`Bearer ${INGEST_TOKEN_B}`),
                false,
              );
            } finally {
              await new Promise<void>((resolve) => {
                server.close(() => resolve());
              });
              rmSync(paths.ipcEndpoint, { force: true });
              await coordinator.shutdown();
            }
          },
        );
      } finally {
        await proxyB.stop();
        await proxyA.stop();
        await hubA.stop();
        await hubB.stop();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "preserves confirmed deltas on Hub when late equivalent and differing finals arrive",
    { timeout: 60_000 },
    async (t) => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "star-real-hub-fold-"));
      const hub = await startBuiltHubServer({
        dbPath: path.join(tempDir, "hub.sqlite"),
        ingestToken: INGEST_TOKEN_A,
        readToken: READ_TOKEN_A,
      });
      const releaseEqGate = path.join(tempDir, "release-eq.flag");
      const eqStartedGate = path.join(tempDir, "eq-delta-sent.flag");
      const releaseDiffGate = path.join(tempDir, "release-diff.flag");

      // Custom gated Codex app-server executable emitting delta -> pause -> final
      const gatedBinDir = path.join(tempDir, "gated-bin");
      mkdirSync(gatedBinDir, { recursive: true });
      writeExecutableScript(
        path.join(gatedBinDir, "codex"),
        `
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
let threadSeq = 0;
let turnSeq = 0;
function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n"); }
function notify(method, params) { process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n"); }
async function waitFile(p) {
  while (!existsSync(p)) await new Promise((r) => setTimeout(r, 20));
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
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
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
        defaultReasoningEffort: "medium",
      }],
      nextCursor: null,
    });
    return;
  }
  if (msg.method === "thread/start") {
    const tid = "thr_fold_" + String(++threadSeq);
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "openai" },
      model: msg.params.model,
      modelProvider: "openai",
      reasoningEffort: "medium",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const turnId = "trn_fold_" + String(++turnSeq);
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    void (async () => {
      notify("turn/started", {
        threadId: tid,
        turn: { id: turnId, items: [], status: "inProgress" },
      });
      notify("item/agentMessage/delta", {
        threadId: tid,
        turnId,
        itemId: "item_eq",
        delta: "identical-confirmed-body",
      });
      notify("item/agentMessage/delta", {
        threadId: tid,
        turnId,
        itemId: "item_diff",
        delta: "draft-before-edit",
      });
      writeFileSync(${JSON.stringify(eqStartedGate)}, "1", "utf8");
      await waitFile(${JSON.stringify(releaseEqGate)});
      notify("item/completed", {
        threadId: tid,
        turnId,
        item: {
          id: "item_eq",
          type: "agentMessage",
          text: "identical-confirmed-body",
          phase: "commentary",
        },
      });
      await waitFile(${JSON.stringify(releaseDiffGate)});
      notify("item/completed", {
        threadId: tid,
        turnId,
        item: {
          id: "item_diff",
          type: "agentMessage",
          text: "revised-distinct-final",
          phase: "final_answer",
        },
      });
      notify("turn/completed", {
        threadId: tid,
        turnId,
        turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
      });
    })();
  }
});
`,
      );
      const gatedSanitizedPath = buildIsolatedPathWithoutHarnesses(
        process.env.PATH,
        new Set(["codex", "opencode", "agy", "mcode"]),
        tempDir,
      );

      try {
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              PATH: [
                gatedBinDir,
                ...(gatedSanitizedPath ? [gatedSanitizedPath] : []),
              ].join(path.delimiter),
              STAR_HUB_INGEST_URL: hub.baseUrl,
              STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
              STAR_HUB_SYNC_INTERVAL_MS: "100",
            },
          },
          async (envCtx) => {
            const hubRead = makeHubReadClient(hub.baseUrl, READ_TOKEN_A);
            const invoked = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "codex",
                "--model",
                "gpt-5.4",
                "--workspace",
                "inherit",
                "-p",
                "gated-fold",
                "--detach",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(invoked.exitCode, 0, invoked.stderr);
            const sid = parseStructuredData<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(invoked.stdout).data.sessionId;

            await waitFor(
              async () => (existsSync(eqStartedGate) ? true : undefined),
              10_000,
              "deltas emitted",
            );
            // Wait until Hub confirms BOTH initial deltas before finals arrive!
            await waitFor(
              async () => {
                const r = await hubRead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: sid },
                });
                if (r.status !== 200) return undefined;
                const s = (await r.json()) as HubSessionDetailResponse;
                if (s.transcriptEntriesCount < 2) return undefined;
                const entries = await fetchAllHubTranscriptEntries(
                  hubRead,
                  sid,
                );
                const deltas = entries.filter((e) => e.role === "delta");
                if (deltas.length < 2) return undefined;
                const statusRes = await runSourceCliCommand({
                  args: ["status", sid],
                  cwd: envCtx.repoDir,
                  env: envCtx.env,
                });
                const st = parseStructuredData<{
                  readonly archiveSync?: { readonly state: string };
                }>(statusRes.stdout).data;
                return st.archiveSync?.state === "confirmed" ? s : undefined;
              },
              10_000,
              "deltas confirmed by Hub",
            );

            const hubDiagBeforeFinals = (await (
              await hubRead.api.v2.diagnostics.$get()
            ).json()) as HubDiagnostics;

            // Release equivalent & differing finals
            writeFileSync(releaseEqGate, "go", "utf8");
            writeFileSync(releaseDiffGate, "go", "utf8");
            const waited = await runSourceCliCommand({
              args: ["wait", "--all", sid],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(waited.exitCode, 0, waited.stderr);

            const hubFinalEntries = await waitFor(
              async () => {
                const r = await hubRead.api.v2.sessions[":sessionId"].$get({
                  param: { sessionId: sid },
                });
                const s = (await r.json()) as HubSessionDetailResponse;
                const settled = s.latestTurn?.status === "completed";
                if (!settled || s.transcriptEntriesCount < 4) {
                  return undefined;
                }
                const entries = await fetchAllHubTranscriptEntries(
                  hubRead,
                  sid,
                );
                if (entries.filter((e) => e.role === "final").length < 2) {
                  return undefined;
                }
                const statusRes = await runSourceCliCommand({
                  args: ["status", sid],
                  cwd: envCtx.repoDir,
                  env: envCtx.env,
                });
                const st = parseStructuredData<{
                  readonly archiveSync?: { readonly state: string };
                }>(statusRes.stdout).data;
                return st.archiveSync?.state === "confirmed"
                  ? entries
                  : undefined;
              },
              10_000,
              "finals and turn completion confirmed on Hub",
            );

            const eqDelta = hubFinalEntries.find(
              (e) => e.nativeItemId === "item_eq" && e.role === "delta",
            );
            const eqFinal = hubFinalEntries.find(
              (e) => e.nativeItemId === "item_eq" && e.role === "final",
            );
            const diffDelta = hubFinalEntries.find(
              (e) => e.nativeItemId === "item_diff" && e.role === "delta",
            );
            const diffFinal = hubFinalEntries.find(
              (e) => e.nativeItemId === "item_diff" && e.role === "final",
            );

            assert.ok(eqDelta !== undefined && eqFinal !== undefined);
            assert.ok(diffDelta !== undefined && diffFinal !== undefined);
            assert.deepEqual(eqFinal.replacesEquivalentEntryIds, [
              eqDelta.entryId,
            ]);
            assert.equal(eqFinal.contentBlobHash, eqDelta.contentBlobHash);
            assert.equal(diffFinal.replacesEquivalentEntryIds, undefined);

            const eqDeltaBody = (await (
              await hubRead.api.v2["transcript-entries"][":entryId"].$get({
                param: { entryId: eqDelta.entryId },
              })
            ).json()) as TranscriptRecord;
            const eqFinalBody = (await (
              await hubRead.api.v2["transcript-entries"][":entryId"].$get({
                param: { entryId: eqFinal.entryId },
              })
            ).json()) as TranscriptRecord;
            const diffDeltaBody = (await (
              await hubRead.api.v2["transcript-entries"][":entryId"].$get({
                param: { entryId: diffDelta.entryId },
              })
            ).json()) as TranscriptRecord;
            const diffFinalBody = (await (
              await hubRead.api.v2["transcript-entries"][":entryId"].$get({
                param: { entryId: diffFinal.entryId },
              })
            ).json()) as TranscriptRecord;

            assert.equal(eqDeltaBody.contentText, "identical-confirmed-body");
            assert.equal(eqFinalBody.contentText, "identical-confirmed-body");
            assert.equal(diffDeltaBody.contentText, "draft-before-edit");
            assert.equal(diffFinalBody.contentText, "revised-distinct-final");

            const hubDiagAfter = (await (
              await hubRead.api.v2.diagnostics.$get()
            ).json()) as HubDiagnostics;
            // Only the differing final ("revised-distinct-final") adds blob bytes;
            // the equivalent final reuses the already-confirmed delta's blob without duplication.
            const expectedDeltaBytes = Buffer.byteLength(
              "revised-distinct-final",
              "utf8",
            );
            assert.equal(
              hubDiagAfter.storage.blobBytes,
              hubDiagBeforeFinals.storage.blobBytes + expectedDeltaBytes,
            );

            await runSourceCliCommand({
              args: ["close", sid],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
          },
        );
      } finally {
        await hub.stop();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "protects capacity in both local_only and hub-backlog modes, degrades in-flight exhaustion cleanly, and auto-resumes on recovery",
    { timeout: 60_000 },
    async () => {
      const tempDir = mkdtempSync(path.join(tmpdir(), "star-hub-cap-"));
      const hub = await startBuiltHubServer({
        dbPath: path.join(tempDir, "hub.sqlite"),
        ingestToken: INGEST_TOKEN_A,
        readToken: READ_TOKEN_A,
      });
      const proxy = await startFaultProxy(hub.baseUrl);
      const gateFile = path.join(tempDir, "turn-gate.flag");
      const startInProcessCapacityDaemon = async (opts: {
        readonly label: string;
        readonly acpConfig: Readonly<Record<string, unknown>>;
        readonly extraEnv?: Readonly<Record<string, string>>;
        readonly freeBytesRef: { value: number };
      }) => {
        const rootDir = mkdtempSync(path.join(tempDir, `${opts.label}-`));
        const sockDir = mkdtempSync(path.join("/tmp", "star-cap-s-"));
        const repoDir = path.join(rootDir, "repo");
        const homeDir = path.join(rootDir, "home");
        const stateDir = path.join(rootDir, "state");
        const binDir = path.join(rootDir, "bin");
        const worktreesDir = path.join(rootDir, "worktrees");
        const cfgPath = path.join(rootDir, "acp-cfg.json");
        const socketPath = path.join(sockDir, "daemon.sock");
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });

        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "cap@star.local"], {
          cwd: repoDir,
        });
        execFileSync("git", ["config", "user.name", "Capacity Test"], {
          cwd: repoDir,
        });
        writeFileSync(path.join(repoDir, "README.md"), "# cap\n", "utf8");
        execFileSync("git", ["add", "."], { cwd: repoDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

        installFakeAcpBinaries({ binDir, configPath: cfgPath });
        writeFileSync(cfgPath, JSON.stringify(opts.acpConfig, null, 2), "utf8");
        const sanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          rootDir,
        );
        const isolatedPath = [
          binDir,
          ...(sanitizedPath ? [sanitizedPath] : []),
        ].join(path.delimiter);

        const env = sanitizeIsolatedBaseEnv(process.env, {
          PATH: isolatedPath,
          HOME: homeDir,
          MINIMAX_DATA_DIR: path.join(rootDir, "minimax-data"),
          STAR_DISABLE_AGY_QUOTA: "1",
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
          STAR_SOCKET_PATH: socketPath,
          STAR_NODE_NAME: `cap-${opts.label}`,
          STAR_FAKE_ACP_CONFIG: cfgPath,
          STAR_MIN_FREE_BYTES: "10000",
          ...opts.extraEnv,
        });

        const paths = resolveStarPaths(env, homeDir);
        const storage = new StarStorage({
          dbPath: paths.dbPath,
          stateDir: paths.stateDir,
          nodeId: env.STAR_NODE_NAME ?? "cap-node",
          minFreeDiskBytes: 10_000,
          getAvailableDiskBytes: () => opts.freeBytesRef.value,
        });
        storage.reconcileInflightTurnsOnStartup();
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: env,
          dbInitMs: 1,
          enableBackgroundTelemetry: true,
        });
        const app = createDaemonApp(coordinator);
        const server = createAdaptorServer({ fetch: app.fetch });
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(paths.ipcEndpoint, () => {
            server.off("error", reject);
            resolve();
          });
        });
        writeFileSync(
          paths.endpointRecordPath,
          `${paths.ipcEndpoint}\n`,
          "utf8",
        );

        return {
          repoDir,
          env,
          coordinator,
          close: async () => {
            await new Promise<void>((resolve) => {
              server.close(() => resolve());
            });
            rmSync(paths.ipcEndpoint, { force: true });
            await coordinator.shutdown();
            rmSync(sockDir, { recursive: true, force: true });
          },
        };
      };

      try {
        // Test BOTH hub-backlog mode (with real proxy initially down) and local_only capacity protection
        // via constructor DI getAvailableDiskBytes + real UDS IPC daemon + real CLI subprocesses.
        const hubFreeBytes = { value: 50_000 };
        const hubDaemon = await startInProcessCapacityDaemon({
          label: "hub",
          freeBytesRef: hubFreeBytes,
          extraEnv: {
            STAR_HUB_INGEST_URL: proxy.proxyUrl,
            STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
            STAR_HUB_SYNC_INTERVAL_MS: "100",
          },
          acpConfig: {
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "normal-offline",
                resultText: "queued-offline",
              },
              {
                matchPrompt: "hang-while-cap-blocked",
                hangUntilInterrupt: true,
                resultText: "never-completed",
              },
              {
                matchPrompt: "exhaust-mid-turn",
                waitForFileBeforeTurnStart: gateFile,
                emitResultAsDelta: false,
                updates: [
                  {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc_cap_1",
                    title: "shell",
                    status: "completed",
                    rawOutput: { output: "X".repeat(6000) },
                  },
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg_cap_1",
                    content: { type: "text", text: "Y".repeat(6000) },
                  },
                ],
                resultText: "Z".repeat(6000),
              },
            ],
          },
        });
        try {
          const hubRead = makeHubReadClient(hub.baseUrl, READ_TOKEN_A);
          proxy.setMode("down");

          // 1. Offline hub-backlog turn queued while free bytes OK.
          const inv1 = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "normal-offline",
            ],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(inv1.exitCode, 0, inv1.stderr);
          const sid1 = parseStructuredData<{ readonly sessionId: string }>(
            inv1.stdout,
          ).data.sessionId;

          // 2. Start gated turn 2 and hanging turn 3 while space OK, then exhaust disk while both run!
          const invHang = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "hang-while-cap-blocked",
              "--detach",
            ],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(invHang.exitCode, 0, invHang.stderr);
          const dHang = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
          }>(invHang.stdout).data;

          const inv2 = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "exhaust-mid-turn",
              "--detach",
            ],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(inv2.exitCode, 0, inv2.stderr);
          const d2 = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
          }>(inv2.stdout).data;

          hubFreeBytes.value = 500;
          writeFileSync(gateFile, "go\n", "utf8");

          // While capacityBlocked === true, interrupting an in-flight turn MUST succeed cleanly!
          const intBlocked = await runSourceCliCommand({
            args: ["interrupt", dHang.turnId],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(intBlocked.exitCode, 0, intBlocked.stderr);
          const waitedHang = await runSourceCliCommand({
            args: ["wait", "--all", dHang.turnId],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(waitedHang.exitCode, 0, waitedHang.stderr);
          assert.equal(
            parseStructuredData<{
              readonly turns: readonly { readonly status: string }[];
            }>(waitedHang.stdout).data.turns[0]?.status,
            "interrupted",
          );
          const closeHang = await runSourceCliCommand({
            args: ["close", dHang.sessionId],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(closeHang.exitCode, 0, closeHang.stderr);

          const waited2 = await runSourceCliCommand({
            args: ["wait", "--all", d2.turnId],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(waited2.exitCode, 0, waited2.stderr);
          const waitedData = parseStructuredData<{
            readonly turns: readonly {
              readonly status: string;
              readonly hasTranscriptGap: boolean;
            }[];
          }>(waited2.stdout).data;
          assert.equal(waitedData.turns[0]?.status, "completed");
          assert.equal(waitedData.turns[0]?.hasTranscriptGap, true);

          // 3. While blocked: invoke & send fail 507 CAPACITY_EXCEEDED (0 new turns written!),
          // while status/list/logs/doctor/quota/close/outbox-sync ALL work!
          const rejectedInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "normal-offline",
            ],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(rejectedInvoke.exitCode, 1);
          assert.equal(
            JSON.parse(rejectedInvoke.stderr).data.code,
            "CAPACITY_EXCEEDED",
          );

          const rejectedSend = await runSourceCliCommand({
            args: ["send", sid1, "-p", "normal-offline"],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(rejectedSend.exitCode, 1);
          assert.equal(
            JSON.parse(rejectedSend.stderr).data.code,
            "CAPACITY_EXCEEDED",
          );

          assert.equal(
            (
              await runSourceCliCommand({
                args: ["list"],
                cwd: hubDaemon.repoDir,
                env: hubDaemon.env,
              })
            ).exitCode,
            0,
          );
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["logs", sid1],
                cwd: hubDaemon.repoDir,
                env: hubDaemon.env,
              })
            ).exitCode,
            0,
          );
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["quota"],
                cwd: hubDaemon.repoDir,
                env: hubDaemon.env,
              })
            ).exitCode,
            0,
          );
          const docBlocked = await runSourceCliCommand({
            args: ["doctor", "--no-refresh"],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(docBlocked.exitCode, 0);
          const docData = parseStructuredData<{
            readonly diagnostics: {
              readonly storage: { readonly capacityBlocked: boolean };
              readonly transcriptGapsCount: number;
            };
          }>(docBlocked.stdout).data.diagnostics;
          assert.equal(docData.storage.capacityBlocked, true);
          assert.ok(docData.transcriptGapsCount >= 1);

          // Close works cleanly even under capacity block, AND outbox flushes cleanly to Hub once reachable!
          proxy.setMode("normal");
          await runSourceCliCommand({
            args: ["close", sid1],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          await runSourceCliCommand({
            args: ["close", d2.sessionId],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });

          await waitFor(
            async () => {
              const r = await hubRead.api.v2.sessions[":sessionId"].$get({
                param: { sessionId: d2.sessionId },
              });
              if (r.status !== 200) return undefined;
              const s = (await r.json()) as HubSessionDetailResponse;
              return s.session.lifecycle === "closed" &&
                s.transcriptGapsCount >= 1
                ? s
                : undefined;
            },
            15_000,
            "gap-degraded turn synced cleanly to Hub while locally capacity-blocked",
          );

          // Local `star logs` and Hub milestone endpoints must return identical ordered milestones (including null turnId).
          const localLogsAll = await runSourceCliCommand({
            args: ["logs", d2.sessionId, "--after-seq", "0"],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(localLogsAll.exitCode, 0, localLogsAll.stderr);
          const localAllLines = localLogsAll.stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly kind: string;
                  readonly data?: unknown;
                },
            );
          assert.equal(localAllLines.at(-1)?.kind, "streamSuccess");
          const localAllEvents = localAllLines
            .filter((item) => item.kind === "record")
            .map((item) => item.data);

          const hubSesMilRes = await hubRead.api.v2.sessions[
            ":sessionId"
          ].milestones.$get({
            param: { sessionId: d2.sessionId },
            query: { afterSeq: "0" },
          });
          assert.equal(hubSesMilRes.status, 200);
          const hubSesMil = (await hubSesMilRes.json()) as {
            readonly milestones: readonly {
              readonly turnId?: string;
              readonly kind: string;
              readonly sequence: number;
            }[];
          };
          assert.deepStrictEqual(hubSesMil.milestones, localAllEvents);
          assert.equal(
            hubSesMil.milestones.some(
              (m) => m.kind === "session.closed" && m.turnId === undefined,
            ),
            true,
          );

          const localTurnLogs = await runSourceCliCommand({
            args: ["logs", d2.turnId, "--after-seq", "0"],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(localTurnLogs.exitCode, 0, localTurnLogs.stderr);
          const localTurnEvents = localTurnLogs.stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly kind: string;
                  readonly data?: unknown;
                },
            )
            .filter((item) => item.kind === "record")
            .map((item) => item.data);

          const hubTrnMilRes = await hubRead.api.v2.turns[
            ":turnId"
          ].milestones.$get({
            param: { turnId: d2.turnId },
            query: { afterSeq: "0" },
          });
          assert.equal(hubTrnMilRes.status, 200);
          const hubTrnMil = (await hubTrnMilRes.json()) as {
            readonly milestones: readonly { readonly turnId?: string }[];
          };
          assert.deepStrictEqual(hubTrnMil.milestones, localTurnEvents);
          assert.equal(
            hubTrnMil.milestones.every((m) => m.turnId === d2.turnId),
            true,
          );

          // 4. Restore capacity -> node resumes accepting turns!
          hubFreeBytes.value = 50_000;
          const resumedSend = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "normal-offline",
            ],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
          assert.equal(resumedSend.exitCode, 0, resumedSend.stderr);
          const sid3 = parseStructuredData<{ readonly sessionId: string }>(
            resumedSend.stdout,
          ).data.sessionId;
          await runSourceCliCommand({
            args: ["close", sid3],
            cwd: hubDaemon.repoDir,
            env: hubDaemon.env,
          });
        } finally {
          await hubDaemon.close();
        }

        // Also cover local_only mode capacity block, mid-turn gap degradation, and recovery.
        const localFreeBytes = { value: 50_000 };
        const localGateFile = path.join(tempDir, "local-gate.flag");
        const localDaemon = await startInProcessCapacityDaemon({
          label: "local",
          freeBytesRef: localFreeBytes,
          acpConfig: {
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              { matchPrompt: "ok", resultText: "local-ok" },
              {
                matchPrompt: "local-mid-gap",
                waitForFileBeforeTurnStart: localGateFile,
                emitResultAsDelta: false,
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg_local_gap",
                    content: { type: "text", text: "L".repeat(6000) },
                  },
                ],
                resultText: "R".repeat(6000),
              },
            ],
          },
        });
        try {
          const invLocal = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "local-mid-gap",
              "--detach",
            ],
            cwd: localDaemon.repoDir,
            env: localDaemon.env,
          });
          assert.equal(invLocal.exitCode, 0, invLocal.stderr);
          const localData = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
          }>(invLocal.stdout).data;

          localFreeBytes.value = 100;
          writeFileSync(localGateFile, "go\n", "utf8");
          const waitedLocal = await runSourceCliCommand({
            args: ["wait", "--all", localData.turnId],
            cwd: localDaemon.repoDir,
            env: localDaemon.env,
          });
          assert.equal(waitedLocal.exitCode, 0);
          const waitedTurns = parseStructuredData<{
            readonly turns: readonly {
              readonly status: string;
              readonly hasTranscriptGap: boolean;
            }[];
          }>(waitedLocal.stdout).data.turns;
          assert.equal(waitedTurns[0]?.status, "completed");
          assert.equal(waitedTurns[0]?.hasTranscriptGap, true);

          const rejectedLocal = await runSourceCliCommand({
            args: ["send", localData.sessionId, "-p", "ok"],
            cwd: localDaemon.repoDir,
            env: localDaemon.env,
          });
          assert.equal(rejectedLocal.exitCode, 1);
          assert.equal(
            JSON.parse(rejectedLocal.stderr).data.code,
            "CAPACITY_EXCEEDED",
          );

          localFreeBytes.value = 50_000;
          const resumedLocal = await runSourceCliCommand({
            args: ["send", localData.sessionId, "-p", "ok"],
            cwd: localDaemon.repoDir,
            env: localDaemon.env,
          });
          assert.equal(resumedLocal.exitCode, 0, resumedLocal.stderr);
          await runSourceCliCommand({
            args: ["close", localData.sessionId],
            cwd: localDaemon.repoDir,
            env: localDaemon.env,
          });
        } finally {
          await localDaemon.close();
        }
        // Also verify real SQLITE_FULL triggers -> settleTurn with hasTranscriptGap=true -> sync to real Hub ->
        // drop triggers -> flushDeferredGapsIfSpaceAvailable -> sync deferred gaps to real Hub with ZERO 409 conflict.
        const sqlFullDir = path.join(tempDir, "sqlite-full-hub-sync");
        const sqlFullBinDir = path.join(sqlFullDir, "bin");
        mkdirSync(sqlFullDir, { recursive: true });
        const sqlFullDbPath = path.join(sqlFullDir, "star.db");
        const sqlFullGate = path.join(sqlFullDir, "go.flag");
        const sqlFullCfg = path.join(sqlFullDir, "acp.json");
        installFakeAcpBinaries({
          binDir: sqlFullBinDir,
          configPath: sqlFullCfg,
        });
        const sqlSanitizedPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          sqlFullDir,
        );
        const sqlFullPath = [
          sqlFullBinDir,
          ...(sqlSanitizedPath ? [sqlSanitizedPath] : []),
        ].join(path.delimiter);
        writeFileSync(
          sqlFullCfg,
          JSON.stringify({
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "full-hub-gap",
                waitForFileBeforeTurnStart: sqlFullGate,
                emitResultAsDelta: false,
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg_sql_full",
                    content: {
                      type: "text",
                      text: "degraded-under-sqlite-full",
                    },
                  },
                ],
                resultText: "final-result-omitted-under-sqlite-full",
              },
            ],
          }),
          "utf8",
        );

        const fullStorage = new StarStorage({
          dbPath: sqlFullDbPath,
          stateDir: sqlFullDir,
          nodeId: "node-sqlite-full-hub",
          minFreeDiskBytes: 0,
        });
        const fullCoordinator = new DaemonCoordinator({
          storage: fullStorage,
          daemonEnv: {
            ...process.env,
            PATH: sqlFullPath,
            MINIMAX_DATA_DIR: path.join(sqlFullDir, "minimax-data"),
            STAR_DISABLE_AGY_QUOTA: "1",
            STAR_HUB_INGEST_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
            STAR_HUB_SYNC_INTERVAL_MS: "100",
            STAR_FAKE_ACP_CONFIG: sqlFullCfg,
          },
          dbInitMs: 1,
        });
        const hubReadFull = makeHubReadClient(hub.baseUrl, READ_TOKEN_A);
        try {
          const invFull = await fullCoordinator.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: sqlFullDir,
            prompt: "full-hub-gap",
            callerArchiveIntent: buildCallerArchiveIntent({
              STAR_HUB_INGEST_URL: hub.baseUrl,
              STAR_HUB_INGEST_TOKEN: INGEST_TOKEN_A,
            }),
          });
          assert.equal(invFull.ok, true);
          if (!invFull.ok) return;

          const trigDb = new DatabaseSync(sqlFullDbPath);
          try {
            for (const [name, table] of [
              ["tr_hub_blobs", "transcript_blobs"],
              ["tr_hub_entries", "transcript_entries"],
              ["tr_hub_milestones", "milestones"],
            ] as const) {
              trigDb.exec(
                `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;`,
              );
            }
          } finally {
            trigDb.close();
          }

          writeFileSync(sqlFullGate, "go\n", "utf8");
          const waitFull = await fullCoordinator.waitForTurns({
            targets: [invFull.body.turn.turnId],
            mode: "all",
            timeoutMs: 10_000,
          });
          assert.equal(waitFull.ok, true);
          if (!waitFull.ok) return;
          assert.equal(waitFull.body.turns[0]?.status, "completed");
          assert.equal(waitFull.body.turns[0]?.hasTranscriptGap, true);

          // Wait for terminal turn (with hasTranscriptGap: true) to sync to Hub BEFORE space recovers.
          const hubBeforeFlush = await waitFor(
            async () => {
              const r = await hubReadFull.api.v2.sessions[":sessionId"].$get({
                param: { sessionId: invFull.body.session.sessionId },
              });
              if (r.status !== 200) return undefined;
              const s = (await r.json()) as HubSessionDetailResponse;
              return s.latestTurn?.status === "completed" &&
                s.latestTurn?.hasTranscriptGap
                ? s
                : undefined;
            },
            10_000,
            "terminal gap-marked turn synced to Hub before recovery",
          );
          assert.equal(hubBeforeFlush.latestTurn?.hasTranscriptGap, true);

          // Recover space -> drop triggers -> flush deferred gaps -> verify Hub receives gaps with ZERO 409 conflict!
          const dropDb = new DatabaseSync(sqlFullDbPath);
          try {
            for (const name of [
              "tr_hub_blobs",
              "tr_hub_entries",
              "tr_hub_milestones",
            ]) {
              dropDb.exec(`DROP TRIGGER IF EXISTS ${name};`);
            }
          } finally {
            dropDb.close();
          }
          fullStorage.flushDeferredGapsIfSpaceAvailable();

          const hubAfterFlush = await waitFor(
            async () => {
              const stats = fullStorage.getStorageAndOutboxStats();
              if (stats.outbox.pendingCount > 0) {
                return undefined;
              }
              const r = await hubReadFull.api.v2.sessions[":sessionId"].$get({
                param: { sessionId: invFull.body.session.sessionId },
              });
              if (r.status !== 200) return undefined;
              const s = (await r.json()) as HubSessionDetailResponse;
              if (s.transcriptGapsCount < 1) {
                return undefined;
              }
              const entries = await fetchAllHubTranscriptEntries(
                hubReadFull,
                invFull.body.session.sessionId,
              );
              return entries.some(
                (e) => e.kind === "gap" && e.completeness === "missing_gap",
              )
                ? s
                : undefined;
            },
            10_000,
            "deferred gaps flushed and synced to Hub without 409 conflict",
          );
          assert.ok(hubAfterFlush.transcriptGapsCount >= 1);
          assert.equal(
            fullStorage.getStorageAndOutboxStats().outbox.lastSyncError,
            undefined,
          );
        } finally {
          await fullCoordinator.shutdown();
        }
      } finally {
        await proxy.stop();
        await hub.stop();
        rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});
