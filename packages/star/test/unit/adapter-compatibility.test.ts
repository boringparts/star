import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createAgyAdapter,
  createMcodeAdapter,
} from "../../src/adapters/acp-adapter.ts";
import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import { OpenCodeAdapter } from "../../src/adapters/opencode-adapter.ts";
import { openCodeSessionInfoSchema } from "../../src/adapters/opencode-protocol.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import {
  assertAcpInitializeCompatible,
  assertCodexSchemasCompatible,
  assertOpenCodeOpenApiCompatible,
  type CodexJsonSchemaObject,
  type OpenApiDoc,
} from "../support/adapter-compatibility-checks.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
  withPackageTempDir,
} from "../support/codex-test-env.ts";

function writeExecutableNodeScript(filePath: string, body: string): string {
  writeFileSync(
    filePath,
    `#!${process.execPath} --disable-warning=ExperimentalWarning\n${body}`,
    "utf8",
  );
  chmodSync(filePath, 0o755);
  return filePath;
}

function readJsonLines(filePath: string): readonly Record<string, unknown>[] {
  try {
    return readFileSync(filePath, "utf8")
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

function buildMockAcpScript(options: {
  readonly commandName: "agy" | "mcode";
  readonly version: string;
  readonly supportsResume: boolean;
  readonly supportsLoadSession: boolean;
  readonly rpcLogPath: string;
  readonly tamperedRestoreSessionId?: string;
  readonly replayOnLoad?: boolean;
}): string {
  const sessionCaps = options.supportsResume
    ? { resume: {}, close: {} }
    : { close: {} };
  const modelValue =
    options.commandName === "agy"
      ? "gemini-4-neon"
      : "custom_provider:star-local/star-local";
  return `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(`${options.commandName} ${options.version}\n`)});
  process.exit(0);
}
if (args[0] !== "acp") {
  process.exit(2);
}

const rpcLogPath = ${JSON.stringify(options.rpcLogPath)};
const tamperedRestoreSessionId = ${JSON.stringify(options.tamperedRestoreSessionId ?? null)};
const replayOnLoad = ${JSON.stringify(options.replayOnLoad === true)};
let sessionSeq = 0;

function log(entry) {
  appendFileSync(rpcLogPath, JSON.stringify(entry) + "\\n", "utf8");
}
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
function configOptions() {
  return [{
    id: "model",
    category: "model",
    type: "select",
    currentValue: ${JSON.stringify(modelValue)},
    options: [{
      value: ${JSON.stringify(modelValue)},
      name: "Mock Model",
      ${
        options.commandName === "mcode"
          ? `_meta: { "minimax-code/model": { providerId: "custom_provider:star-local", modelId: "star-local", providerName: "star-local", thinking: { mode: "switchable" } } },`
          : ""
      }
    }],
  }];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  log({ method: msg.method, params: msg.params ?? null });

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: ${JSON.stringify(options.supportsLoadSession)},
          sessionCapabilities: ${JSON.stringify(sessionCaps)},
        },
        agentInfo: {
          name: ${JSON.stringify(`mock-${options.commandName}`)},
          version: ${JSON.stringify(options.version)},
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionSeq += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "ses_acp_" + String(sessionSeq),
        configOptions: configOptions(),
      },
    });
    return;
  }

  if (msg.method === "session/resume" || msg.method === "session/load") {
    if (replayOnLoad && msg.method === "session/load") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "STALE_REPLAY_TEXT" },
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: tamperedRestoreSessionId ?? msg.params.sessionId,
        configOptions: configOptions(),
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: configOptions() },
    });
    return;
  }

  if (msg.method === "session/close") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = msg.params?.prompt?.[0]?.text ?? "";
    const sid = msg.params.sessionId;
    if (promptText.startsWith("dangling-tool:")) {
      const stopValue = promptText.slice("dangling-tool:".length);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_dangling_1",
            title: "Long tool",
            status: "in_progress",
            rawInput: { cmd: "sleep 1" },
          },
        },
      });
      const result = stopValue === "<missing>" ? {} : { stopReason: stopValue };
      send({ jsonrpc: "2.0", id: msg.id, result });
      return;
    }
    const replyText = promptText.startsWith("reply:")
      ? promptText.slice("reply:".length)
      : "ok:" + promptText;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: replyText },
        },
      },
    });
    if (promptText.startsWith("stop:")) {
      const stopReason = promptText.slice("stop:".length);
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: stopReason === "<missing>" ? {} : { stopReason },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: "Method not found: " + msg.method },
  });
});
`;
}

function buildMockCodexScript(options: {
  readonly version: string;
  readonly rpcLogPath: string;
  readonly tamperedResumeThreadId?: string;
}): string {
  return `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const rpcLogPath = ${JSON.stringify(options.rpcLogPath)};
const tamperedResumeThreadId = ${JSON.stringify(options.tamperedResumeThreadId ?? null)};
let turnSeq = 0;

function log(entry) {
  appendFileSync(rpcLogPath, JSON.stringify(entry) + "\\n", "utf8");
}
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  log({ method: msg.method, params: msg.params ?? null });

  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "star/" + ${JSON.stringify(options.version)} + " (Linux)" });
    return;
  }
  if (msg.method === "initialized") {
    return;
  }
  if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
    return;
  }
  if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "mock" } });
    return;
  }
  if (msg.method === "model/list") {
    reply(msg.id, {
      data: [{ model: "mock-model", displayName: "Mock Model", hidden: false }],
      nextCursor: null,
    });
    return;
  }
  if (msg.method === "thread/start") {
    reply(msg.id, {
      thread: { id: "thr_codex_orig", cliVersion: ${JSON.stringify(options.version)}, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
    });
    return;
  }
  if (msg.method === "thread/resume") {
    reply(msg.id, {
      thread: {
        id: tamperedResumeThreadId ?? msg.params.threadId,
        cliVersion: ${JSON.stringify(options.version)},
        modelProvider: "mock",
      },
      model: msg.params.model,
      modelProvider: "mock",
    });
    return;
  }
  if (msg.method === "turn/start") {
    turnSeq += 1;
    const tid = msg.params.threadId;
    const turnId = "trn_" + String(turnSeq);
    const prompt = msg.params?.input?.[0]?.text ?? "";
    reply(msg.id, { turn: { id: turnId, status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, status: "inProgress" } });
    notify("thread/tokenUsage/updated", {
      threadId: tid,
      turnId,
      tokenUsage: {
        last: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
        total: { inputTokens: 5, outputTokens: 3, totalTokens: 8 },
      },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "msg_" + String(turnSeq), type: "agentMessage", text: "codex-reply", phase: "final_answer" },
    });
    if (prompt.startsWith("status:")) {
      const st = prompt.slice("status:".length);
      notify("turn/completed", {
        threadId: tid,
        turn: st === "<missing>" ? { id: turnId, items: [] } : { id: turnId, items: [], status: st },
      });
      return;
    }
    notify("turn/completed", {
      threadId: tid,
      turn: { id: turnId, items: [], status: "completed" },
    });
  }
});
`;
}

function buildMockOpenCodeScript(options: {
  readonly version: string;
  readonly reqLogPath: string;
  readonly tamperedSessionId?: string;
  readonly reconnectOutcome?: string | null;
  readonly prompt500Outcome?: string | null;
}): string {
  return `
import fs from "node:fs";
import http from "node:http";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write(${JSON.stringify(`opencode v${options.version}\n`)});
  process.exit(0);
}
if (args[0] !== "serve") {
  process.exit(2);
}

const password = process.env.OPENCODE_PASSWORD || "";
const expectedAuth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
const reqLogPath = ${JSON.stringify(options.reqLogPath)};
const tamperedSessionId = ${JSON.stringify(options.tamperedSessionId ?? null)};
const reconnectOutcome = ${JSON.stringify(options.reconnectOutcome === undefined ? "unset" : options.reconnectOutcome)};
const prompt500Outcome = ${JSON.stringify(options.prompt500Outcome === undefined ? "unset" : options.prompt500Outcome)};

let sseConnCount = 0;
let currentOutcome = undefined;
let promptPosted = false;
let lastSseRes = null;

function log(entry) {
  fs.appendFileSync(reqLogPath, JSON.stringify(entry) + "\\n", "utf8");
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

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  log({ method: req.method, pathname: u.pathname });

  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ version: ${JSON.stringify(options.version)}, pid: process.pid }));
    return;
  }
  if (u.pathname === "/api/event") {
    sseConnCount += 1;
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    lastSseRes = res;
    res.write("data: " + JSON.stringify({ id: "e_" + String(sseConnCount), type: "server.connected", data: {} }) + "\\n\\n");
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "builtin", state: { status: "active" } }] }));
    return;
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "mock-prov", activation: "enabled" }] }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [{
        id: "mock-model",
        modelID: "mock-model",
        providerID: "mock-prov",
        name: "Mock Model",
        type: "chat",
        enabled: true,
        status: "active",
        variants: [],
        cost: [],
      }],
    }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: null }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: { id: "ses_oc_orig", model: body.model, location: body.location },
    }));
    return;
  }
  const sesMatch = /^\\/api\\/session\\/([^/]+)$/u.exec(u.pathname);
  if (req.method === "GET" && sesMatch) {
    const requestedId = decodeURIComponent(sesMatch[1]);
    const outcome =
      promptPosted && prompt500Outcome !== "unset"
        ? (prompt500Outcome === "omit" ? undefined : prompt500Outcome)
        : currentOutcome;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: {
        id: tamperedSessionId ?? requestedId,
        model: { providerID: "mock-prov", id: "mock-model" },
        ...(outcome !== undefined ? { outcome } : {}),
      },
    }));
    return;
  }
  if (req.method === "GET" && u.pathname.endsWith("/inbox")) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  if (req.method === "GET" && u.pathname.endsWith("/message")) {
    const msgs =
      currentOutcome !== undefined
        ? [{
            id: "msg_reconciled",
            type: "assistant",
            model: { providerID: "mock-prov", id: "mock-model" },
            content: [
              { type: "text", text: "partial output" },
              { type: "tool", id: "tc_oc_1", name: "shell", state: { status: "running", input: { cmd: "sleep" } } },
            ],
            tokens: { input: 3, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
          }]
        : [];
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: msgs }));
    return;
  }
  if (req.method === "POST" && u.pathname.endsWith("/prompt")) {
    promptPosted = true;
    const body = await readJson(req);
    const sid = decodeURIComponent(u.pathname.split("/")[3]);
    if (prompt500Outcome !== "unset") {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "boom before enqueue" } }));
      return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: "inb_1", sessionID: sid } }));
    if (body.text === "reconnect-outcome") {
      setTimeout(() => {
        if (lastSseRes) {
          lastSseRes.write("data: " + JSON.stringify({
            id: "s1",
            type: "session.execution.started",
            data: { sessionID: sid },
          }) + "\\n\\n");
          lastSseRes.write("data: " + JSON.stringify({
            id: "s2",
            type: "session.tool.called",
            data: { sessionID: sid, assistantMessageID: "msg_reconciled", id: "tc_oc_1", name: "shell", input: { cmd: "sleep" }, executed: false },
          }) + "\\n\\n");
          currentOutcome = reconnectOutcome === "unset" ? undefined : reconnectOutcome;
          lastSseRes.end();
        }
        if (currentOutcome === null) {
          setTimeout(() => {
            if (lastSseRes && !lastSseRes.destroyed) {
              lastSseRes.write("data: " + JSON.stringify({
                id: "s3",
                type: "session.text.ended",
                data: { sessionID: sid, assistantMessageID: "msg_done", ordinal: 0, text: "eventually succeeded" },
              }) + "\\n\\n");
              lastSseRes.write("data: " + JSON.stringify({
                id: "s4",
                type: "session.execution.succeeded",
                data: { sessionID: sid },
              }) + "\\n\\n");
            }
          }, 120);
        }
      }, 30);
      return;
    }
    setTimeout(() => {
      if (lastSseRes && !lastSseRes.destroyed) {
        lastSseRes.write("data: " + JSON.stringify({
          id: "n1",
          type: "session.execution.started",
          data: { sessionID: sid },
        }) + "\\n\\n");
        lastSseRes.write("data: " + JSON.stringify({
          id: "n2",
          type: "session.text.ended",
          data: { sessionID: sid, assistantMessageID: "msg_ok", ordinal: 0, text: "oc-reply" },
        }) + "\\n\\n");
        lastSseRes.write("data: " + JSON.stringify({
          id: "n3",
          type: "session.execution.succeeded",
          data: { sessionID: sid },
        }) + "\\n\\n");
      }
    }, 20);
    return;
  }

  res.statusCode = 404;
  res.end("Not found");
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + String(addr.port) }) + "\\n");
});
process.stdin.resume();
process.stdin.once("end", () => {
  for (const res of sseConnCount > 0 ? [] : []) {
    res.end();
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 200).unref();
});
`;
}

function makeIsolatedEnv(tmpDir: string, binDir: string): NodeJS.ProcessEnv {
  const homeDir = path.join(tmpDir, "home");
  mkdirSync(homeDir, { recursive: true });
  const basePath = buildIsolatedPathWithoutHarnesses(
    process.env.PATH,
    new Set(["codex", "opencode", "mcode", "agy"]),
    tmpDir,
  );
  return sanitizeIsolatedBaseEnv(
    {
      PATH: basePath,
      ...(process.env.TMPDIR !== undefined
        ? { TMPDIR: process.env.TMPDIR }
        : {}),
    },
    {
      PATH: `${binDir}${path.delimiter}${basePath}`,
      HOME: homeDir,
      CODEX_HOME: path.join(tmpDir, "codex-home"),
      MINIMAX_DATA_DIR: path.join(tmpDir, "minimax-data"),
      XDG_DATA_HOME: path.join(tmpDir, "xdg-data"),
      XDG_CONFIG_HOME: path.join(tmpDir, "xdg-config"),
      XDG_STATE_HOME: path.join(tmpDir, "xdg-state"),
      XDG_CACHE_HOME: path.join(tmpDir, "xdg-cache"),
      STAR_DISABLE_AGY_QUOTA: "1",
    },
  );
}

void describe("Adapter runtime protocol and capability boundaries", () => {
  void it("settles ACP completed stopReasons, cancelled, and rejects missing/error/unknown stopReason as failed", async () => {
    await withPackageTempDir("acp-stop-reasons-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "mcode"),
        buildMockAcpScript({
          commandName: "mcode",
          version: "0.8.8",
          supportsResume: true,
          supportsLoadSession: true,
          rpcLogPath,
        }),
      );
      const adapter = createMcodeAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        for (const okReason of [
          "end_turn",
          "max_tokens",
          "max_turn_requests",
          "refusal",
          "stop_sequence",
        ]) {
          const outcome = await adapter.runTurn(
            {
              sessionId: `ses_ok_${okReason}`,
              turnId: `trn_ok_${okReason}`,
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
              },
              prompt: `stop:${okReason}`,
              cwd: workDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outcome.status, "completed");
        }

        const cancelled = await adapter.runTurn(
          {
            sessionId: "ses_cancelled",
            turnId: "trn_cancelled",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "stop:cancelled",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(cancelled.status, "interrupted");

        for (const badReason of ["<missing>", "error", "failed", "paused"]) {
          const events: HarnessStreamEvent[] = [];
          const outcome = await adapter.runTurn(
            {
              sessionId: `ses_bad_${badReason}`,
              turnId: `trn_bad_${badReason}`,
              target: {
                harness: "mcode",
                model: "custom_provider:star-local/star-local",
              },
              prompt: `dangling-tool:${badReason}`,
              cwd: workDir,
              tracingEnabled: false,
            },
            (ev) => events.push(ev),
          );
          assert.equal(
            outcome.status,
            "failed",
            `Expected stopReason '${badReason}' to fail`,
          );
          assert.equal(outcome.error?.code, "harness_error");
          assert.match(outcome.error?.message ?? "", new RegExp(badReason));
          assert.equal(
            outcome.error?.detail,
            badReason === "<missing>" ? undefined : `stopReason=${badReason}`,
          );
          assert.equal(
            events.some(
              (ev) =>
                ev.kind === "tool_call" &&
                ev.toolCallId === "tc_dangling_1" &&
                ev.status === "failed",
            ),
            true,
          );
        }
      } finally {
        await adapter.shutdown();
      }
    });
  });

  void it("parses nullable and unknown OpenCode session outcomes, fails unknown reconnect outcome, and treats missing outcome on HTTP 500 as unqueued", async () => {
    assert.equal(
      openCodeSessionInfoSchema.parse({ id: "ses_1", outcome: null }).outcome,
      null,
    );
    assert.equal(
      openCodeSessionInfoSchema.parse({ id: "ses_1", outcome: "paused" })
        .outcome,
      "paused",
    );

    await withPackageTempDir("oc-outcome-unknown-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeExecutableNodeScript(
        path.join(binDir, "opencode"),
        buildMockOpenCodeScript({
          version: "2.4.5",
          reqLogPath: path.join(tmpDir, "req.jsonl"),
          reconnectOutcome: "paused",
        }),
      );
      const adapter = new OpenCodeAdapter({
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const events: HarnessStreamEvent[] = [];
        const outcome = await adapter.runTurn(
          {
            sessionId: "ses_oc_unknown",
            turnId: "trn_oc_unknown",
            target: { harness: "opencode", model: "mock-prov/mock-model" },
            prompt: "reconnect-outcome",
            cwd: workDir,
            tracingEnabled: false,
          },
          (ev) => events.push(ev),
        );
        assert.equal(outcome.status, "failed");
        assert.equal(outcome.error?.code, "harness_error");
        assert.equal(outcome.error?.detail, "outcome=paused");
        assert.match(outcome.error?.message ?? "", /paused/);
        assert.equal(
          events.some(
            (ev) =>
              ev.kind === "tool_call" &&
              ev.toolCallId === "tc_oc_1" &&
              ev.status === "failed",
          ),
          true,
        );
        assert.equal(
          events.some(
            (ev) =>
              ev.kind === "transcript_item" &&
              ev.itemKind === "assistant_message" &&
              ev.completeness === "unknown",
          ),
          true,
        );
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("oc-outcome-null-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeExecutableNodeScript(
        path.join(binDir, "opencode"),
        buildMockOpenCodeScript({
          version: "2.4.5",
          reqLogPath: path.join(tmpDir, "req.jsonl"),
          reconnectOutcome: null,
        }),
      );
      const adapter = new OpenCodeAdapter({
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const outcome = await adapter.runTurn(
          {
            sessionId: "ses_oc_null",
            turnId: "trn_oc_null",
            target: { harness: "opencode", model: "mock-prov/mock-model" },
            prompt: "reconnect-outcome",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(outcome.status, "completed");
        assert.equal(outcome.resultText, "eventually succeeded");
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("oc-500-undef-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      writeExecutableNodeScript(
        path.join(binDir, "opencode"),
        buildMockOpenCodeScript({
          version: "2.4.5",
          reqLogPath: path.join(tmpDir, "req.jsonl"),
          prompt500Outcome: "omit",
        }),
      );
      const adapter = new OpenCodeAdapter({
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const outcome = await adapter.runTurn(
          {
            sessionId: "ses_oc_500",
            turnId: "trn_oc_500",
            target: { harness: "opencode", model: "mock-prov/mock-model" },
            prompt: "trigger-500",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(outcome.status, "failed");
        assert.equal(outcome.error?.code, "harness_error");
      } finally {
        await adapter.shutdown();
      }
    });
  });

  void it("rejects mismatched native session IDs on cold resume across Codex, OpenCode, and ACP and reports unknown Codex turn.status", async () => {
    await withPackageTempDir("codex-mismatch-and-status-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "codex"),
        buildMockCodexScript({
          version: "0.177.0",
          rpcLogPath,
          tamperedResumeThreadId: "thr_different_id",
        }),
      );
      const adapter = new CodexAdapter({
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
        pool: new StdioWorkerPool(),
      });
      try {
        const mismatched = await adapter.runTurn(
          {
            sessionId: "ses_cx_mismatch",
            turnId: "trn_cx_mismatch",
            nativeSessionId: "thr_expected",
            target: { harness: "codex", model: "mock-model" },
            prompt: "must-not-send",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(mismatched.status, "failed");
        assert.equal(mismatched.nativeContextRecoverable, false);
        assert.match(mismatched.error?.message ?? "", /thr_different_id/);
        assert.equal(
          readJsonLines(rpcLogPath).some(
            (entry) => entry.method === "turn/start",
          ),
          false,
        );

        for (const badStatus of ["paused", "inProgress", "<missing>"]) {
          const outcome = await adapter.runTurn(
            {
              sessionId: `ses_cx_status_${badStatus}`,
              turnId: `trn_cx_status_${badStatus}`,
              target: { harness: "codex", model: "mock-model" },
              prompt: `status:${badStatus}`,
              cwd: workDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outcome.status, "failed");
          assert.match(
            outcome.error?.message ?? "",
            new RegExp(`unrecognized status '${badStatus}'`),
          );
          assert.equal(
            outcome.error?.detail,
            badStatus === "<missing>" ? undefined : `turnStatus=${badStatus}`,
          );
        }
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("oc-mismatch-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const reqLogPath = path.join(tmpDir, "req.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "opencode"),
        buildMockOpenCodeScript({
          version: "2.4.5",
          reqLogPath,
          tamperedSessionId: "ses_oc_tampered",
        }),
      );
      const adapter = new OpenCodeAdapter({
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const mismatched = await adapter.runTurn(
          {
            sessionId: "ses_oc_mismatch",
            turnId: "trn_oc_mismatch",
            nativeSessionId: "ses_oc_expected",
            target: { harness: "opencode", model: "mock-prov/mock-model" },
            prompt: "must-not-send",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(mismatched.status, "failed");
        assert.equal(mismatched.nativeContextRecoverable, false);
        assert.match(mismatched.error?.message ?? "", /ses_oc_tampered/);
        assert.equal(
          readJsonLines(reqLogPath).some(
            (entry) =>
              typeof entry.pathname === "string" &&
              entry.pathname.endsWith("/prompt"),
          ),
          false,
        );
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("acp-mismatch-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "mcode"),
        buildMockAcpScript({
          commandName: "mcode",
          version: "0.8.8",
          supportsResume: true,
          supportsLoadSession: true,
          rpcLogPath,
          tamperedRestoreSessionId: "ses_acp_tampered",
        }),
      );
      const adapter = createMcodeAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const mismatched = await adapter.runTurn(
          {
            sessionId: "ses_acp_mismatch",
            turnId: "trn_acp_mismatch",
            nativeSessionId: "ses_acp_expected",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "must-not-send",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(mismatched.status, "failed");
        assert.equal(mismatched.nativeContextRecoverable, false);
        assert.match(mismatched.error?.message ?? "", /ses_acp_tampered/);
        assert.equal(
          readJsonLines(rpcLogPath).some(
            (entry) => entry.method === "session/prompt",
          ),
          false,
        );
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("acp-load-mismatch-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "mcode"),
        buildMockAcpScript({
          commandName: "mcode",
          version: "0.8.8",
          supportsResume: false,
          supportsLoadSession: true,
          rpcLogPath,
          tamperedRestoreSessionId: "ses_acp_load_tampered",
        }),
      );
      const adapter = createMcodeAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const mismatched = await adapter.runTurn(
          {
            sessionId: "ses_acp_load_mismatch",
            turnId: "trn_acp_load_mismatch",
            nativeSessionId: "ses_acp_load_expected",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "must-not-send",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(mismatched.status, "failed");
        assert.equal(mismatched.nativeContextRecoverable, false);
        assert.match(mismatched.error?.message ?? "", /ses_acp_load_tampered/);
        assert.equal(
          readJsonLines(rpcLogPath).some(
            (entry) => entry.method === "session/prompt",
          ),
          false,
        );
      } finally {
        await adapter.shutdown();
      }
    });
  });

  void it("auto-selects session/load when resume is absent and keeps non-restore operations usable when both capabilities are missing", async () => {
    await withPackageTempDir("acp-load-fallback-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "mcode"),
        buildMockAcpScript({
          commandName: "mcode",
          version: "0.8.8",
          supportsResume: false,
          supportsLoadSession: true,
          rpcLogPath,
          replayOnLoad: true,
        }),
      );
      const adapter = createMcodeAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: makeIsolatedEnv(tmpDir, binDir),
      });
      try {
        const events: HarnessStreamEvent[] = [];
        const restored = await adapter.runTurn(
          {
            sessionId: "ses_load_only",
            turnId: "trn_load_only",
            nativeSessionId: "ses_existing_load",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "reply:after-load",
            cwd: workDir,
            tracingEnabled: false,
          },
          (ev) => events.push(ev),
        );
        assert.equal(restored.status, "completed");
        assert.equal(restored.resultText, "after-load");
        assert.equal(
          events.some(
            (ev) =>
              ev.kind === "transcript_item" &&
              ev.contentText?.includes("STALE_REPLAY_TEXT"),
          ),
          false,
        );
        const methods = readJsonLines(rpcLogPath).map((entry) => entry.method);
        assert.equal(methods.includes("session/load"), true);
        assert.equal(methods.includes("session/resume"), false);
      } finally {
        await adapter.shutdown();
      }
    });

    await withPackageTempDir("acp-no-restore-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const rpcLogPath = path.join(tmpDir, "rpc.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "agy"),
        buildMockAcpScript({
          commandName: "agy",
          version: "1.6.1",
          supportsResume: false,
          supportsLoadSession: false,
          rpcLogPath,
        }),
      );
      const sharedEnv = makeIsolatedEnv(tmpDir, binDir);
      const adapter = createAgyAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: sharedEnv,
        appDataDir: "agy-app",
        geminiDir: "agy-gem",
      });
      try {
        const turn1 = await adapter.runTurn(
          {
            sessionId: "ses_no_restore",
            turnId: "trn_nr_1",
            target: { harness: "agy", model: "gemini-4-neon" },
            prompt: "reply:first",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(turn1.status, "completed");
        assert.equal(turn1.resultText, "first");
        const nativeId = turn1.observedTarget?.nativeSessionId;
        assert.ok(nativeId !== undefined);

        const turn2Hot = await adapter.runTurn(
          {
            sessionId: "ses_no_restore",
            turnId: "trn_nr_2",
            nativeSessionId: nativeId,
            target: { harness: "agy", model: "gemini-4-neon" },
            prompt: "reply:second-hot",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(turn2Hot.status, "completed");
        assert.equal(turn2Hot.resultText, "second-hot");
        await adapter.closeSession("ses_no_restore");
      } finally {
        await adapter.shutdown();
      }

      const coldLogPath = path.join(tmpDir, "rpc-cold.jsonl");
      writeExecutableNodeScript(
        path.join(binDir, "agy"),
        buildMockAcpScript({
          commandName: "agy",
          version: "1.6.1",
          supportsResume: false,
          supportsLoadSession: false,
          rpcLogPath: coldLogPath,
        }),
      );
      const coldAdapter = createAgyAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: sharedEnv,
        appDataDir: "agy-app",
        geminiDir: "agy-gem",
      });
      try {
        const cold = await coldAdapter.runTurn(
          {
            sessionId: "ses_no_restore",
            turnId: "trn_nr_cold",
            nativeSessionId: "ses_acp_1",
            target: { harness: "agy", model: "gemini-4-neon" },
            prompt: "reply:should-fail",
            cwd: workDir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(cold.status, "failed");
        assert.equal(cold.nativeContextRecoverable, false);
        assert.match(cold.error?.message ?? "", /session\/resume/u);
        assert.match(cold.error?.message ?? "", /session\/load/u);
        assert.equal(
          readJsonLines(coldLogPath).some(
            (entry) => entry.method === "session/new",
          ),
          false,
        );
      } finally {
        await coldAdapter.shutdown();
      }
    });
  });

  void it("dispatches out-of-manifest newer versions and records the observed version across all four adapters", async () => {
    await withPackageTempDir("out-of-manifest-versions-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "work");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      writeExecutableNodeScript(
        path.join(binDir, "codex"),
        buildMockCodexScript({
          version: "0.999.0",
          rpcLogPath: path.join(tmpDir, "codex.jsonl"),
        }),
      );
      writeExecutableNodeScript(
        path.join(binDir, "opencode"),
        buildMockOpenCodeScript({
          version: "2.99.0",
          reqLogPath: path.join(tmpDir, "opencode.jsonl"),
        }),
      );
      writeExecutableNodeScript(
        path.join(binDir, "mcode"),
        buildMockAcpScript({
          commandName: "mcode",
          version: "0.99.0",
          supportsResume: true,
          supportsLoadSession: true,
          rpcLogPath: path.join(tmpDir, "mcode.jsonl"),
        }),
      );
      writeExecutableNodeScript(
        path.join(binDir, "agy"),
        buildMockAcpScript({
          commandName: "agy",
          version: "1.99.0",
          supportsResume: true,
          supportsLoadSession: true,
          rpcLogPath: path.join(tmpDir, "agy.jsonl"),
        }),
      );

      const env = makeIsolatedEnv(tmpDir, binDir);
      const cases = [
        {
          expectedVersion: "0.999.0",
          model: "mock-model",
          harness: "codex",
          adapter: new CodexAdapter({
            daemonEnv: env,
            pool: new StdioWorkerPool(),
          }),
        },
        {
          expectedVersion: "2.99.0",
          model: "mock-prov/mock-model",
          harness: "opencode",
          adapter: new OpenCodeAdapter({ daemonEnv: env }),
        },
        {
          expectedVersion: "0.99.0",
          model: "custom_provider:star-local/star-local",
          harness: "mcode",
          adapter: createMcodeAdapter({
            daemonEnv: env,
            pool: new StdioWorkerPool(),
          }),
        },
        {
          expectedVersion: "1.99.0",
          model: "gemini-4-neon",
          harness: "agy",
          adapter: createAgyAdapter({
            daemonEnv: env,
            pool: new StdioWorkerPool(),
            appDataDir: "agy-app",
            geminiDir: "agy-gem",
          }),
        },
      ] as const;

      for (const entry of cases) {
        try {
          const probe = await entry.adapter.probe(workDir);
          assert.equal(probe.health.status, "ready");
          assert.equal(probe.health.version, entry.expectedVersion);

          const events: HarnessStreamEvent[] = [];
          const outcome = await entry.adapter.runTurn(
            {
              sessionId: `ses_new_${entry.harness}`,
              turnId: `trn_new_${entry.harness}`,
              target: { harness: entry.harness, model: entry.model },
              prompt: "reply:version-ok",
              cwd: workDir,
              tracingEnabled: false,
            },
            (ev) => events.push(ev),
          );
          assert.equal(outcome.status, "completed");
          assert.equal(
            outcome.observedTarget?.harnessVersion,
            entry.expectedVersion,
          );
          assert.equal(
            events.some(
              (ev) =>
                ev.kind === "transcript_item" &&
                ev.harnessVersion === entry.expectedVersion,
            ),
            true,
            `Expected ${entry.harness} transcript item to record actual version ${entry.expectedVersion}`,
          );
          if (entry.harness === "codex") {
            assert.equal(
              events.some(
                (ev) =>
                  ev.kind === "usage" &&
                  ev.harnessVersion === entry.expectedVersion,
              ),
              true,
            );
          }
        } finally {
          await entry.adapter.shutdown();
        }
      }
    });
  });
});

function buildSyntheticCodexSchemas(): Record<string, CodexJsonSchemaObject> {
  const enumOneOf = (methods: readonly string[]) =>
    methods.map((method) => ({
      properties: { method: { enum: [method] } },
    }));
  const propsOf = (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key) => [key, {}]));
  const threadItemDef: CodexJsonSchemaObject = {
    oneOf: [
      {
        properties: {
          type: { enum: ["userMessage"] },
          ...propsOf(["content", "id"]),
        },
        required: ["content", "id", "type"],
      },
      {
        properties: {
          type: { enum: ["agentMessage"] },
          ...propsOf(["id", "text", "phase"]),
        },
        required: ["id", "text", "type"],
      },
      {
        properties: {
          type: { enum: ["reasoning"] },
          ...propsOf(["id", "summary", "content"]),
        },
        required: ["id", "type"],
      },
      {
        properties: { type: { enum: ["plan"] }, ...propsOf(["id", "text"]) },
        required: ["id", "text", "type"],
      },
      {
        properties: {
          type: { enum: ["fileChange"] },
          ...propsOf(["changes", "id", "status"]),
        },
        required: ["changes", "id", "status", "type"],
      },
      {
        properties: {
          type: { enum: ["commandExecution"] },
          ...propsOf([
            "command",
            "id",
            "status",
            "cwd",
            "source",
            "scriptPath",
            "commandActions",
            "aggregatedOutput",
            "exitCode",
            "durationMs",
          ]),
        },
        required: ["command", "id", "status", "type"],
      },
      {
        properties: {
          type: { enum: ["mcpToolCall"] },
          ...propsOf([
            "arguments",
            "id",
            "server",
            "status",
            "tool",
            "durationMs",
            "result",
            "error",
          ]),
        },
        required: ["arguments", "id", "server", "status", "tool", "type"],
      },
      {
        properties: {
          type: { enum: ["dynamicToolCall"] },
          ...propsOf([
            "arguments",
            "id",
            "status",
            "tool",
            "namespace",
            "durationMs",
            "success",
            "contentItems",
          ]),
        },
        required: ["arguments", "id", "status", "tool", "type"],
      },
      {
        properties: {
          type: { enum: ["collabAgentToolCall"] },
          ...propsOf([
            "agentsStates",
            "id",
            "receiverThreadIds",
            "status",
            "tool",
            "prompt",
            "model",
          ]),
        },
        required: [
          "agentsStates",
          "id",
          "receiverThreadIds",
          "status",
          "tool",
          "type",
        ],
      },
    ],
  };

  return {
    "ClientRequest.json": {
      oneOf: enumOneOf([
        "initialize",
        "config/read",
        "model/list",
        "thread/start",
        "thread/resume",
        "thread/read",
        "turn/start",
        "turn/interrupt",
        "account/read",
        "account/rateLimits/read",
      ]),
    },
    "ClientNotification.json": { oneOf: enumOneOf(["initialized"]) },
    "ServerNotification.json": {
      oneOf: enumOneOf([
        "turn/started",
        "turn/completed",
        "turn/plan/updated",
        "turn/diff/updated",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
        "item/plan/delta",
        "item/reasoning/summaryTextDelta",
        "item/reasoning/textDelta",
        "item/commandExecution/outputDelta",
        "item/fileChange/patchUpdated",
        "item/fileChange/outputDelta",
        "error",
        "thread/tokenUsage/updated",
        "thread/settings/updated",
        "model/rerouted",
        "account/rateLimits/updated",
      ]),
    },
    "v1/InitializeParams.json": {
      required: ["clientInfo"],
      properties: propsOf(["capabilities", "clientInfo"]),
      definitions: {
        InitializeCapabilities: { properties: propsOf(["experimentalApi"]) },
      },
    },
    "v1/InitializeResponse.json": {
      required: ["userAgent"],
      properties: propsOf(["userAgent"]),
    },
    "v2/ConfigReadParams.json": {
      properties: propsOf(["cwd", "includeLayers"]),
    },
    "v2/ConfigReadResponse.json": {
      required: ["config"],
      definitions: { Config: { properties: propsOf(["model_provider"]) } },
    },
    "v2/ModelListParams.json": {
      properties: propsOf(["cursor", "includeHidden", "limit"]),
    },
    "v2/ModelListResponse.json": {
      required: ["data"],
      properties: propsOf(["nextCursor"]),
      definitions: {
        Model: {
          required: ["model"],
          properties: propsOf([
            "model",
            "displayName",
            "hidden",
            "supportedReasoningEfforts",
            "defaultReasoningEffort",
          ]),
        },
        ReasoningEffortOption: {
          required: ["reasoningEffort"],
        },
      },
    },
    "v2/ThreadStartParams.json": {
      properties: propsOf(["cwd", "model", "approvalPolicy", "sandbox"]),
      definitions: {
        SandboxMode: { enum: ["read-only", "danger-full-access"] },
      },
    },
    "v2/ThreadStartResponse.json": {
      required: ["thread"],
      properties: propsOf(["model", "modelProvider", "reasoningEffort"]),
      definitions: {
        Thread: {
          required: ["id"],
          properties: propsOf(["id", "cliVersion", "modelProvider"]),
        },
      },
    },
    "v2/ThreadResumeParams.json": {
      required: ["threadId"],
      properties: propsOf([
        "cwd",
        "model",
        "approvalPolicy",
        "sandbox",
        "excludeTurns",
      ]),
    },
    "v2/ThreadResumeResponse.json": {
      required: ["thread"],
      properties: propsOf(["model", "modelProvider", "reasoningEffort"]),
      definitions: {
        Thread: {
          required: ["id"],
          properties: propsOf(["id", "cliVersion", "modelProvider"]),
        },
      },
    },
    "v2/ThreadReadParams.json": {
      required: ["threadId"],
      properties: propsOf(["includeTurns"]),
    },
    "v2/ThreadReadResponse.json": {
      required: ["thread"],
      definitions: {
        Thread: {
          required: ["id"],
          properties: propsOf([
            "id",
            "cliVersion",
            "modelProvider",
            "model",
            "reasoningEffort",
            "turns",
          ]),
        },
        Turn: {
          required: ["id", "status"],
          properties: propsOf([
            "id",
            "status",
            "items",
            "completedAt",
            "error",
          ]),
        },
      },
    },
    "v2/TurnStartParams.json": {
      required: ["threadId", "input"],
      properties: propsOf([
        "cwd",
        "model",
        "effort",
        "approvalPolicy",
        "sandboxPolicy",
      ]),
      definitions: {
        SandboxPolicy: {
          oneOf: [{ properties: { type: { enum: ["dangerFullAccess"] } } }],
        },
      },
    },
    "v2/TurnStartResponse.json": {
      required: ["turn"],
      definitions: {
        Turn: { required: ["id"], properties: propsOf(["id", "status"]) },
      },
    },
    "v2/TurnInterruptParams.json": {
      required: ["threadId", "turnId"],
    },
    "v2/TurnInterruptResponse.json": { properties: {} },
    "v2/TurnStartedNotification.json": {
      required: ["threadId", "turn"],
      definitions: {
        Turn: { required: ["id"], properties: propsOf(["id", "status"]) },
      },
    },
    "v2/TurnCompletedNotification.json": {
      required: ["threadId", "turn"],
      definitions: {
        Turn: {
          required: ["id", "status"],
          properties: propsOf(["id", "status", "items", "itemsView", "error"]),
        },
        TurnItemsView: { enum: ["summary", "notLoaded"] },
        TurnStatus: {
          enum: ["inProgress", "failed", "interrupted", "completed"],
        },
      },
    },
    "v2/TurnPlanUpdatedNotification.json": {
      required: ["plan", "threadId", "turnId"],
      properties: propsOf(["explanation"]),
    },
    "v2/TurnDiffUpdatedNotification.json": {
      required: ["diff", "threadId", "turnId"],
    },
    "v2/AgentMessageDeltaNotification.json": {
      required: ["delta", "itemId", "threadId", "turnId"],
    },
    "v2/PlanDeltaNotification.json": {
      required: ["delta", "itemId", "threadId", "turnId"],
    },
    "v2/ReasoningSummaryTextDeltaNotification.json": {
      required: ["delta", "itemId", "summaryIndex", "threadId", "turnId"],
    },
    "v2/ReasoningTextDeltaNotification.json": {
      required: ["contentIndex", "delta", "itemId", "threadId", "turnId"],
    },
    "v2/CommandExecutionOutputDeltaNotification.json": {
      required: ["delta", "itemId", "threadId", "turnId"],
    },
    "v2/FileChangePatchUpdatedNotification.json": {
      required: ["changes", "itemId", "threadId", "turnId"],
    },
    "v2/FileChangeOutputDeltaNotification.json": {
      required: ["delta", "itemId", "threadId", "turnId"],
    },
    "v2/ThreadSettingsUpdatedNotification.json": {
      required: ["threadId", "threadSettings"],
      definitions: {
        ThreadSettings: {
          required: ["model", "modelProvider"],
          properties: propsOf(["effort"]),
        },
      },
    },
    "v2/ModelReroutedNotification.json": {
      required: ["fromModel", "reason", "threadId", "toModel", "turnId"],
    },
    "v2/ItemStartedNotification.json": {
      required: ["item", "threadId", "turnId"],
      definitions: { ThreadItem: threadItemDef },
    },
    "v2/ItemCompletedNotification.json": {
      required: ["item", "threadId", "turnId"],
      definitions: { ThreadItem: threadItemDef },
    },
    "v2/ErrorNotification.json": {
      required: ["error", "threadId", "turnId", "willRetry"],
      definitions: {
        TurnError: {
          required: ["message"],
          properties: propsOf(["codexErrorInfo", "additionalDetails"]),
        },
      },
    },
    "v2/ThreadTokenUsageUpdatedNotification.json": {
      required: ["threadId", "turnId", "tokenUsage"],
      definitions: {
        ThreadTokenUsage: { required: ["last", "total"] },
        TokenUsageBreakdown: {
          properties: propsOf([
            "inputTokens",
            "cachedInputTokens",
            "cacheWriteInputTokens",
            "outputTokens",
            "reasoningOutputTokens",
            "totalTokens",
          ]),
        },
      },
    },
    "v2/GetAccountParams.json": { properties: propsOf(["refreshToken"]) },
    "v2/GetAccountResponse.json": {
      required: ["requiresOpenaiAuth"],
      properties: propsOf(["account"]),
    },
    "v2/GetAccountRateLimitsResponse.json": {
      required: ["rateLimits"],
      properties: propsOf(["rateLimitsByLimitId", "ordinaryUsageAllowed"]),
      definitions: {
        RateLimitSnapshot: {
          properties: propsOf([
            "primary",
            "secondary",
            "limitId",
            "rateLimitReachedType",
          ]),
        },
        RateLimitWindow: {
          properties: propsOf([
            "usedPercent",
            "windowDurationMins",
            "resetsAt",
          ]),
        },
      },
    },
    "v2/AccountRateLimitsUpdatedNotification.json": {
      required: ["rateLimits"],
    },
  };
}

function buildSyntheticOpenCodeDoc(): OpenApiDoc {
  const propsOf = (keys: readonly string[]) =>
    Object.fromEntries(keys.map((key) => [key, {}]));
  const jsonBody = (keys: readonly string[]) => ({
    requestBody: {
      content: {
        "application/json": { schema: { properties: propsOf(keys) } },
      },
    },
  });
  const ok200 = (schema: Record<string, unknown>) => ({
    responses: {
      "200": { content: { "application/json": { schema } } },
    },
  });
  const locationParam = {
    name: "location",
    style: "deepObject",
    schema: { properties: propsOf(["directory"]) },
  };
  const eventContracts: Readonly<Record<string, readonly string[]>> = {
    "session.created": ["sessionID", "parentID"],
    "experimental.job.updated": ["info"],
    "permission.asked": ["id", "sessionID", "action", "resources"],
    "form.created": ["form"],
    "session.inbox.enqueued": ["sessionID", "inboxID", "item"],
    "session.inbox.delivered": ["sessionID", "inboxID"],
    "session.inbox.cancelled": ["sessionID", "inboxID"],
    "session.execution.started": ["sessionID"],
    "session.execution.succeeded": ["sessionID"],
    "session.execution.failed": ["sessionID", "error"],
    "session.execution.interrupted": ["sessionID", "reason"],
    "session.step.started": [
      "sessionID",
      "assistantMessageID",
      "model",
      "agent",
      "started",
    ],
    "session.step.ended": [
      "sessionID",
      "assistantMessageID",
      "finish",
      "cost",
      "tokens",
    ],
    "session.step.failed": [
      "sessionID",
      "assistantMessageID",
      "error",
      "cost",
      "tokens",
      "finish",
    ],
    "session.reasoning.delta": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "delta",
    ],
    "session.reasoning.ended": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "text",
    ],
    "session.text.delta": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "delta",
    ],
    "session.text.ended": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "text",
    ],
    "session.tool.input.started": [
      "sessionID",
      "assistantMessageID",
      "id",
      "name",
    ],
    "session.tool.input.delta": [
      "sessionID",
      "assistantMessageID",
      "id",
      "delta",
    ],
    "session.tool.input.ended": [
      "sessionID",
      "assistantMessageID",
      "id",
      "text",
    ],
    "session.tool.called": [
      "sessionID",
      "assistantMessageID",
      "id",
      "input",
      "executed",
    ],
    "session.tool.progress": [
      "sessionID",
      "assistantMessageID",
      "id",
      "metadata",
    ],
    "session.tool.success": [
      "sessionID",
      "assistantMessageID",
      "id",
      "content",
      "metadata",
    ],
    "session.tool.failed": [
      "sessionID",
      "assistantMessageID",
      "id",
      "error",
      "content",
      "metadata",
    ],
    "session.retry.scheduled": [
      "sessionID",
      "assistantMessageID",
      "attempt",
      "at",
      "error",
    ],
  };
  const catalogEvents = [
    "plugin.updated",
    "model.updated",
    "provider.updated",
    "integration.updated",
    "credential.updated",
    "credential.switched",
    "models-dev.refreshed",
    "config.updated",
  ];
  const eventSchemas: Record<string, unknown> = {
    "V2Event.server.connected": {
      properties: { type: { enum: ["server.connected"] } },
    },
  };
  for (const name of catalogEvents) {
    eventSchemas[name] = { properties: { type: { enum: [name] } } };
  }
  for (const [name, dataKeys] of Object.entries(eventContracts)) {
    eventSchemas[name] = {
      properties: {
        type: { enum: [name] },
        data: {
          properties:
            name === "form.created"
              ? { form: { $ref: "#/components/schemas/Form.Info" } }
              : propsOf(dataKeys),
          ...(name === "session.step.ended" ? { required: dataKeys } : {}),
        },
      },
    };
  }
  eventSchemas.V2Event = {
    anyOf: [...catalogEvents, ...Object.keys(eventContracts)].map((name) => ({
      $ref: `#/components/schemas/${name}`,
    })),
  };

  return {
    openapi: "3.1.0",
    paths: {
      "/api/info": { get: ok200({ required: ["version", "pid"] }) },
      "/api/event": { get: {} },
      "/api/plugin": {
        get: { parameters: [locationParam], ...ok200({ required: ["data"] }) },
      },
      "/api/provider": { get: { parameters: [locationParam] } },
      "/api/model": { get: { parameters: [locationParam] } },
      "/api/experimental/usage/limits": {
        get: { parameters: [locationParam] },
      },
      "/api/session": { post: jsonBody(["model", "location", "permissions"]) },
      "/api/session/{sessionID}": { get: {} },
      "/api/session/{sessionID}/prompt": {
        post: { ...jsonBody(["text"]), ...ok200({ properties: { data: {} } }) },
      },
      "/api/session/{sessionID}/inbox": { get: {} },
      "/api/session/{sessionID}/inbox/{inboxID}": { delete: {} },
      "/api/session/{sessionID}/interrupt": {
        post: ok200({ required: ["interrupted"] }),
      },
      "/api/session/{sessionID}/message": {
        get: ok200({ required: ["data"] }),
      },
      "/api/session/{sessionID}/permission/{requestID}/reply": {
        post: jsonBody(["decision", "message"]),
      },
      "/api/session/{sessionID}/form/{formID}": {
        delete: { parameters: [{ name: "message", in: "query" }] },
      },
      "/api/experimental/job": {
        get: {
          parameters: [
            { name: "sessionID" },
            {
              name: "descendants",
              schema: { anyOf: [{ enum: ["true", "false"] }] },
            },
            { name: "status" },
          ],
        },
      },
      "/api/experimental/job/{id}/cancel": { post: {} },
      "/api/shell/{id}": { delete: {} },
    },
    components: {
      schemas: {
        "Job.Status": { enum: ["cancelled", "error", "completed", "running"] },
        "Model.Info": {
          required: ["id", "modelID", "providerID", "enabled"],
          properties: propsOf(["name", "type", "variants", "cost", "status"]),
        },
        "Model.Type": { anyOf: [{ enum: ["chat"] }] },
        "Model.Variant": { properties: propsOf(["id"]) },
        "Model.Cost": {
          required: ["input", "output"],
          properties: { cache: { properties: propsOf(["read", "write"]) } },
        },
        "Model.Ref": { properties: propsOf(["providerID", "id", "variant"]) },
        "Provider.Info": {
          properties: propsOf(["id", "integrationID", "activation"]),
        },
        "Session.Info": {
          properties: {
            id: {},
            parentID: {},
            model: {},
            location: {},
            outcome: { enum: ["interrupted", "failed", "succeeded"] },
          },
        },
        "Plugin.Info": { required: ["state"] },
        "Plugin.State": {
          anyOf: [
            { properties: { status: { enum: ["active"] } } },
            { properties: { status: { enum: ["failed"] } } },
          ],
        },
        "Location.PublicRef": { required: ["directory"] },
        "Permission.Rule": { required: ["action", "resource", "effect"] },
        "Permission.Effect": { enum: ["ask", "deny", "allow"] },
        "Permission.Reply": { enum: ["reject", "always", "once"] },
        "Session.Inbox.User": { required: ["id", "sessionID"] },
        "Session.Inbox.Info": {
          anyOf: [{ required: ["id", "type"] }],
        },
        "Session.Inbox.Item": {
          anyOf: [
            { properties: { type: { enum: ["user"] } } },
            { properties: { type: { enum: ["synthetic"] } } },
          ],
        },
        "Job.Subagent": {
          required: ["kind", "id", "sessionID", "status", "childSessionID"],
        },
        "Job.Shell": {
          required: ["kind", "id", "sessionID", "status", "shellID"],
        },
        "Session.Message.Assistant": {
          required: ["id", "type", "content"],
          properties: propsOf(["model", "finish", "cost", "tokens", "error"]),
        },
        "Session.Message.Assistant.Text": { required: ["type", "text"] },
        "Session.Message.Assistant.Reasoning": { required: ["type", "text"] },
        "Session.Message.Assistant.Tool": {
          required: ["type", "id", "name", "state"],
        },
        "Session.Message.ToolState.Streaming": {
          required: ["status", "input"],
        },
        "Session.Message.ToolState.Running": {
          required: ["status", "input", "metadata"],
        },
        "Session.Message.ToolState.Completed": {
          required: ["status", "input", "content"],
          properties: {
            content: {
              items: {
                anyOf: [
                  { $ref: "#/components/schemas/Tool.TextContent" },
                  { $ref: "#/components/schemas/Tool.FileContent" },
                ],
              },
            },
          },
        },
        "Session.Message.ToolState.Error": {
          required: ["status", "input", "error"],
        },
        "Session.StructuredError": {
          required: ["type", "message"],
          properties: propsOf(["status", "retryAfterMs"]),
        },
        "Tool.TextContent": {
          properties: { type: { enum: ["text"] }, text: {} },
          required: ["type", "text"],
        },
        "Tool.FileContent": {
          properties: { type: { enum: ["file"] }, uri: {}, mime: {} },
          required: ["type", "uri", "mime"],
        },
        "Form.Info": { required: ["id", "sessionID"] },
        "UsageLimits.Info": { properties: { go: {} } },
        "UsageLimits.Go": { required: ["rolling", "weekly", "monthly"] },
        "UsageLimits.Meter": {
          properties: propsOf(["percent", "limited", "resetsAt"]),
        },
        "TokenUsage.Info": {
          required: ["input", "output", "reasoning", "cache"],
          properties: { cache: { required: ["read", "write"] } },
        },
        ...eventSchemas,
      },
    },
  };
}

void describe("Schema and handshake compatibility validators", () => {
  void it("accepts irrelevant upstream drift and rejects broken dependencies or new terminal states for Codex", () => {
    assert.doesNotThrow(() =>
      assertCodexSchemasCompatible(buildSyntheticCodexSchemas()),
    );

    const missingInterrupt = buildSyntheticCodexSchemas();
    missingInterrupt["ClientRequest.json"] = {
      oneOf: (missingInterrupt["ClientRequest.json"]!.oneOf ?? []).filter(
        (branch) => {
          const method = branch.properties?.method as
            | { readonly enum?: readonly string[] }
            | undefined;
          return !method?.enum?.includes("turn/interrupt");
        },
      ),
    };
    assert.throws(
      () => assertCodexSchemasCompatible(missingInterrupt),
      /turn\/interrupt/u,
    );

    const unknownStatus = buildSyntheticCodexSchemas();
    unknownStatus["v2/TurnCompletedNotification.json"] = {
      required: ["threadId", "turn"],
      definitions: {
        Turn: {
          required: ["id", "status"],
          properties: {
            id: {},
            status: {},
            items: {},
            itemsView: {},
            error: {},
          },
        },
        TurnItemsView: { enum: ["notLoaded"] },
        TurnStatus: {
          enum: ["completed", "interrupted", "failed", "inProgress", "paused"],
        },
      },
    };
    assert.throws(
      () => assertCodexSchemasCompatible(unknownStatus),
      /paused.*review/iu,
    );
  });

  void it("accepts reordered enums, removed unused endpoints, and renamed _1 schemas for OpenCode while rejecting real breaks", () => {
    assert.doesNotThrow(() =>
      assertOpenCodeOpenApiCompatible(buildSyntheticOpenCodeDoc()),
    );

    const missingPromptText = buildSyntheticOpenCodeDoc();
    missingPromptText.paths["/api/session/{sessionID}/prompt"] = {
      post: {
        requestBody: {
          content: { "application/json": { schema: { properties: {} } } },
        },
        responses: {
          "200": {
            content: {
              "application/json": { schema: { properties: { data: {} } } },
            },
          },
        },
      },
    };
    assert.throws(
      () => assertOpenCodeOpenApiCompatible(missingPromptText),
      /text/u,
    );

    const unknownOutcome = buildSyntheticOpenCodeDoc();
    unknownOutcome.components.schemas["Session.Info"] = {
      properties: {
        id: {},
        parentID: {},
        model: {},
        location: {},
        outcome: { enum: ["succeeded", "failed", "interrupted", "cancelled"] },
      },
    };
    assert.throws(
      () => assertOpenCodeOpenApiCompatible(unknownOutcome),
      /cancelled.*review/iu,
    );
  });

  void it("accepts ACP initialize without fork/list/close and rejects unsupported protocolVersion or missing restore capabilities", () => {
    assert.doesNotThrow(() =>
      assertAcpInitializeCompatible(
        {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: {},
          },
          agentInfo: { name: "mock-acp", version: "1.99.0" },
        },
        "1.99.0",
      ),
    );
    assert.throws(
      () => assertAcpInitializeCompatible({ protocolVersion: 2 }),
      /protocolVersion/u,
    );
    assert.throws(
      () =>
        assertAcpInitializeCompatible({
          protocolVersion: 1,
          agentCapabilities: { loadSession: false, sessionCapabilities: {} },
        }),
      /session\/resume or loadSession/u,
    );
  });
});
