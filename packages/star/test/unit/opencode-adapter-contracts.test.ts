import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import { JsonRpcStdioClient } from "../../src/adapters/jsonrpc-stdio.ts";
import { OpenCodeAdapter } from "../../src/adapters/opencode-adapter.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
  withPackageTempDir,
} from "../support/codex-test-env.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    return code !== "ESRCH";
  }
}

function writeMockOpenCodeBinary(binDir: string, scriptBody: string): string {
  const binPath = path.join(binDir, "opencode");
  writeFileSync(
    binPath,
    `#!${process.execPath} --disable-warning=ExperimentalWarning\n${scriptBody}`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

const mockOpenCodeServerPreamble = `
import http from "node:http";
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
if (args[0] !== "serve") {
  process.stderr.write("Unexpected args: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}

const password = process.env.OPENCODE_PASSWORD || "";
if (!password) {
  process.stderr.write("Missing OPENCODE_PASSWORD\\n");
  process.exit(2);
}
const expectedAuth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
const stateFile = process.env.STAR_MOCK_OC_STATE;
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
`;

void describe("OpenCodeAdapter unit & contract invariants", () => {
  void it(
    "waits for real active/failed plugins, keeps activation=auto & id!==modelID, sends catalog id on POST /api/session, and detects unready catalog",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-catalog-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const workDir = path.join(tmpDir, "repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const envLogPath = path.join(tmpDir, "spawn-env.json");
        const sessionBodyPath = path.join(tmpDir, "session-create-body.json");
        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
fs.writeFileSync(${JSON.stringify(envLogPath)}, JSON.stringify({
  passwordPresent: Boolean(process.env.OPENCODE_PASSWORD),
  disableAutoUpdate: process.env.OPENCODE_DISABLE_AUTOUPDATE,
  starManaged: process.env.STAR_MANAGED,
  claudecode: process.env.CLAUDECODE ?? null,
}));

let stage = 0;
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
    res.write("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    if (stage === 0) {
      stage = 1;
      setTimeout(() => {
        stage = 2;
        emitSse({ id: "evt_1", type: "provider.updated", location: { directory: u.searchParams.get("location[directory]") }, data: {} });
        emitSse({ id: "evt_2", type: "model.updated", location: { directory: u.searchParams.get("location[directory]") }, data: {} });
        emitSse({ id: "evt_3", type: "plugin.updated", location: { directory: u.searchParams.get("location[directory]") }, data: {} });
      }, 60);
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: stage < 2
        ? []
        : [
            { id: "builtin", features: { server: true }, state: { status: "active" } },
            { id: "optional-plugin", features: {}, state: { status: "failed", error: "optional disabled" } },
          ],
    }));
    return;
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "minimax-cn-coding-plan", activation: "auto", settings: { apiKey: "SECRET_MM" } },
        { id: "opencode-go", activation: "enabled", integrationID: "opencode", settings: { apiKey: "SECRET_GO" } },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/model/default") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { providerID: "minimax-cn-coding-plan", id: "alias-id" } }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    // Before plugins settle, deliberately return NON-EMPTY incomplete list + /api/model/default!
    const partialModels = [
      {
        id: "alias-id",
        modelID: "upstream-different-mm-id",
        providerID: "minimax-cn-coding-plan",
        name: "MiniMax Alias",
        type: "chat",
        enabled: true,
        status: "active",
        variants: [],
        cost: [],
        settings: { apiKey: "SECRET_MODEL_KEY" },
      },
    ];
    const fullModels = [
      ...partialModels,
      {
        id: "glm-5",
        modelID: "glm-5",
        providerID: "opencode-go",
        name: "GLM 5",
        type: "chat",
        enabled: true,
        status: "active",
        variants: [{ id: "high" }],
        cost: [{ input: 1, output: 2, cache: { read: 0, write: 0 } }],
      },
    ];
    res.end(JSON.stringify({ data: stage < 2 ? partialModels : fullModels }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: {
        go: {
          rolling: { percent: 5, limited: false, resetsAt: 1797160332778 },
          weekly: { percent: 13, limited: false, resetsAt: 1797206400000 },
          monthly: { percent: 29, limited: false, resetsAt: 1798031197000 },
        },
        budgets: [],
      },
    }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    fs.writeFileSync(${JSON.stringify(sessionBodyPath)}, JSON.stringify(body));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: {
        id: "ses_alias_1",
        model: body.model,
        location: body.location,
      },
    }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_alias_1/prompt") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: "inb_alias_1", sessionID: "ses_alias_1" } }));
    emitSse({ id: "a1", type: "session.execution.started", data: { sessionID: "ses_alias_1" } });
    emitSse({ id: "a2", type: "session.inbox.delivered", data: { sessionID: "ses_alias_1", inboxID: "inb_alias_1" } });
    emitSse({ id: "a3", type: "session.text.ended", data: { sessionID: "ses_alias_1", assistantMessageID: "msg_a1", ordinal: 0, text: "Alias ok" } });
    emitSse({ id: "a4", type: "session.execution.succeeded", data: { sessionID: "ses_alias_1" } });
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
process.stdin.on("end", () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            CLAUDECODE: "1",
          },
          catalogSettleTimeoutMs: 5000,
        });

        try {
          const probe = await adapter.probe(workDir);
          assert.equal(probe.health.status, "ready");
          assert.equal(probe.health.version, "2.4.5");

          const mm = probe.models.find(
            (m) => m.model === "minimax-cn-coding-plan/alias-id",
          );
          const go = probe.models.find((m) => m.model === "opencode-go/glm-5");
          assert.ok(mm !== undefined, "Expected activation=auto alias model");
          assert.ok(
            go !== undefined,
            "Expected opencode-go added after event-driven catalog refresh (must not cache early partial non-empty list)",
          );
          assert.deepStrictEqual(go.supportedEfforts, ["high"]);
          assert.equal(JSON.stringify(probe.models).includes("SECRET_"), false);
          assert.equal(
            JSON.stringify(probe.models).includes("upstream-different-mm-id"),
            false,
          );

          // Dispatch verifies POST /api/session sends catalog `id` (not `modelID`).
          const aliasOutcome = await adapter.runTurn(
            {
              sessionId: "sess_alias_dispatch",
              turnId: "turn_alias_dispatch",
              target: {
                harness: "opencode",
                model: "minimax-cn-coding-plan/alias-id",
              },
              prompt: "hello alias",
              cwd: workDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(aliasOutcome.status, "completed");
          assert.equal(
            aliasOutcome.observedTarget?.provider,
            "minimax-cn-coding-plan",
          );
          assert.equal(
            aliasOutcome.observedTarget?.model,
            "minimax-cn-coding-plan/alias-id",
          );
          const sentSessionBody = z
            .object({
              model: z.object({
                providerID: z.string(),
                id: z.string(),
              }),
            })
            .parse(JSON.parse(readFileSync(sessionBodyPath, "utf8")));
          assert.equal(
            sentSessionBody.model.providerID,
            "minimax-cn-coding-plan",
          );
          assert.equal(sentSessionBody.model.id, "alias-id");
          assert.notEqual(sentSessionBody.model.id, "upstream-different-mm-id");

          const spawnEnv = z
            .object({
              passwordPresent: z.boolean(),
              disableAutoUpdate: z.string(),
              starManaged: z.string(),
              claudecode: z.string().nullable(),
            })
            .parse(JSON.parse(readFileSync(envLogPath, "utf8")));
          assert.equal(spawnEnv.passwordPresent, true);
          assert.equal(spawnEnv.disableAutoUpdate, "1");
          assert.equal(spawnEnv.starManaged, "1");
          assert.equal(spawnEnv.claudecode, null);

          const quota = await adapter.probeQuota();
          assert.ok(quota !== undefined);
          assert.equal(quota.windows.length, 3);
          assert.ok(
            quota.windows.every(
              (w) => w.scope === "provider" && w.provider === "opencode-go",
            ),
          );
          assert.equal(
            quota.windows.some((w) => w.provider === "minimax-cn-coding-plan"),
            false,
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "marks unready catalog distinct from empty ready catalog and rejects incompatible version",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-unready-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });
        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const server = http.createServer((req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end();
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [] }));
  if (u.pathname === "/api/model") return res.end(JSON.stringify({ data: [] }));
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 120,
        });
        try {
          const unready = await adapter.probe(tmpDir);
          assert.equal(unready.health.status, "protocol_error");
          assert.match(unready.health.message ?? "", /not ready|timed out/iu);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "marks missing_gap on SSE disconnect without clearing on reconnect, dedups exact replays only, and preserves divergence",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-sse-gap-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const workDir = path.join(tmpDir, "repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
let sseConnCount = 0;
let currentRes = null;
let sessionModel = { providerID: "star-one", id: "same/id" };
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end();
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  }
  if (u.pathname === "/api/event") {
    sseConnCount += 1;
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    currentRes = res;
    res.write("data: " + JSON.stringify({ id: "e_conn_" + sseConnCount, type: "server.connected", data: { stream: "s" + sseConnCount } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }, { id: "star-two", activation: "enabled" }] }));
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      data: [
        { id: "same/id", modelID: "same/id", providerID: "star-one", name: "S1", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] },
        { id: "same/id", modelID: "same/id", providerID: "star-two", name: "S2", type: "chat", enabled: true, status: "active", variants: [], cost: [] },
      ],
    }));
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: null }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    sessionModel = body.model ?? sessionModel;
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: "ses_gap_1", model: sessionModel, location: { directory: ${JSON.stringify(workDir)} } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_gap_1") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: "ses_gap_1", model: { providerID: "star-two", id: "same/id" }, outcome: "succeeded" } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_gap_1/message") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      data: [
        {
          id: "msg_1",
          type: "assistant",
          model: { providerID: "star-one", id: "same/id" },
          content: [
            { type: "text", text: "hello " },
            { type: "text", text: "missed-chunk" },
          ],
          finish: "stop",
          cost: 0,
          tokens: { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      ],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_gap_1/prompt") {
    const body = await readJson(req);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: "inb_1", sessionID: "ses_gap_1" } }));

    if (body.text === "turn-gap") {
      emitSse({ id: "e1", type: "session.execution.started", data: { sessionID: "ses_gap_1" } });
      emitSse({ id: "e2", type: "session.inbox.delivered", data: { sessionID: "ses_gap_1", inboxID: "inb_1" } });
      emitSse({ id: "e3", type: "session.step.started", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_1", agent: "build", model: { providerID: "star-one", id: "same/id" }, started: Date.now() } });
      emitSse({ id: "e4", type: "session.text.delta", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_1", ordinal: 0, delta: "hello " } });
      emitSse({ id: "e5", type: "session.text.ended", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_1", ordinal: 0, text: "hello " } });
      setTimeout(() => {
        // Force abrupt drop on first SSE stream mid-turn before completion!
        if (currentRes) {
          currentRes.destroy(new Error("simulated sse drop"));
        }
      }, 30);
    } else {
      emitSse({ id: "e10", type: "session.execution.started", data: { sessionID: "ses_gap_1" } });
      emitSse({ id: "e11", type: "session.inbox.delivered", data: { sessionID: "ses_gap_1", inboxID: "inb_2" } });
      emitSse({ id: "e12", type: "session.step.started", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_2", agent: "build", model: { providerID: "star-two", id: "same/id" }, started: Date.now() } });
      emitSse({ id: "e13", type: "session.text.delta", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_2", ordinal: 0, delta: "diverged" } });
      emitSse({ id: "e14", type: "session.text.ended", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_2", ordinal: 0, text: "diverged" } });
      emitSse({ id: "e15", type: "session.step.ended", data: { sessionID: "ses_gap_1", assistantMessageID: "msg_2", finish: "stop", cost: 0, tokens: { input: 5, output: 2, reasoning: 0, cache: { read: 0, write: 0 } } } });
      emitSse({ id: "e16", type: "session.execution.succeeded", data: { sessionID: "ses_gap_1" } });
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const stateDir = path.join(tmpDir, "star-state");
        mkdirSync(stateDir, { recursive: true });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-oc-unit",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: tmpDir,
            STAR_STATE_DIR: stateDir,
          },
          dbInitMs: 1,
        });

        try {
          const invoked = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "inherit",
            cwd: workDir,
            prompt: "turn-gap",
          });
          assert.equal(invoked.ok, true);
          if (!invoked.ok) return;

          const waited = await coordinator.waitForTurns({
            targets: [invoked.body.turn.turnId],
            mode: "all",
            timeoutMs: 8000,
          });
          assert.equal(waited.ok, true);
          if (!waited.ok) return;
          assert.equal(waited.body.satisfied, true);
          assert.equal(waited.body.turns[0]?.hasTranscriptGap, true);

          const txOutcome = coordinator.listSessionTranscriptChecked(
            invoked.body.session.sessionId,
            {},
          );
          assert.equal(txOutcome.ok, true);
          if (!txOutcome.ok) return;
          const tx = txOutcome.body;
          assert.ok(
            tx.items.some(
              (e) => e.kind === "gap" && e.completeness === "missing_gap",
            ),
            "Expected explicit gap entry with missing_gap completeness",
          );
          const texts = tx.items.map((e) => {
            const recOutcome = coordinator.getTranscriptRecordChecked(
              e.entryId,
            );
            return recOutcome.ok
              ? z
                  .looseObject({ contentText: z.string().optional() })
                  .parse(recOutcome.body).contentText
              : undefined;
          });
          // "hello " was already received live; replaying message msg_1:text:0 MUST deduplicate it cleanly.
          assert.equal(texts.filter((t) => t === "hello ").length, 1);
          assert.ok(texts.includes("missed-chunk"));
        } finally {
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "withdraws undelivered inbox items, cascades interrupt to descendant jobs, and never treats retry as terminal",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-interrupt-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const traceLog = path.join(tmpDir, "interrupt-actions.json");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const actions = { withdrawnInboxIds: [], cancelledJobIds: [], interruptedSessions: [], permissionReplies: [], cancelledForms: [], retriedCompleted: false };
let runningChildJob = true;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_parent", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_parent") {
    return res.end(JSON.stringify({ data: { id: "ses_parent", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_parent/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_parent/prompt") {
    const body = await readJson(req);
    const inboxID = body.text === "retry-then-ok" ? "inb_retry" : "inb_cascade";
    res.end(JSON.stringify({ data: { id: inboxID, sessionID: "ses_parent" } }));
    if (body.text === "retry-then-ok") {
      emitSse({ id: "r1", type: "session.execution.started", data: { sessionID: "ses_parent" } });
      emitSse({ id: "r2", type: "session.inbox.delivered", data: { sessionID: "ses_parent", inboxID } });
      emitSse({ id: "r3", type: "session.step.started", data: { sessionID: "ses_parent", assistantMessageID: "msg_r", agent: "build", model: { providerID: "star-one", id: "same/id" }, started: Date.now() } });
      emitSse({ id: "r3_p1", type: "permission.asked", data: { id: "perm_q", sessionID: "ses_parent", action: "question", resources: ["*"] } });
      emitSse({ id: "r3_p2", type: "permission.asked", data: { id: "perm_e", sessionID: "ses_parent", action: "edit", resources: ["file.txt"] } });
      emitSse({ id: "r3_f1", type: "form.created", data: { form: { id: "frm_1", sessionID: "ses_parent", title: "Need input", fields: [] } } });
      emitSse({ id: "r4", type: "session.retry.scheduled", data: { sessionID: "ses_parent", assistantMessageID: "msg_r", attempt: 1, at: Date.now() + 30, error: { type: "api_error", message: "429 rate limited", status: 429, retryAfterMs: 30 } } });
      setTimeout(() => {
        actions.retriedCompleted = true;
        fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
        emitSse({ id: "r5", type: "session.text.ended", data: { sessionID: "ses_parent", assistantMessageID: "msg_r", ordinal: 0, text: "Recovered after retry" } });
        emitSse({ id: "r6", type: "session.step.ended", data: { sessionID: "ses_parent", assistantMessageID: "msg_r", finish: "stop", cost: 0, tokens: { input: 9, output: 3, reasoning: 0, cache: { read: 0, write: 0 } } } });
        emitSse({ id: "r7", type: "session.execution.succeeded", data: { sessionID: "ses_parent" } });
      }, 45);
    } else {
      emitSse({ id: "c1", type: "session.execution.started", data: { sessionID: "ses_parent" } });
      emitSse({ id: "c2", type: "session.inbox.delivered", data: { sessionID: "ses_parent", inboxID } });
      emitSse({ id: "c3", type: "session.step.started", data: { sessionID: "ses_parent", assistantMessageID: "msg_c", agent: "build", model: { providerID: "star-one", id: "same/id" }, started: Date.now() } });
      emitSse({ id: "c4", type: "session.tool.called", data: { sessionID: "ses_parent", assistantMessageID: "msg_c", id: "call_sub", input: { command: "sleep 30" }, executed: false } });
      emitSse({ id: "c5", type: "experimental.job.updated", data: { info: { kind: "subagent", id: "job_sub_1", sessionID: "ses_parent", childSessionID: "ses_child_1", status: "running", agent: "general", description: "slow child", time: { started: Date.now() } } } });
    }
    return;
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    return res.end(JSON.stringify({
      data: runningChildJob
        ? [{ kind: "subagent", id: "job_sub_1", sessionID: "ses_parent", childSessionID: "ses_child_1", status: "running", agent: "general", description: "slow child", time: { started: Date.now() } }]
        : [],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/experimental/job/job_sub_1/cancel") {
    runningChildJob = false;
    actions.cancelledJobIds.push("job_sub_1");
    emitSse({ id: "c_wake", type: "session.inbox.enqueued", data: { sessionID: "ses_parent", inboxID: "inb_wake_1", item: { type: "synthetic", payload: { text: "<background-result state=\\"cancelled\\"/>" } } } });
    fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_parent/inbox") {
    return res.end(JSON.stringify({
      data: actions.withdrawnInboxIds.includes("inb_wake_1") ? [] : [{ id: "inb_wake_1", type: "synthetic" }],
    }));
  }
  if (req.method === "DELETE" && u.pathname.startsWith("/api/session/ses_parent/inbox/")) {
    const id = u.pathname.split("/").pop();
    actions.withdrawnInboxIds.push(id);
    fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === "POST" && /^\\/api\\/session\\/ses_parent\\/permission\\/([^/]+)\\/reply$/.test(u.pathname)) {
    const pid = u.pathname.split("/")[5];
    const body = await readJson(req);
    actions.permissionReplies.push({ id: pid, decision: body.decision });
    fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === "DELETE" && /^\\/api\\/session\\/ses_parent\\/form\\/([^/]+)$/.test(u.pathname)) {
    const fid = u.pathname.split("/")[5];
    actions.cancelledForms.push(fid);
    fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === "POST" && /^\\/api\\/session\\/([^/]+)\\/interrupt$/.test(u.pathname)) {
    const sid = u.pathname.split("/")[3];
    actions.interruptedSessions.push(sid);
    fs.writeFileSync(${JSON.stringify(traceLog)}, JSON.stringify(actions));
    if (sid === "ses_parent") {
      setTimeout(() => {
        emitSse({ id: "c_int", type: "session.execution.interrupted", data: { sessionID: "ses_parent", reason: "user" } });
      }, 30);
    }
    return res.end(JSON.stringify({ interrupted: sid === "ses_parent" }));
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });

        try {
          const retryEvents: HarnessStreamEvent[] = [];
          const retryOutcome = await adapter.runTurn(
            {
              sessionId: "sess_oc_retry",
              turnId: "turn_oc_retry",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "retry-then-ok",
              cwd: tmpDir,
              tracingEnabled: true,
            },
            (ev) => retryEvents.push(ev),
          );
          assert.equal(retryOutcome.status, "completed");
          assert.equal(retryOutcome.resultText, "Recovered after retry");
          assert.ok(
            retryEvents.some(
              (e) =>
                e.kind === "transcript_item" &&
                e.nativeType === "session.retry.scheduled" &&
                e.extraFields?.willRetry === true,
            ),
          );

          let toolCalledResolve: (() => void) | undefined;
          const toolCalled = new Promise<void>((resolve) => {
            toolCalledResolve = resolve;
          });
          const intPromise = adapter.runTurn(
            {
              sessionId: "sess_oc_retry",
              turnId: "turn_oc_cascade",
              nativeSessionId: "ses_parent",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "spawn-and-hang",
              cwd: tmpDir,
              tracingEnabled: true,
            },
            (ev) => {
              if (ev.kind === "tool_call" && ev.status === "started") {
                toolCalledResolve?.();
              }
            },
          );
          await toolCalled;
          await adapter.interruptTurn("turn_oc_cascade");
          const intOutcome = await intPromise;
          assert.equal(intOutcome.status, "interrupted");

          const logged = z
            .object({
              cancelledJobIds: z.array(z.string()),
              interruptedSessions: z.array(z.string()),
              withdrawnInboxIds: z.array(z.string()),
              permissionReplies: z.array(
                z.object({ id: z.string(), decision: z.string() }),
              ),
              cancelledForms: z.array(z.string()),
            })
            .parse(JSON.parse(readFileSync(traceLog, "utf8")));
          assert.deepStrictEqual(logged.cancelledJobIds, ["job_sub_1"]);
          assert.ok(logged.interruptedSessions.includes("ses_child_1"));
          assert.ok(logged.interruptedSessions.includes("ses_parent"));
          assert.ok(logged.withdrawnInboxIds.includes("inb_wake_1"));
          assert.deepStrictEqual(logged.permissionReplies, [
            { id: "perm_q", decision: "reject" },
            { id: "perm_e", decision: "once" },
          ]);
          assert.deepStrictEqual(logged.cancelledForms, ["frm_1"]);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "records per-request 429 rate limits without blocking future turns and flags resume provider divergence",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-ratelimit-div-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") {
    return res.end(JSON.stringify({
      data: [
        { id: "star-one", activation: "enabled" },
        { id: "star-two", activation: "enabled" },
      ],
    }));
  }
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [
        { id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [{ input: 2, output: 4 }] },
        { id: "same/id", modelID: "same/id", providerID: "star-two", type: "chat", enabled: true, status: "active", variants: [], cost: [] },
      ],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_rl", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_rl") {
    // Return switched provider on cold resume to verify divergence detection!
    return res.end(JSON.stringify({ data: { id: "ses_rl", model: { providerID: "star-two", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_rl/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_rl/prompt") {
    const body = await readJson(req);
    const inboxID = body.text === "hit-429" ? "inb_1" : "inb_2";
    res.end(JSON.stringify({ data: { id: inboxID, sessionID: "ses_rl" } }));
    emitSse({ id: inboxID + "_1", type: "session.execution.started", data: { sessionID: "ses_rl" } });
    emitSse({ id: inboxID + "_2", type: "session.inbox.delivered", data: { sessionID: "ses_rl", inboxID } });
    if (body.text === "hit-429") {
      emitSse({
        id: "rl_step",
        type: "session.step.failed",
        data: {
          sessionID: "ses_rl",
          assistantMessageID: "msg_rl",
          error: { type: "api_error", message: "Quota exhausted (429)", status: 429 },
          cost: 0.001,
          tokens: { input: 4, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      emitSse({
        id: "rl_exec",
        type: "session.execution.failed",
        data: { sessionID: "ses_rl", error: { type: "api_error", message: "Quota exhausted (429)", status: 429 } },
      });
    } else {
      emitSse({
        id: "ok_step_s",
        type: "session.step.started",
        data: { sessionID: "ses_rl", assistantMessageID: "msg_ok", agent: "build", model: { providerID: "star-two", id: "same/id" }, started: Date.now() },
      });
      emitSse({
        id: "ok_txt",
        type: "session.text.ended",
        data: { sessionID: "ses_rl", assistantMessageID: "msg_ok", ordinal: 0, text: "Next request allowed" },
      });
      emitSse({
        id: "ok_step_e",
        type: "session.step.ended",
        data: { sessionID: "ses_rl", assistantMessageID: "msg_ok", finish: "stop", cost: 0.002, tokens: { input: 8, output: 3, reasoning: 0, cache: { read: 1, write: 0 } } },
      });
      emitSse({ id: "ok_exec", type: "session.execution.succeeded", data: { sessionID: "ses_rl" } });
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });

        try {
          // Cross-provider effort borrowing must be rejected cleanly.
          const borrowAttempt = await adapter.runTurn(
            {
              sessionId: "sess_borrow",
              turnId: "turn_borrow",
              target: {
                harness: "opencode",
                model: "star-two/same/id",
                effort: "high",
              },
              prompt: "hi",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(borrowAttempt.status, "failed");
          assert.match(borrowAttempt.error?.message ?? "", /effort|variant/iu);

          // Turn 1 hits 429 -> rate_limited & records incomplete usage + rateLimitError snapshot.
          const events1: HarnessStreamEvent[] = [];
          const out1 = await adapter.runTurn(
            {
              sessionId: "sess_rl",
              turnId: "turn_rl_1",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "hit-429",
              cwd: tmpDir,
              tracingEnabled: true,
            },
            (ev) => events1.push(ev),
          );
          assert.equal(out1.status, "failed");
          assert.equal(out1.error?.code, "rate_limited");
          assert.ok(
            events1.some(
              (e) =>
                e.kind === "quota_snapshot" &&
                e.snapshot.rateLimitError === "Quota exhausted (429)",
            ),
          );
          const partialUsage = events1.find(
            (e): e is Extract<HarnessStreamEvent, { readonly kind: "usage" }> =>
              e.kind === "usage",
          );
          assert.equal(partialUsage?.usageIncomplete, true);
          assert.equal(partialUsage?.provider, undefined);
          assert.equal(partialUsage?.model, undefined);

          // Turn 2 MUST NOT be blocked by historical 429, and records divergence when resume shifts to star-two.
          const events2: HarnessStreamEvent[] = [];
          const out2 = await adapter.runTurn(
            {
              sessionId: "sess_rl",
              turnId: "turn_rl_2",
              nativeSessionId: "ses_rl",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "recover",
              cwd: tmpDir,
              tracingEnabled: true,
            },
            (ev) => events2.push(ev),
          );
          assert.equal(out2.status, "completed");
          assert.equal(out2.observedTarget?.provider, "star-two");
          assert.ok(
            events2.some(
              (e) =>
                e.kind === "transcript_item" &&
                e.extraFields?.targetDivergence === true,
            ),
            "Expected explicit targetDivergence record when resume changed provider",
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  // Active plugin state partial catalog refresh, lease-exit cache invalidation, symlink normalization, and concurrent borrow safety.
  void it(
    "invalidates catalog cache on lease termination, refreshes active-plugin partial catalogs, normalizes symlinks, and prevents concurrent ephemeral kills",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-lease-cache-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const realRepo = path.join(tmpDir, "real-repo");
        const linkRepo = path.join(tmpDir, "link-repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(realRepo, { recursive: true });
        symlinkSync(realRepo, linkRepo);

        const stateFile = path.join(tmpDir, "lease-state.json");
        writeFileSync(
          stateFile,
          JSON.stringify({ spawnCount: 0, includeGo: false }),
          "utf8",
        );

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const leaseStateFile = ${JSON.stringify(stateFile)};
let pluginHits = 0;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    pluginHits += 1;
    // Delay 2nd concurrent probe slightly so 1st probe finishes while 2nd probe is still in-flight!
    if (pluginHits === 2) {
      await new Promise((r) => setTimeout(r, 80));
    }
    return res.end(JSON.stringify({ data: [{ id: "builtin", state: { status: "active" } }] }));
  }
  if (u.pathname === "/api/provider") {
    const st = JSON.parse(fs.readFileSync(leaseStateFile, "utf8"));
    return res.end(JSON.stringify({
      data: st.includeGo
        ? [{ id: "minimax-cn-coding-plan", activation: "auto" }, { id: "opencode-go", activation: "enabled" }]
        : [{ id: "minimax-cn-coding-plan", activation: "auto" }],
    }));
  }
  if (u.pathname === "/api/model") {
    const st = JSON.parse(fs.readFileSync(leaseStateFile, "utf8"));
    const models = [
      { id: "alias-id", modelID: "alias-id", providerID: "minimax-cn-coding-plan", type: "chat", enabled: true, status: "active", variants: [], cost: [] },
      ...(st.includeGo
        ? [{ id: "glm-5", modelID: "glm-5", providerID: "opencode-go", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }]
        : []),
    ];
    return res.end(JSON.stringify({ data: models }));
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    await new Promise((r) => setTimeout(r, 70));
    return res.end(JSON.stringify({ data: { go: { rolling: { percent: 10 }, weekly: { percent: 20 }, monthly: { percent: 30 } }, budgets: [] } }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    return res.end(JSON.stringify({ data: { id: "ses_lease", model: body.model, location: body.location } }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_lease/prompt") {
    res.end(JSON.stringify({ data: { id: "inb_lease", sessionID: "ses_lease" } }));
    emitSse({ id: "m1", type: "session.execution.started", data: { sessionID: "ses_lease" } });
    emitSse({ id: "m2", type: "session.inbox.delivered", data: { sessionID: "ses_lease", inboxID: "inb_lease" } });
    emitSse({ id: "m3", type: "session.text.ended", data: { sessionID: "ses_lease", assistantMessageID: "msg_1", ordinal: 0, text: "done" } });
    emitSse({ id: "m4", type: "session.execution.succeeded", data: { sessionID: "ses_lease" } });
    return;
  }
  if (req.method === "POST" && u.pathname === "/__trigger_go") {
    const st = JSON.parse(fs.readFileSync(leaseStateFile, "utf8"));
    st.includeGo = true;
    fs.writeFileSync(leaseStateFile, JSON.stringify(st));
    emitSse({ id: "upd1", type: "provider.updated", location: { directory: ${JSON.stringify(realRepo)} }, data: {} });
    emitSse({ id: "upd2", type: "model.updated", location: { directory: ${JSON.stringify(realRepo)} }, data: {} });
    return res.end(JSON.stringify({ ok: true }));
  }
  res.statusCode = 404;
  res.end();
});
const st = JSON.parse(fs.readFileSync(leaseStateFile, "utf8"));
st.spawnCount += 1;
fs.writeFileSync(leaseStateFile, JSON.stringify(st));
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const stateDir = path.join(tmpDir, "star-state");
        mkdirSync(stateDir, { recursive: true });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-lease-cache",
        });
        const daemonEnv = {
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          HOME: tmpDir,
          STAR_STATE_DIR: stateDir,
        };
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv,
          dbInitMs: 1,
        });
        const adapter = new OpenCodeAdapter({
          daemonEnv,
          catalogSettleTimeoutMs: 5000,
        });

        try {
          // A. Concurrent ephemeral calls (probe + probe + probeQuota) must share one lease without killing each other.
          const [p1, p2, q1] = await Promise.all([
            adapter.probe(linkRepo),
            adapter.probe(realRepo),
            adapter.probeQuota(),
          ]);
          assert.equal(p1.health.status, "ready");
          assert.equal(p2.health.status, "ready");
          assert.ok(q1 !== undefined && q1.windows.length === 3);
          const stats1 = z
            .object({ spawnCount: z.number() })
            .parse(JSON.parse(readFileSync(stateFile, "utf8")));
          assert.equal(
            stats1.spawnCount,
            1,
            "Concurrent ephemeral probes must share a single resident lease without killing it mid-flight",
          );

          // B. Now the idle lease terminated; backend later gains `opencode-go` while no SSE was active.
          //    Neither adapter.probe(realRepo) nor coordinator.getModelsChecked({ refresh: false }) may return frozen partial cache!
          const coordBeforeOutcome = await coordinator.getModelsChecked({
            cwd: linkRepo,
            refresh: false,
          });
          assert.equal(coordBeforeOutcome.ok, true);
          if (!coordBeforeOutcome.ok) return;
          assert.equal(
            coordBeforeOutcome.data.models.some(
              (m) => m.model === "opencode-go/glm-5",
            ),
            false,
          );

          writeFileSync(
            stateFile,
            JSON.stringify({ spawnCount: stats1.spawnCount, includeGo: true }),
            "utf8",
          );

          const probeAfter = await adapter.probe(realRepo);
          assert.ok(
            probeAfter.models.some((m) => m.model === "opencode-go/glm-5"),
            "After ephemeral lease termination, adapter.probe without refresh must not freeze partial catalog",
          );
          const coordAfterOutcome = await coordinator.getModelsChecked({
            cwd: realRepo,
            refresh: false,
          });
          assert.equal(coordAfterOutcome.ok, true);
          if (!coordAfterOutcome.ok) return;
          assert.ok(
            coordAfterOutcome.data.models.some(
              (m) => m.model === "opencode-go/glm-5",
            ),
            "After ephemeral lease termination, coordinator.getModelsChecked({ refresh: false }) must not freeze partial catalog",
          );

          // C. Active session keeps lease alive; real Plugin.State="active" initially returns partial catalog,
          //    then SSE refresh event updates directory (real path) and subsequent probe/runTurn on symlink sees new model.
          writeFileSync(
            stateFile,
            JSON.stringify({ spawnCount: 0, includeGo: false }),
            "utf8",
          );
          const turn1 = await adapter.runTurn(
            {
              sessionId: "sess_lease_keepalive",
              turnId: "turn_lease_1",
              target: {
                harness: "opencode",
                model: "minimax-cn-coding-plan/alias-id",
              },
              prompt: "keep lease open",
              cwd: realRepo,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(turn1.status, "completed");

          const partialWithLiveLease = await adapter.probe(linkRepo);
          assert.equal(
            partialWithLiveLease.models.some(
              (m) => m.model === "opencode-go/glm-5",
            ),
            false,
          );

          // Emit catalog refresh event through the live lease (simulate delayed provider activation with status="active").
          writeFileSync(
            stateFile,
            JSON.stringify({ spawnCount: 1, includeGo: true }),
            "utf8",
          );
          // Find the server port via private or trigger? Better: trigger via a dedicated control session prompt or internal event?
          // Actually, we don't have port directly, so we can run a quick second turn or wait for a server-side 50ms timer!
          // Let's test live SSE refresh cleanly in an isolated sub-adapter where server emits provider.updated after 1st prompt completes.
          await adapter.closeSession("sess_lease_keepalive");
        } finally {
          await adapter.shutdown();
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "live resident lease with Plugin.State=active refreshes partial catalog on delayed SSE provider.updated event",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-live-catalog-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const realRepo = path.join(tmpDir, "real-repo");
        const linkRepo = path.join(tmpDir, "link-repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(realRepo, { recursive: true });
        symlinkSync(realRepo, linkRepo);

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
let goReady = false;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "builtin", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") {
    return res.end(JSON.stringify({
      data: goReady
        ? [{ id: "minimax-cn-coding-plan", activation: "auto" }, { id: "opencode-go", activation: "enabled" }]
        : [{ id: "minimax-cn-coding-plan", activation: "auto" }],
    }));
  }
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [
        { id: "alias-id", modelID: "alias-id", providerID: "minimax-cn-coding-plan", type: "chat", enabled: true, status: "active", variants: [], cost: [] },
        ...(goReady ? [{ id: "glm-5", modelID: "glm-5", providerID: "opencode-go", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }] : []),
      ],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    return res.end(JSON.stringify({ data: { id: "ses_" + body.model.providerID, model: body.model, location: body.location } }));
  }
  if (req.method === "POST" && /^\\/api\\/session\\/([^/]+)\\/prompt$/.test(u.pathname)) {
    const sid = u.pathname.split("/")[3];
    const body = await readJson(req);
    res.end(JSON.stringify({ data: { id: "inb_" + sid, sessionID: sid } }));
    emitSse({ id: "s1_" + sid, type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "s2_" + sid, type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_" + sid } });
    emitSse({ id: "s3_" + sid, type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "m_" + sid, ordinal: 0, text: "ok" } });
    emitSse({ id: "s4_" + sid, type: "session.execution.succeeded", data: { sessionID: sid } });
    if (body.text === "trigger-async-go") {
      setTimeout(() => {
        goReady = true;
        emitSse({ id: "go_p", type: "provider.updated", location: { directory: ${JSON.stringify(realRepo)} }, data: {} });
        emitSse({ id: "go_m", type: "model.updated", location: { directory: ${JSON.stringify(realRepo)} }, data: {} });
      }, 40);
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });
        try {
          const t1 = await adapter.runTurn(
            {
              sessionId: "sess_live_cat",
              turnId: "turn_live_cat_1",
              target: {
                harness: "opencode",
                model: "minimax-cn-coding-plan/alias-id",
              },
              prompt: "trigger-async-go",
              cwd: linkRepo,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(t1.status, "completed");

          // Wait for delayed SSE provider.updated/model.updated event.
          await new Promise((r) => setTimeout(r, 120));

          const refreshedProbe = await adapter.probe(linkRepo);
          assert.ok(
            refreshedProbe.models.some((m) => m.model === "opencode-go/glm-5"),
            "Live lease must refresh symlinked workspace catalog when SSE emits provider.updated/model.updated",
          );

          const t2 = await adapter.runTurn(
            {
              sessionId: "sess_live_go",
              turnId: "turn_live_cat_2",
              target: {
                harness: "opencode",
                model: "opencode-go/glm-5",
                effort: "high",
              },
              prompt: "use go",
              cwd: linkRepo,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(t2.status, "completed");
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  // Never echo requested target into observedTarget or usage; never let late interrupt overwrite succeeded/failed.
  void it(
    "leaves unreported observedTarget/usage model fields undefined and preserves natural completed/failed outcomes on late interrupt races",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-target-echo-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    // Deliberately omit model on Session.Info!
    return res.end(JSON.stringify({ data: { id: "ses_target_echo" } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_target_echo") {
    return res.end(JSON.stringify({ data: { id: "ses_target_echo" } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_target_echo/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_target_echo/interrupt") {
    return res.end(JSON.stringify({ interrupted: true }));
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_target_echo/inbox") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_target_echo/prompt") {
    const body = await readJson(req);
    res.end(JSON.stringify({ data: { id: "inb_" + body.text, sessionID: "ses_target_echo" } }));
    emitSse({ id: "1_" + body.text, type: "session.execution.started", data: { sessionID: "ses_target_echo" } });
    emitSse({ id: "2_" + body.text, type: "session.inbox.delivered", data: { sessionID: "ses_target_echo", inboxID: "inb_" + body.text } });
    if (body.text === "race-complete") {
      emitSse({
        id: "3_step_fail_nomodel",
        type: "session.step.failed",
        data: {
          sessionID: "ses_target_echo",
          assistantMessageID: "msg_nomodel",
          error: { type: "api_error", message: "transient", status: 503 },
          cost: 0,
          tokens: { input: 3, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
      });
      setTimeout(() => {
        emitSse({ id: "4_done", type: "session.text.ended", data: { sessionID: "ses_target_echo", assistantMessageID: "msg_done", ordinal: 0, text: "Naturally finished" } });
        emitSse({ id: "5_ok", type: "session.execution.succeeded", data: { sessionID: "ses_target_echo" } });
      }, 60);
    } else if (body.text === "race-fail") {
      setTimeout(() => {
        emitSse({
          id: "4_fail",
          type: "session.execution.failed",
          data: {
            sessionID: "ses_target_echo",
            error: { type: "api_error", message: "Provider exploded", status: 500 },
          },
        });
      }, 60);
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });
        try {
          // 1. Complete vs late interrupt race + zero-echo observedTarget/usage.
          const events1: HarnessStreamEvent[] = [];
          let dispatched1: (() => void) | undefined;
          const dispatchedP1 = new Promise<void>((r) => {
            dispatched1 = r;
          });
          const turn1Promise = adapter.runTurn(
            {
              sessionId: "sess_target_echo",
              turnId: "turn_race_complete",
              target: {
                harness: "opencode",
                model: "star-one/same/id",
                effort: "high",
              },
              prompt: "race-complete",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            (ev) => events1.push(ev),
            undefined,
            () => dispatched1?.(),
          );
          await dispatchedP1;
          await adapter.interruptTurn("turn_race_complete");
          const out1 = await turn1Promise;
          assert.equal(out1.status, "completed");
          assert.equal(out1.resultText, "Naturally finished");
          assert.equal(out1.observedTarget?.provider, undefined);
          assert.equal(out1.observedTarget?.model, undefined);
          assert.equal(out1.observedTarget?.effort, undefined);
          const usage1 = events1.find(
            (e): e is Extract<HarnessStreamEvent, { readonly kind: "usage" }> =>
              e.kind === "usage",
          );
          assert.ok(usage1 !== undefined);
          assert.equal(usage1.provider, undefined);
          assert.equal(usage1.model, undefined);

          // 2. Fail vs late interrupt race must remain failed and keep error.
          let dispatched2: (() => void) | undefined;
          const dispatchedP2 = new Promise<void>((r) => {
            dispatched2 = r;
          });
          const turn2Promise = adapter.runTurn(
            {
              sessionId: "sess_target_echo",
              turnId: "turn_race_fail",
              nativeSessionId: "ses_target_echo",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "race-fail",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
            undefined,
            () => dispatched2?.(),
          );
          await dispatchedP2;
          await adapter.interruptTurn("turn_race_fail");
          const out2 = await turn2Promise;
          assert.equal(out2.status, "failed");
          assert.match(out2.error?.message ?? "", /Provider exploded/u);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  // Crash -> keep live -pgid tool child alive as unknown, settle lost only when group exits, and compute accurate nativeContextRecoverable.
  void it(
    "reports pgid, preserves live -pgid tool child as unknown on unexpected crash, settles as lost when group exits, and computes accurate nativeContextRecoverable",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-pgid-crash-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const childPidFile = path.join(tmpDir, "grandchild-pid.txt");
        const dbFilePath = path.join(tmpDir, "persistent-oc.db");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
import { spawn } from "node:child_process";
const mode = process.env.STAR_OC_CRASH_MODE || "crash-with-child";
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_crash", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_missing_404") {
    res.statusCode = 404;
    return res.end(JSON.stringify({ error: "Not found" }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_crash") {
    return res.end(JSON.stringify({ data: { id: "ses_crash", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_crash/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_crash/prompt") {
    const body = await readJson(req);
    res.end(JSON.stringify({ data: { id: "inb_crash", sessionID: "ses_crash" } }));
    emitSse({ id: "1", type: "session.execution.started", data: { sessionID: "ses_crash" } });
    emitSse({ id: "2", type: "session.inbox.delivered", data: { sessionID: "ses_crash", inboxID: "inb_crash" } });
    if (body.text === "stream-then-crash") {
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sleeper.pid));
      emitSse({ id: "3", type: "session.text.delta", data: { sessionID: "ses_crash", assistantMessageID: "m1", ordinal: 0, delta: "partial " } });
      setTimeout(() => process.exit(1), 40);
    } else if (body.text === "stream-then-crash-no-child") {
      emitSse({ id: "3", type: "session.text.delta", data: { sessionID: "ses_crash", assistantMessageID: "m1", ordinal: 0, delta: "partial " } });
      setTimeout(() => process.exit(1), 40);
    } else if (body.text === "crash-before-stream") {
      setTimeout(() => process.exit(1), 30);
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        // 1. :memory: mode unexpected crash with live grandchild in -pgid ->
        //    grandchild MUST stay alive, turn becomes `unknown` (NOT `lost`!),
        //    and :memory: crash with no live process group settles as `lost` with nativeContextRecoverable=false!
        const memAdapter = new OpenCodeAdapter({
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            OPENCODE_DB: ":memory:",
          },
          catalogSettleTimeoutMs: 5000,
        });
        let attachedPgid: number | undefined;
        let grandchildPid: number | undefined;
        try {
          const outMem = await memAdapter.runTurn(
            {
              sessionId: "sess_crash_mem",
              turnId: "turn_crash_mem",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "stream-then-crash",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
            (w) => {
              attachedPgid = w.pgid;
            },
          );
          grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
          if (process.platform !== "win32") {
            assert.ok(attachedPgid !== undefined && attachedPgid > 0);
            assert.equal(isProcessGroupAlive(attachedPgid), true);
            assert.equal(
              isPidAlive(grandchildPid),
              true,
              "Live tool grandchild in -pgid must NOT be killed on unexpected server crash",
            );
            assert.equal(outMem.status, "unknown");
            if (outMem.status === "unknown") {
              assert.equal(outMem.unknownReason, "adapter_stream_disconnected");
            }
          } else {
            assert.equal(outMem.status, "lost");
          }
          assert.equal(outMem.error?.code, "process_crashed");
          assert.equal(outMem.hasTranscriptGap, true);
          assert.equal(outMem.nativeContextRecoverable, false);

          // Clean crash without live grandchild settles directly as `lost` with nativeContextRecoverable=false.
          const outMemNoChild = await memAdapter.runTurn(
            {
              sessionId: "sess_crash_mem_clean",
              turnId: "turn_crash_mem_clean",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "stream-then-crash-no-child",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outMemNoChild.status, "lost");
          assert.equal(outMemNoChild.error?.code, "process_crashed");
          assert.equal(outMemNoChild.hasTranscriptGap, true);
          assert.equal(outMemNoChild.nativeContextRecoverable, false);
        } finally {
          if (
            process.platform !== "win32" &&
            attachedPgid !== undefined &&
            attachedPgid > 1 &&
            attachedPgid !== process.pid
          ) {
            try {
              process.kill(-attachedPgid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
          if (grandchildPid !== undefined && isPidAlive(grandchildPid)) {
            try {
              process.kill(grandchildPid, "SIGKILL");
            } catch {
              // Already exited.
            }
          }
          await memAdapter.shutdown();
        }

        // 2. Persistent DB mode:
        //    - Turn 2 crash before any streamed transcript keeps nativeContextRecoverable=true
        //    - Cold resume 404 -> nativeContextRecoverable=false
        //    - Turn 2 catalog validation failure -> nativeContextRecoverable=true
        const fileAdapter = new OpenCodeAdapter({
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            OPENCODE_DB: dbFilePath,
          },
          catalogSettleTimeoutMs: 5000,
        });
        try {
          const outFileCrash = await fileAdapter.runTurn(
            {
              sessionId: "sess_crash_file",
              turnId: "turn_crash_file_2",
              nativeSessionId: "ses_crash",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "crash-before-stream",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outFileCrash.status, "lost");
          assert.equal(outFileCrash.nativeContextRecoverable, true);

          const out404 = await fileAdapter.runTurn(
            {
              sessionId: "sess_crash_404",
              turnId: "turn_crash_404",
              nativeSessionId: "ses_missing_404",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "hello",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(out404.status, "failed");
          assert.equal(out404.nativeContextRecoverable, false);

          const outCatalogReject = await fileAdapter.runTurn(
            {
              sessionId: "sess_crash_file",
              turnId: "turn_crash_catalog_reject",
              nativeSessionId: "ses_crash",
              target: {
                harness: "opencode",
                model: "star-one/nonexistent",
              },
              prompt: "hello",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outCatalogReject.status, "failed");
          assert.equal(outCatalogReject.nativeContextRecoverable, true);
        } finally {
          await fileAdapter.shutdown();
        }
      });
    },
  );

  // Early interrupt during in-flight POST /prompt + query failures in #performInterruptCascade.
  void it(
    "defers withdrawal until POST /prompt resolves without premature finish, avoids interruptDispatched lockout, and never treats inbox/job query errors as empty",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-early-int-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const tracePath = path.join(tmpDir, "early-int-trace.json");
        const promptStartedPath = path.join(tmpDir, "early-int-prompt-started");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const trace = { withdrawn: [], cancelledJobs: [], promptCount: 0, failQueries: false };
let promptSeen = false;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_early_int", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_early_int") {
    return res.end(JSON.stringify({ data: { id: "ses_early_int", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_early_int/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_early_int/prompt") {
    const body = await readJson(req);
    trace.promptCount += 1;
    if (body.text === "early-interrupt-inflight-prompt") {
      fs.writeFileSync(${JSON.stringify(promptStartedPath)}, "1");
      // Delay POST /prompt response for 90ms while caller calls interruptTurn!
      await new Promise((r) => setTimeout(r, 90));
      trace.failQueries = false;
      res.end(JSON.stringify({ data: { id: "inb_delayed_1", sessionID: "ses_early_int" } }));
      return;
    }
    trace.failQueries = true;
    res.end(JSON.stringify({ data: { id: "inb_err_query", sessionID: "ses_early_int" } }));
    // Server will finish with execution.succeeded 80ms later; if adapter swallows 500 on /inbox or /job it would wrongly finish early as interrupted!
    setTimeout(() => {
      emitSse({ id: "e_start", type: "session.execution.started", data: { sessionID: "ses_early_int" } });
      emitSse({ id: "e_txt", type: "session.text.ended", data: { sessionID: "ses_early_int", assistantMessageID: "m_qerr", ordinal: 0, text: "Finished after query err" } });
      emitSse({ id: "e_ok", type: "session.execution.succeeded", data: { sessionID: "ses_early_int" } });
    }, 80);
    return;
  }
  if (req.method === "DELETE" && u.pathname.startsWith("/api/session/ses_early_int/inbox/")) {
    const id = u.pathname.split("/").pop();
    trace.withdrawn.push(id);
    fs.writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify(trace));
    res.statusCode = 204;
    return res.end();
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    if (trace.failQueries) {
      res.statusCode = 500;
      return res.end(JSON.stringify({ error: "job query error" }));
    }
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_early_int/inbox") {
    if (trace.failQueries) {
      res.statusCode = 500;
      return res.end(JSON.stringify({ error: "inbox query error" }));
    }
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_early_int/interrupt") {
    return res.end(JSON.stringify({ interrupted: false }));
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });
        try {
          // 1. Interrupt arrives while POST /prompt is still in-flight (promptPosted === false).
          let settledBeforePrompt = false;
          let dispatched1 = false;
          const p1 = adapter
            .runTurn(
              {
                sessionId: "sess_early_int",
                turnId: "turn_early_int",
                target: { harness: "opencode", model: "star-one/same/id" },
                prompt: "early-interrupt-inflight-prompt",
                cwd: tmpDir,
                tracingEnabled: false,
              },
              () => {},
              undefined,
              () => {
                dispatched1 = true;
              },
            )
            .then((res) => {
              if (!dispatched1) {
                settledBeforePrompt = true;
              }
              return res;
            });

          const waitDeadline = Date.now() + 5000;
          while (!existsSync(promptStartedPath)) {
            if (Date.now() > waitDeadline) {
              throw new Error(
                "Timed out waiting for POST /prompt to arrive in-flight",
              );
            }
            await new Promise((r) => setTimeout(r, 5));
          }
          await adapter.interruptTurn("turn_early_int");
          const out1 = await p1;
          assert.equal(
            settledBeforePrompt,
            false,
            "Must NEVER prematurely finish as interrupted before POST /prompt returns inboxID",
          );
          assert.equal(out1.status, "interrupted");
          const trace1 = z
            .object({ withdrawn: z.array(z.string()) })
            .parse(JSON.parse(readFileSync(tracePath, "utf8")));
          assert.ok(
            trace1.withdrawn.includes("inb_delayed_1"),
            "Delayed inboxID from POST /prompt must still be withdrawn after early interrupt",
          );

          // 2. Query errors (500 on /experimental/job and /inbox) with interrupted=false must NOT settle early as interrupted!
          const p2 = adapter.runTurn(
            {
              sessionId: "sess_early_int",
              turnId: "turn_query_err",
              nativeSessionId: "ses_early_int",
              target: { harness: "opencode", model: "star-one/same/id" },
              prompt: "query-error-wait-terminal",
              cwd: tmpDir,
              tracingEnabled: false,
            },
            () => {},
          );
          await new Promise((r) => setTimeout(r, 20));
          await adapter.interruptTurn("turn_query_err");
          const out2 = await p2;
          assert.equal(
            out2.status,
            "completed",
            "Failed /inbox or /job queries must not be treated as empty queue to synthesize interrupted",
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  // Delta completeness="unknown" + nativePayload, tool.input.delta/ended, reconnect tool/unfinished-msg/mutual-exclusion.
  void it(
    "marks deltas completeness=unknown with nativePayload, handles tool.input.delta/ended, reconciles tool parts on reconnect, and avoids unfinished final or post-terminal writes",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-reconnect-delta-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
let sseConn = 0;
let currentSse = null;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    sseConn += 1;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    currentSse = res;
    res.write("data: " + JSON.stringify({ id: "ec_" + sseConn, type: "server.connected", data: { stream: "s" + sseConn } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_recon", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_recon") {
    return res.end(JSON.stringify({ data: { id: "ses_recon", model: { providerID: "star-one", id: "same/id" } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_recon/message") {
    // Message has NO finish (still streaming!), and tool call_recon completed during the SSE disconnect!
    return res.end(JSON.stringify({
      data: [
        {
          id: "msg_recon",
          type: "assistant",
          model: { providerID: "star-one", id: "same/id" },
          content: [
            { type: "reasoning", text: "still thinking" },
            { type: "text", text: "still streaming" },
            {
              type: "tool",
              id: "call_recon",
              name: "write",
              executed: true,
              state: {
                status: "completed",
                input: { path: "a.txt", content: "hi" },
                content: [{ type: "text", text: "wrote a.txt during gap" }],
                metadata: {},
              },
            },
          ],
        },
      ],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_recon/prompt") {
    res.end(JSON.stringify({ data: { id: "inb_recon", sessionID: "ses_recon" } }));
    emitSse({ id: "1", type: "session.execution.started", data: { sessionID: "ses_recon" } });
    emitSse({ id: "2", type: "session.inbox.delivered", data: { sessionID: "ses_recon", inboxID: "inb_recon" } });
    emitSse({ id: "3", type: "session.step.started", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", agent: "build", model: { providerID: "star-one", id: "same/id" }, started: Date.now() } });
    emitSse({ id: "4", type: "session.reasoning.delta", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", ordinal: 0, delta: "still " } });
    emitSse({ id: "5", type: "session.text.delta", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", ordinal: 0, delta: "still " } });
    emitSse({ id: "6", type: "session.tool.input.started", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", id: "call_recon", name: "write" } });
    emitSse({ id: "7", type: "session.tool.input.delta", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", id: "call_recon", delta: "{\\"path\\":\\"a.txt\\"" } });
    emitSse({ id: "8", type: "session.tool.input.ended", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", id: "call_recon", text: "{\\"path\\":\\"a.txt\\",\\"content\\":\\"hi\\"}" } });
    emitSse({ id: "9", type: "session.tool.called", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", id: "call_recon", input: { path: "a.txt", content: "hi" }, executed: false } });
    setTimeout(() => {
      if (currentSse) currentSse.destroy(new Error("drop stream"));
    }, 25);
    setTimeout(() => {
      emitSse({ id: "10", type: "session.text.ended", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", ordinal: 0, text: "still streaming final" } });
      emitSse({ id: "11", type: "session.step.ended", data: { sessionID: "ses_recon", assistantMessageID: "msg_recon", finish: "stop", cost: 0, tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 0, write: 0 } } } });
      emitSse({ id: "12", type: "session.execution.succeeded", data: { sessionID: "ses_recon" } });
    }, 150);
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const stateDir = path.join(tmpDir, "star-state");
        mkdirSync(stateDir, { recursive: true });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-recon",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: tmpDir,
            STAR_STATE_DIR: stateDir,
          },
          dbInitMs: 1,
        });

        try {
          const invoked = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "inherit",
            cwd: tmpDir,
            prompt: "reconnect-delta",
          });
          assert.equal(invoked.ok, true);
          if (!invoked.ok) return;

          const waited = await coordinator.waitForTurns({
            targets: [invoked.body.turn.turnId],
            mode: "all",
            timeoutMs: 8000,
          });
          assert.equal(waited.ok, true);
          if (!waited.ok) return;
          assert.equal(waited.body.turns[0]?.status, "completed");

          const txOutcome = coordinator.listSessionTranscriptChecked(
            invoked.body.session.sessionId,
            {},
          );
          const toolsOutcome = coordinator.listSessionToolCallsChecked(
            invoked.body.session.sessionId,
            {},
          );
          assert.equal(txOutcome.ok, true);
          assert.equal(toolsOutcome.ok, true);
          if (!txOutcome.ok || !toolsOutcome.ok) return;
          const tx = {
            ...txOutcome.body,
            toolCalls: toolsOutcome.body.items,
          };

          // Check deltas had completeness="unknown" + nativePayload, and tool.input deltas were recorded.
          const textDeltas = tx.items.filter(
            (e) => e.nativeType === "session.text.delta",
          );
          const reasoningDeltas = tx.items.filter(
            (e) => e.nativeType === "session.reasoning.delta",
          );
          assert.ok(textDeltas.length > 0);
          assert.ok(reasoningDeltas.length > 0);
          for (const d of [...textDeltas, ...reasoningDeltas]) {
            assert.equal(d.completeness, "unknown");
            const recOutcome = coordinator.getTranscriptRecordChecked(
              d.entryId,
            );
            assert.equal(recOutcome.ok, true);
            if (recOutcome.ok) {
              assert.ok(recOutcome.body.nativePayload !== undefined);
            }
          }

          // Unfinished streaming message during reconnect must NOT emit a premature final+complete before real session.text.ended!
          const textFinals = tx.items.filter(
            (e) =>
              e.kind === "assistant_message" &&
              e.role === "final" &&
              e.nativeItemId === "msg_recon:text:0",
          );
          assert.equal(textFinals.length, 1);
          const finalTextOutcome = coordinator.getTranscriptRecordChecked(
            textFinals[0]!.entryId,
          );
          assert.equal(finalTextOutcome.ok, true);
          if (!finalTextOutcome.ok) return;
          assert.equal(
            finalTextOutcome.body.contentText,
            "still streaming final",
          );

          // Tool input delta/ended must be recorded cleanly.
          assert.ok(
            tx.items.some(
              (e) =>
                e.kind === "tool_call" &&
                e.nativeType === "session.tool.input.ended",
            ),
            "Expected session.tool.input.ended transcript entry",
          );

          // Tool that completed during SSE disconnect must be reconciled to completed with output, NOT stuck in started!
          const reconTool = tx.toolCalls.find(
            (tc) => tc.toolCallId === "call_recon",
          );
          assert.ok(reconTool !== undefined);
          assert.equal(reconTool.status, "completed");
          assert.ok(reconTool.outputEntryId !== undefined);
          const toolOutOutcome = coordinator.getTranscriptRecordChecked(
            reconTool.outputEntryId,
          );
          assert.equal(toolOutOutcome.ok, true);
          if (!toolOutOutcome.ok) return;
          assert.equal(
            toolOutOutcome.body.contentText,
            "wrote a.txt during gap",
          );
        } finally {
          await coordinator.shutdown();
        }
      });
    },
  );

  // Handshake failure cleans up child process + JsonRpcStdioClient terminates cleanly on listener error.
  void it(
    "terminates spawned opencode serve process when /api/event or /api/info handshake fails and avoids JsonRpcStdioClient terminate deadlock",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-handshake-cleanup-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const pidFile = path.join(tmpDir, "leaked-pid.txt");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/event") {
    res.statusCode = 401;
    return res.end("bad auth");
  }
  res.statusCode = 500;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 2000,
        });
        try {
          const probe = await adapter.probe(tmpDir);
          assert.equal(probe.health.status, "auth_failed");
          const spawnedPid = Number(readFileSync(pidFile, "utf8").trim());
          await new Promise((r) => setTimeout(r, 50));
          assert.equal(
            isPidAlive(spawnedPid),
            false,
            "Failed handshake during spawnNew must terminate opencode serve without leaking orphan process",
          );
        } finally {
          await adapter.shutdown();
        }

        // JsonRpcStdioClient queue exception must not reject closePromise or deadlock terminate().
        const client = new JsonRpcStdioClient({
          command: process.execPath,
          args: [
            "-e",
            `process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "boom/notif", params: { a: 1 } }) + "\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`,
          ],
          cwd: tmpDir,
          env: sanitizeIsolatedBaseEnv(process.env),
        });
        client.onNotification(() => {
          throw new Error("Simulated synchronous notification parse error");
        });
        await new Promise((r) => setTimeout(r, 80));
        await client.terminate();
      });
    },
  );

  void it(
    "spawns OpenCode server in durable cwd (not transient worktree) and evicts idle persistent-DB lease via coordinator.runGcOutcome(maxIdleMs)",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-gc-cwd-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const repoDir = path.join(tmpDir, "repo");
        const stateDir = path.join(tmpDir, "star-state");
        const dbFilePath = path.join(tmpDir, "opencode.db");
        const spawnCwdLog = path.join(tmpDir, "spawn-cwd.txt");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });

        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "oc-gc@star.local"], {
          cwd: repoDir,
        });
        execFileSync("git", ["config", "user.name", "Star OC GC"], {
          cwd: repoDir,
        });
        writeFileSync(path.join(repoDir, "README.md"), "# oc gc\n", "utf8");
        execFileSync("git", ["add", "README.md"], { cwd: repoDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
fs.writeFileSync(${JSON.stringify(spawnCwdLog)}, process.cwd(), "utf8");
const dbFile = process.env.OPENCODE_DB || "";
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) { res.statusCode = 401; return res.end(); }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", type: "chat", enabled: true, status: "active", variants: [], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    fs.writeFileSync(dbFile, JSON.stringify({ id: "ses_gc_1", model: body.model }));
    return res.end(JSON.stringify({ data: { id: "ses_gc_1", model: body.model, location: body.location } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_gc_1") {
    return res.end(JSON.stringify(JSON.parse(fs.readFileSync(dbFile, "utf8")).id ? { data: JSON.parse(fs.readFileSync(dbFile, "utf8")) } : {}));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_gc_1/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_gc_1/prompt") {
    const body = await readJson(req);
    res.end(JSON.stringify({ data: { id: "inb_" + body.text, sessionID: "ses_gc_1" } }));
    emitSse({ id: "1_" + body.text, type: "session.execution.started", data: { sessionID: "ses_gc_1" } });
    emitSse({ id: "2_" + body.text, type: "session.inbox.delivered", data: { sessionID: "ses_gc_1", inboxID: "inb_" + body.text } });
    emitSse({ id: "3_" + body.text, type: "session.text.ended", data: { sessionID: "ses_gc_1", assistantMessageID: "m_" + body.text, ordinal: 0, text: "reply:" + body.text } });
    emitSse({ id: "4_" + body.text, type: "session.execution.succeeded", data: { sessionID: "ses_gc_1" } });
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-oc-gc",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: {
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
            HOME: tmpDir,
            STAR_STATE_DIR: stateDir,
            OPENCODE_DB: dbFilePath,
          },
          dbInitMs: 1,
        });

        try {
          const created = await coordinator.createSession({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
          });
          assert.equal(created.ok, true);
          if (!created.ok) return;
          const wtPath = created.body.session.workspace.worktreePath!;

          const turn1 = await coordinator.sendTurn(
            created.body.session.sessionId,
            {
              prompt: "turn1",
            },
          );
          assert.equal(turn1.ok, true);
          if (!turn1.ok) return;
          const wait1 = await coordinator.waitForTurns({
            targets: [turn1.body.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(wait1.ok, true);
          if (!wait1.ok) return;
          assert.equal(wait1.body.turns[0]?.status, "completed");

          const spawnedCwd = readFileSync(spawnCwdLog, "utf8").trim();
          assert.notEqual(spawnedCwd, wtPath);
          assert.equal(spawnedCwd, stateDir);

          const diagBefore = await coordinator.getDiagnostics({ cwd: repoDir });
          assert.equal(diagBefore.workerPool.managedProcesses.length, 1);
          const ocPid = diagBefore.workerPool.managedProcesses[0]!.pid;

          // High TTL keeps the live resident OpenCode server alive.
          const gcHold = await coordinator.runGcOutcome({
            idleWorkerMaxAgeMs: 60_000,
          });
          assert.equal(gcHold.ok, true);
          if (!gcHold.ok) return;
          assert.equal(gcHold.body.evictedWorkerCount, 0);

          // Expired TTL evicts the idle persistent-DB OpenCode server cleanly.
          await new Promise((r) => setTimeout(r, 25));
          const gcEvict = await coordinator.runGcOutcome({
            idleWorkerMaxAgeMs: 10,
          });
          assert.equal(gcEvict.ok, true);
          if (!gcEvict.ok) return;
          assert.equal(gcEvict.body.evictedWorkerCount, 1);
          assert.deepStrictEqual(gcEvict.body.evictedWorkerPids, [ocPid]);

          // Follow-up send cold-resumes from persistent OPENCODE_DB after GC eviction.
          const turn2 = await coordinator.sendTurn(
            created.body.session.sessionId,
            {
              prompt: "turn2",
            },
          );
          assert.equal(turn2.ok, true);
          if (!turn2.ok) return;
          const wait2 = await coordinator.waitForTurns({
            targets: [turn2.body.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(wait2.ok, true);
          if (!wait2.ok) return;
          assert.equal(wait2.body.turns[0]?.status, "completed");
          assert.equal(wait2.body.turns[0]?.resultText, "reply:turn2");

          const closed = await coordinator.closeSession(
            created.body.session.sessionId,
          );
          assert.equal(closed.ok, true);
        } finally {
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "protects workspace during OpenCode delayed /prompt ACK, 503 ambiguity, and persistent SSE disconnect while settling explicit 400 as failed",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-dispatch-uncertain-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const repoDir = path.join(tmpDir, "repo");
        const stateDir = path.join(tmpDir, "star-state");
        const worktreesDir = path.join(tmpDir, "worktrees");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(repoDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });

        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "t@star.local"], {
          cwd: repoDir,
        });
        execFileSync("git", ["config", "user.name", "Star Test"], {
          cwd: repoDir,
        });
        writeFileSync(
          path.join(repoDir, "README.md"),
          "# oc dispatch\n",
          "utf8",
        );
        execFileSync("git", ["add", "README.md"], { cwd: repoDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

        const promptLogPath = path.join(tmpDir, "oc-prompts.log");
        const releasePromptGate = path.join(tmpDir, "release-prompt.gate");
        const dropSseGate = path.join(tmpDir, "block-sse.gate");
        const crashToolPidPath = path.join(tmpDir, "oc-crash-tool.pid");
        const crashToolGatePath = path.join(tmpDir, "oc-crash-tool.gate");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
import { spawn } from "node:child_process";
import path from "node:path";
const promptLogPath = ${JSON.stringify(promptLogPath)};
const releasePromptGate = ${JSON.stringify(releasePromptGate)};
const dropSseGate = ${JSON.stringify(dropSseGate)};
const crashToolPidPath = ${JSON.stringify(crashToolPidPath)};
const crashToolGatePath = ${JSON.stringify(crashToolGatePath)};

let sesSeq = 0;
let sseConn = 0;
const sessions = new Map();

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    return res.end();
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  }
  if (u.pathname === "/api/event") {
    if (fs.existsSync(dropSseGate)) {
      res.statusCode = 503;
      return res.end("SSE temporarily unavailable");
    }
    sseConn += 1;
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e_conn_" + sseConn, type: "server.connected", data: { stream: "s" + sseConn } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      data: [
        { id: "same/id", modelID: "same/id", providerID: "star-one", name: "S1", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [] },
      ],
    }));
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: null }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_oc_uc_" + (++sesSeq);
    const dir = body.location?.directory || ${JSON.stringify(repoDir)};
    sessions.set(sid, { id: sid, dir, model: body.model, outcome: null, messages: [] });
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: sid, model: body.model, location: { directory: dir } } }));
  }
  const sesGetMatch = /^\\/api\\/session\\/([^/]+)$/.exec(u.pathname);
  if (req.method === "GET" && sesGetMatch) {
    const s = sessions.get(decodeURIComponent(sesGetMatch[1]));
    if (!s) {
      res.statusCode = 404;
      return res.end(JSON.stringify({ error: "not found" }));
    }
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: s.id, model: s.model, outcome: s.outcome } }));
  }
  const msgGetMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(u.pathname);
  if (req.method === "GET" && msgGetMatch) {
    const s = sessions.get(decodeURIComponent(msgGetMatch[1]));
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: s ? s.messages : [] }));
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = decodeURIComponent(promptMatch[1]);
    const s = sessions.get(sid);
    const body = await readJson(req);
    fs.appendFileSync(promptLogPath, body.text + "\\n", "utf8");

    if (body.text === "explicit-400") {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ error: "Invalid prompt payload" }));
    }

    if (body.text === "503-ambiguous") {
      // OpenCode V2 leaves Session.Info.outcome null/undefined until terminal settlement.
      s.outcome = null;
      const ambigFile = s.dir + "/oc-503-progress.txt";
      fs.appendFileSync(ambigFile, "tick-1\\n", "utf8");
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Upstream proxy 503" }));
      let c = 1;
      const iv = setInterval(() => {
        c += 1;
        fs.appendFileSync(ambigFile, "tick-" + c + "\\n", "utf8");
        if (c >= 6) {
          clearInterval(iv);
          s.outcome = "succeeded";
          emitSse({
            id: "e_503_text",
            type: "session.text.ended",
            data: {
              sessionID: sid,
              assistantMessageID: "msg_503",
              ordinal: 0,
              text: "Recovered past 503 ambiguity",
            },
          });
          emitSse({
            id: "e_503_done",
            type: "session.execution.succeeded",
            data: { sessionID: sid },
          });
        }
      }, 25);
      return;
    }

    if (body.text === "delay-ack-and-write") {
      const progressFile = s.dir + "/oc-progress.txt";
      let count = 0;
      s.outcome = null;
      const iv = setInterval(() => {
        count += 1;
        fs.appendFileSync(progressFile, "oc-" + count + "\\n", "utf8");
        if (fs.existsSync(releasePromptGate)) {
          clearInterval(iv);
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ data: { id: "inb_late_1", sessionID: sid } }));
          s.outcome = "succeeded";
          emitSse({
            id: "e_txt_late",
            type: "session.text.ended",
            data: {
              sessionID: sid,
              assistantMessageID: "msg_late",
              ordinal: 0,
              text: "OpenCode late ACK completed",
            },
          });
          emitSse({
            id: "e_done_late",
            type: "session.execution.succeeded",
            data: { sessionID: sid },
          });
        }
      }, 25);
      return;
    }

    if (body.text === "crash-with-live-tool") {
      s.outcome = null;
      const toolFile = path.join(s.dir, "oc-tool-bg.txt");
      const toolChild = spawn(
        process.execPath,
        [
          "-e",
          "const fs = require('fs'); let i = 0; const iv = setInterval(() => { i += 1; fs.appendFileSync(process.argv[1], 'tick-' + i + ';'); if (fs.existsSync(process.argv[2])) { clearInterval(iv); process.exit(0); } }, 25);",
          toolFile,
          crashToolGatePath,
        ],
        { stdio: "ignore" },
      );
      fs.writeFileSync(crashToolPidPath, String(toolChild.pid), "utf8");
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { id: "inb_crash_tool", sessionID: sid } }));
      emitSse({ id: "e_crash_start", type: "session.execution.started", data: { sessionID: sid } });
      emitSse({ id: "e_crash_deliv", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_crash_tool" } });
      setTimeout(() => process.exit(1), 60);
      return;
    }

    if (body.text === "sse-disconnect-write") {
      s.outcome = null;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { id: "inb_sse_1", sessionID: sid } }));
      emitSse({ id: "e_sse_start", type: "session.execution.started", data: { sessionID: sid } });
      emitSse({ id: "e_sse_deliv", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_sse_1" } });

      // Block subsequent /api/event reconnects and sever all open SSE streams while writing files!
      fs.writeFileSync(dropSseGate, "blocked\\n", "utf8");
      for (const clientRes of sseClients) {
        clientRes.destroy(new Error("forced persistent sse drop"));
      }
      const sseFile = s.dir + "/oc-sse-progress.txt";
      let k = 0;
      const iv = setInterval(() => {
        k += 1;
        fs.appendFileSync(sseFile, "sse-" + k + "\\n", "utf8");
        if (!fs.existsSync(dropSseGate)) {
          clearInterval(iv);
          s.messages.push({
            id: "msg_sse_recon",
            type: "assistant",
            model: s.model,
            content: [{ type: "text", text: "OpenCode SSE reconnected completion" }],
            finish: "stop",
            cost: 0,
            tokens: { input: 5, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
          });
          s.outcome = "succeeded";
          emitSse({
            id: "e_sse_recon_txt",
            type: "session.text.ended",
            data: {
              sessionID: sid,
              assistantMessageID: "msg_sse_recon",
              ordinal: 0,
              text: "OpenCode SSE reconnected completion",
            },
          });
          emitSse({
            id: "e_sse_recon_done",
            type: "session.execution.succeeded",
            data: { sessionID: sid },
          });
        }
      }, 25);
      return;
    }
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const daemonEnv = sanitizeIsolatedBaseEnv(process.env, {
          PATH: buildIsolatedPathWithoutHarnesses(
            `${binDir}:${process.env.PATH ?? ""}`,
            new Set(["agy", "codex", "mcode"]),
            tmpDir,
          ),
          HOME: tmpDir,
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
        });

        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-oc-dispatch",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv,
          dbInitMs: 1,
          dispatchAckTimeoutMs: 250,
          sseDisconnectGraceMs: 250,
        });

        try {
          // 1. Explicit pre-execution HTTP 400 -> settles normally as `failed`.
          const rejInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "explicit-400",
          });
          assert.equal(rejInv.ok, true);
          if (!rejInv.ok) return;
          const waitRej = await coordinator.waitForTurns({
            targets: [rejInv.body.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitRej.ok, true);
          if (!waitRej.ok) return;
          assert.equal(waitRej.body.satisfied, true);
          assert.equal(waitRej.body.turns[0]?.status, "failed");
          assert.deepStrictEqual(waitRej.body.unknownTurnIds, []);

          // 2. Delayed POST /prompt ACK in isolated worktree -> `unknown`, protects file/worktree, settles ONCE on late response + SSE.
          const delayedInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "delay-ack-and-write",
          });
          assert.equal(delayedInv.ok, true);
          if (!delayedInv.ok) return;
          const delayedSessionId = delayedInv.body.session.sessionId;
          const delayedTurnId = delayedInv.body.turn.turnId;
          const wtPath = delayedInv.body.session.workspace.worktreePath!;

          const waitUnk = await coordinator.waitForTurns({
            targets: [delayedTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitUnk.ok, true);
          if (!waitUnk.ok) return;
          assert.equal(waitUnk.body.satisfied, false);
          assert.deepStrictEqual(waitUnk.body.unknownTurnIds, [delayedTurnId]);
          const own1 = storage.getTurnOwnership(delayedTurnId);
          assert.ok(own1?.workerPid !== undefined && own1.workerPid > 0);
          assert.equal(own1?.dispatchState, "uncertain");
          assert.equal(own1?.unknownReason, "dispatch_ack_timeout");

          const ocProg = path.join(wtPath, "oc-progress.txt");
          while (!existsSync(ocProg)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const snap1 = readFileSync(ocProg, "utf8");
          let snap2 = snap1;
          const dl = Date.now() + 1000;
          while (snap2 === snap1 && Date.now() < dl) {
            await new Promise((r) => setTimeout(r, 25));
            snap2 = readFileSync(ocProg, "utf8");
          }
          assert.notEqual(snap2, snap1);

          const sendBlocked = await coordinator.sendTurn(delayedSessionId, {
            prompt: "must-block",
          });
          assert.equal(sendBlocked.ok, false);
          const closeBlocked = await coordinator.closeSession(delayedSessionId);
          assert.equal(closeBlocked.ok, false);
          const gcHold = await coordinator.runGcOutcome();
          assert.equal(gcHold.ok, true);
          if (!gcHold.ok) return;
          assert.equal(
            gcHold.body.removedWorktreePaths.includes(wtPath),
            false,
          );

          writeFileSync(releasePromptGate, "go\n", "utf8");
          const settleDl = Date.now() + 3000;
          while (Date.now() < settleDl) {
            const d = await coordinator.getTurnStatusLive(delayedTurnId);
            if (d?.turn.status === "completed") break;
            await new Promise((r) => setTimeout(r, 25));
          }
          const waitSettled = await coordinator.waitForTurns({
            targets: [delayedTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitSettled.ok, true);
          if (!waitSettled.ok) return;
          assert.equal(waitSettled.body.satisfied, true);
          assert.equal(
            waitSettled.body.turns[0]?.resultText,
            "OpenCode late ACK completed",
          );
          assert.equal(waitSettled.body.turns[0]?.hasTranscriptGap, true);
          assert.equal(
            storage
              .getMilestones(delayedSessionId, {})
              .filter(
                (m) =>
                  m.turnId === delayedTurnId &&
                  m.kind === "turn.status_changed" &&
                  m.turnStatus === "completed",
              ).length,
            1,
          );
          assert.equal(
            readFileSync(promptLogPath, "utf8")
              .trim()
              .split("\n")
              .filter((p) => p === "delay-ack-and-write").length,
            1,
          );
          await coordinator.closeSession(delayedSessionId, {
            keepWorktree: true,
          });

          // 3. Persistent SSE disconnect -> `unknown` (`adapter_stream_disconnected`), protects files, settles ONCE on reconnect.
          const sseInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "sse-disconnect-write",
          });
          assert.equal(sseInv.ok, true);
          if (!sseInv.ok) return;
          const sseTurnId = sseInv.body.turn.turnId;
          const waitSseUnk = await coordinator.waitForTurns({
            targets: [sseTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitSseUnk.ok, true);
          if (!waitSseUnk.ok) return;
          assert.equal(waitSseUnk.body.satisfied, false);
          assert.deepStrictEqual(waitSseUnk.body.unknownTurnIds, [sseTurnId]);
          assert.equal(
            storage.getTurnOwnership(sseTurnId)?.unknownReason,
            "adapter_stream_disconnected",
          );

          const sseFile = path.join(repoDir, "oc-sse-progress.txt");
          while (!existsSync(sseFile)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const s1 = readFileSync(sseFile, "utf8");
          let s2 = s1;
          const dl2 = Date.now() + 1000;
          while (s2 === s1 && Date.now() < dl2) {
            await new Promise((r) => setTimeout(r, 25));
            s2 = readFileSync(sseFile, "utf8");
          }
          assert.notEqual(s2, s1);

          // Allow SSE reconnect and reconcile to succeed cleanly!
          const { unlinkSync } = await import("node:fs");
          unlinkSync(dropSseGate);
          const reconDl = Date.now() + 4000;
          while (Date.now() < reconDl) {
            const d = await coordinator.getTurnStatusLive(sseTurnId);
            if (d?.turn.status === "completed") break;
            await new Promise((r) => setTimeout(r, 25));
          }
          const waitSseDone = await coordinator.waitForTurns({
            targets: [sseTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitSseDone.ok, true);
          if (!waitSseDone.ok) return;
          assert.equal(waitSseDone.body.satisfied, true);
          assert.equal(
            waitSseDone.body.turns[0]?.resultText,
            "OpenCode SSE reconnected completion",
          );
          assert.equal(waitSseDone.body.turns[0]?.hasTranscriptGap, true);

          // 4. HTTP 503 ambiguous /prompt response while server still runs -> enters `unknown`, recovers via SSE!
          const ambigInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "503-ambiguous",
          });
          assert.equal(ambigInv.ok, true);
          if (!ambigInv.ok) return;
          const ambigTurnId = ambigInv.body.turn.turnId;
          const waitAmbig = await coordinator.waitForTurns({
            targets: [ambigTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitAmbig.ok, true);
          if (!waitAmbig.ok) return;
          assert.equal(waitAmbig.body.satisfied, false);
          assert.deepStrictEqual(waitAmbig.body.unknownTurnIds, [ambigTurnId]);
          const ambigDl = Date.now() + 3000;
          while (Date.now() < ambigDl) {
            const d = await coordinator.getTurnStatusLive(ambigTurnId);
            if (d?.turn.status === "completed") break;
            await new Promise((r) => setTimeout(r, 25));
          }
          const finalAmbig = await coordinator.getTurnStatusLive(ambigTurnId);
          assert.equal(finalAmbig?.turn.status, "completed");
          assert.equal(
            finalAmbig?.turn.resultText,
            "Recovered past 503 ambiguity",
          );
          assert.equal(
            readFileSync(promptLogPath, "utf8")
              .trim()
              .split("\n")
              .filter((p) => p === "503-ambiguous").length,
            1,
          );

          // 5. opencode serve crashes unexpectedly while same -pgid tool child writes workspace file ->
          //    tool child stays alive, turn stays `unknown`, blocks wait/send/close/gc,
          //    and auto-reverifies cleanly to `lost` only after tool child exits!
          const crashInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "crash-with-live-tool",
          });
          assert.equal(crashInv.ok, true);
          if (!crashInv.ok) return;
          const crashSessionId = crashInv.body.session.sessionId;
          const crashTurnId = crashInv.body.turn.turnId;
          const crashWtPath = crashInv.body.session.workspace.worktreePath!;

          const waitCrashUnknown = await coordinator.waitForTurns({
            targets: [crashTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitCrashUnknown.ok, true);
          if (!waitCrashUnknown.ok) return;
          assert.equal(waitCrashUnknown.body.satisfied, false);
          assert.deepStrictEqual(waitCrashUnknown.body.unknownTurnIds, [
            crashTurnId,
          ]);
          assert.equal(waitCrashUnknown.body.turns[0]?.status, "unknown");

          const crashToolPid = Number(
            readFileSync(crashToolPidPath, "utf8").trim(),
          );
          assert.equal(
            isPidAlive(crashToolPid),
            true,
            "Tool child in -pgid must stay alive while opencode serve leader crashed",
          );
          const crashToolFile = path.join(crashWtPath, "oc-tool-bg.txt");
          while (!existsSync(crashToolFile)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const ct1 = readFileSync(crashToolFile, "utf8");
          let ct2 = ct1;
          const ctDl = Date.now() + 1000;
          while (ct2 === ct1 && Date.now() < ctDl) {
            await new Promise((r) => setTimeout(r, 25));
            ct2 = readFileSync(crashToolFile, "utf8");
          }
          assert.notEqual(
            ct2,
            ct1,
            "Tool child must continue writing workspace file after opencode serve crash",
          );

          const sendBlockedCrash = await coordinator.sendTurn(crashSessionId, {
            prompt: "must-block-while-tool-writes",
          });
          assert.equal(sendBlockedCrash.ok, false);
          if (!sendBlockedCrash.ok) {
            assert.equal(sendBlockedCrash.error.status, 409);
          }
          const closeBlockedCrash =
            await coordinator.closeSession(crashSessionId);
          assert.equal(closeBlockedCrash.ok, false);
          if (!closeBlockedCrash.ok) {
            assert.equal(closeBlockedCrash.error.status, 409);
          }
          const gcHoldCrash = await coordinator.runGcOutcome();
          assert.equal(gcHoldCrash.ok, true);
          if (!gcHoldCrash.ok) return;
          assert.equal(
            gcHoldCrash.body.removedWorktreePaths.includes(crashWtPath),
            false,
          );
          assert.equal(existsSync(crashWtPath), true);

          // Once the tool child exits, auto-reverify converges cleanly to `lost`.
          writeFileSync(crashToolGatePath, "stop\n", "utf8");
          const toolExitDl = Date.now() + 5000;
          while (Date.now() < toolExitDl && isPidAlive(crashToolPid)) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.equal(isPidAlive(crashToolPid), false);

          // Sibling/zombie processes in -pgid may still be reaping briefly on loaded CI runners.
          let waitAfterCrashToolExit = await coordinator.waitForTurns({
            targets: [crashTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          const crashSettleDeadline = Date.now() + 2000;
          while (
            waitAfterCrashToolExit.ok &&
            !waitAfterCrashToolExit.body.satisfied &&
            Date.now() < crashSettleDeadline
          ) {
            await new Promise((r) => setTimeout(r, 50));
            waitAfterCrashToolExit = await coordinator.waitForTurns({
              targets: [crashTurnId],
              mode: "all",
              timeoutMs: 5000,
            });
          }
          assert.equal(waitAfterCrashToolExit.ok, true);
          if (!waitAfterCrashToolExit.ok) return;
          assert.equal(waitAfterCrashToolExit.body.satisfied, true);
          assert.deepStrictEqual(
            waitAfterCrashToolExit.body.unknownTurnIds,
            [],
          );
          assert.equal(waitAfterCrashToolExit.body.turns[0]?.status, "lost");
          assert.equal(
            waitAfterCrashToolExit.body.turns[0]?.hasTranscriptGap,
            true,
          );
          await coordinator.closeSession(crashSessionId, {
            keepWorktree: true,
          });

          // 6. When opencode serve crashes with live -pgid tool child, user explicit `close --force`
          //    kills the tool child process group and settles session to `aborted`.
          const { rmSync } = await import("node:fs");
          rmSync(crashToolGatePath, { force: true });
          const forceCrashInv = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "crash-with-live-tool",
          });
          assert.equal(forceCrashInv.ok, true);
          if (!forceCrashInv.ok) return;
          const forceCrashSid = forceCrashInv.body.session.sessionId;
          const forceCrashTid = forceCrashInv.body.turn.turnId;

          const waitForceUnk = await coordinator.waitForTurns({
            targets: [forceCrashTid],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitForceUnk.ok, true);
          if (!waitForceUnk.ok) return;
          assert.equal(waitForceUnk.body.satisfied, false);
          assert.deepStrictEqual(waitForceUnk.body.unknownTurnIds, [
            forceCrashTid,
          ]);
          const forceToolPid = Number(
            readFileSync(crashToolPidPath, "utf8").trim(),
          );
          assert.equal(isPidAlive(forceToolPid), true);

          const forceClosed = await coordinator.closeSession(forceCrashSid, {
            force: true,
            keepWorktree: true,
          });
          assert.equal(forceClosed.ok, true);
          if (forceClosed.ok) {
            assert.equal(forceClosed.body.session.lifecycle, "aborted");
          }
          assert.equal(isPidAlive(forceToolPid), false);
        } finally {
          writeFileSync(releasePromptGate, "go\n", "utf8");
          writeFileSync(crashToolGatePath, "stop\n", "utf8");
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "serializes delayed session interrupt cascade against follow-up turn start and aborts stale cascade steps once turn settles",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-cascade-race-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const workDir = path.join(tmpDir, "repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const prompt1PostedFile = path.join(tmpDir, "prompt1.flag");
        const jobPausedFile = path.join(tmpDir, "job-paused.flag");
        const finishTurn1File = path.join(tmpDir, "finish-turn1.flag");
        const jobReleaseFile = path.join(tmpDir, "job-release.flag");
        const interruptPausedFile = path.join(tmpDir, "int-paused.flag");
        const interruptReleaseFile = path.join(tmpDir, "int-release.flag");
        const traceLogFile = path.join(tmpDir, "http-trace.json");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const trace = { events: [] };
function pushEvent(kind, detail) {
  trace.events.push({ kind, detail, ts: Date.now() });
  fs.writeFileSync(${JSON.stringify(traceLogFile)}, JSON.stringify(trace));
}
let phase = "A"; // Phase A pauses at /job; Phase B pauses at /interrupt.
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") return res.end(JSON.stringify({ data: [{ id: "builtin", state: { status: "active" } }] }));
  if (u.pathname === "/api/provider") return res.end(JSON.stringify({ data: [{ id: "acme", activation: "auto" }] }));
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [{ id: "shared-model", modelID: "shared-model", providerID: "acme", type: "chat", enabled: true, status: "active", variants: [], cost: [] }],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    return res.end(JSON.stringify({ data: { id: "ses_race_1", model: { providerID: "acme", id: "shared-model" }, location: { directory: ${JSON.stringify(workDir)} } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_race_1") {
    return res.end(JSON.stringify({ data: { id: "ses_race_1", model: { providerID: "acme", id: "shared-model" }, location: { directory: ${JSON.stringify(workDir)} } } }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_race_1/message") {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    pushEvent("job_query", phase);
    if (phase === "A") {
      fs.writeFileSync(${JSON.stringify(jobPausedFile)}, "1");
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(jobReleaseFile)})) {
          clearInterval(timer);
          res.end(JSON.stringify({ data: [] }));
        }
      }, 10);
      timer.unref();
      return;
    }
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "GET" && u.pathname === "/api/session/ses_race_1/inbox") {
    pushEvent("inbox_list", phase);
    return res.end(JSON.stringify({ data: [{ id: "inb_pending", sessionID: "ses_race_1" }] }));
  }
  if (req.method === "DELETE" && /^\\/api\\/session\\/ses_race_1\\/inbox\\//.test(u.pathname)) {
    pushEvent("inbox_delete", u.pathname);
    return res.end(JSON.stringify({ data: { deleted: true } }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_race_1/interrupt") {
    pushEvent("interrupt_start", phase);
    if (phase === "B") {
      fs.writeFileSync(${JSON.stringify(interruptPausedFile)}, "1");
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(interruptReleaseFile)})) {
          clearInterval(timer);
          pushEvent("interrupt_end", phase);
          res.end(JSON.stringify({ data: { interrupted: true } }));
        }
      }, 10);
      timer.unref();
      return;
    }
    pushEvent("interrupt_end", phase);
    return res.end(JSON.stringify({ data: { interrupted: true } }));
  }
  if (req.method === "POST" && u.pathname === "/api/session/ses_race_1/prompt") {
    const body = await readJson(req);
    pushEvent("prompt", body.text);
    const inb = "inb_" + body.text;
    res.end(JSON.stringify({ data: { id: inb, sessionID: "ses_race_1" } }));
    emitSse({ id: "s1_" + body.text, type: "session.execution.started", data: { sessionID: "ses_race_1" } });
    emitSse({ id: "s2_" + body.text, type: "session.inbox.delivered", data: { sessionID: "ses_race_1", inboxID: inb } });
    if (body.text === "turn1-pause-job") {
      fs.writeFileSync(${JSON.stringify(prompt1PostedFile)}, "1");
      const poll = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(finishTurn1File)})) {
          clearInterval(poll);
          emitSse({ id: "s3_1", type: "session.text.ended", data: { sessionID: "ses_race_1", assistantMessageID: "m1", ordinal: 0, text: "turn1-ok" } });
          emitSse({ id: "s4_1", type: "session.execution.succeeded", data: { sessionID: "ses_race_1" } });
        }
      }, 10);
      poll.unref();
    } else if (body.text === "turn2-after-job") {
      setTimeout(() => {
        emitSse({ id: "s3_2", type: "session.text.ended", data: { sessionID: "ses_race_1", assistantMessageID: "m2", ordinal: 0, text: "turn2-ok" } });
        emitSse({ id: "s4_2", type: "session.execution.succeeded", data: { sessionID: "ses_race_1" } });
      }, 40);
    } else if (body.text === "turn3-pause-int") {
      phase = "B";
      fs.writeFileSync(${JSON.stringify(prompt1PostedFile + ".b")}, "1");
      const poll = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(finishTurn1File + ".b")})) {
          clearInterval(poll);
          emitSse({ id: "s3_3", type: "session.text.ended", data: { sessionID: "ses_race_1", assistantMessageID: "m3", ordinal: 0, text: "turn3-ok" } });
          emitSse({ id: "s4_3", type: "session.execution.succeeded", data: { sessionID: "ses_race_1" } });
        }
      }, 10);
      poll.unref();
    } else if (body.text === "turn4-after-int") {
      setTimeout(() => {
        emitSse({ id: "s3_4", type: "session.text.ended", data: { sessionID: "ses_race_1", assistantMessageID: "m4", ordinal: 0, text: "turn4-ok" } });
        emitSse({ id: "s4_4", type: "session.execution.succeeded", data: { sessionID: "ses_race_1" } });
      }, 40);
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`,
        );

        const waitUntil = async (flagPath: string) => {
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            if (existsSync(flagPath)) return;
            await new Promise((r) => setTimeout(r, 10));
          }
          throw new Error(`Timed out waiting for ${flagPath}`);
        };

        const adapter = new OpenCodeAdapter({
          daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
          catalogSettleTimeoutMs: 5000,
        });
        try {
          // Case A: Turn 1's cascade is paused at GET /experimental/job when Turn 1 completes.
          const t1Promise = adapter.runTurn(
            {
              sessionId: "ses_star_cascade",
              turnId: "trn_cascade_1",
              target: { harness: "opencode", model: "acme/shared-model" },
              prompt: "turn1-pause-job",
              cwd: workDir,
              tracingEnabled: false,
            },
            () => {},
          );
          await waitUntil(prompt1PostedFile);
          const int1Promise = adapter.interruptTurn("trn_cascade_1");
          await waitUntil(jobPausedFile);

          writeFileSync(finishTurn1File, "done\n", "utf8");
          const t1 = await t1Promise;
          assert.equal(t1.status, "completed");

          setTimeout(() => writeFileSync(jobReleaseFile, "go\n", "utf8"), 25);
          const [t2] = await Promise.all([
            adapter.runTurn(
              {
                sessionId: "ses_star_cascade",
                turnId: "trn_cascade_2",
                nativeSessionId: "ses_race_1",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "turn2-after-job",
                cwd: workDir,
                tracingEnabled: false,
              },
              () => {},
            ),
            int1Promise,
          ]);
          assert.equal(t2.status, "completed");
          assert.equal(t2.resultText, "turn2-ok");

          const traceA = (
            JSON.parse(readFileSync(traceLogFile, "utf8")) as {
              readonly events: readonly {
                readonly kind: string;
                readonly detail: string;
              }[];
            }
          ).events;
          const jobIdx = traceA.findIndex((e) => e.kind === "job_query");
          const prompt2Idx = traceA.findIndex(
            (e) => e.kind === "prompt" && e.detail === "turn2-after-job",
          );
          assert.ok(jobIdx >= 0 && prompt2Idx > jobIdx);
          // After GET /job unblocked post-completion, interrupt and inbox sweeps must NOT touch ses_race_1.
          assert.equal(
            traceA
              .slice(jobIdx + 1)
              .some(
                (e) =>
                  e.kind === "interrupt_start" ||
                  (e.kind === "inbox_delete" &&
                    e.detail.includes("inb_pending")),
              ),
            false,
            `Stale interrupt cascade ran post-job calls: ${JSON.stringify(traceA.slice(jobIdx))}`,
          );

          // Case B: Turn 3 already sent POST /interrupt on the wire before completing -> Turn 4 must wait until cascade finishes.
          const t3Promise = adapter.runTurn(
            {
              sessionId: "ses_star_cascade",
              turnId: "trn_cascade_3",
              nativeSessionId: "ses_race_1",
              target: { harness: "opencode", model: "acme/shared-model" },
              prompt: "turn3-pause-int",
              cwd: workDir,
              tracingEnabled: false,
            },
            () => {},
          );
          await waitUntil(`${prompt1PostedFile}.b`);
          const int3Promise = adapter.interruptTurn("trn_cascade_3");
          await waitUntil(interruptPausedFile);

          writeFileSync(`${finishTurn1File}.b`, "done\n", "utf8");
          const t3 = await t3Promise;
          assert.equal(t3.status, "completed");

          setTimeout(
            () => writeFileSync(interruptReleaseFile, "go\n", "utf8"),
            35,
          );
          const [t4] = await Promise.all([
            adapter.runTurn(
              {
                sessionId: "ses_star_cascade",
                turnId: "trn_cascade_4",
                nativeSessionId: "ses_race_1",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "turn4-after-int",
                cwd: workDir,
                tracingEnabled: false,
              },
              () => {},
            ),
            int3Promise,
          ]);
          assert.equal(t4.status, "completed");
          assert.equal(t4.resultText, "turn4-ok");

          const traceB = (
            JSON.parse(readFileSync(traceLogFile, "utf8")) as {
              readonly events: readonly {
                readonly kind: string;
                readonly detail: string;
              }[];
            }
          ).events;
          const intEndBIdx = traceB.findIndex(
            (e) => e.kind === "interrupt_end" && e.detail === "B",
          );
          const prompt4Idx = traceB.findIndex(
            (e) => e.kind === "prompt" && e.detail === "turn4-after-int",
          );
          assert.ok(
            intEndBIdx >= 0 && prompt4Idx > intEndBIdx,
            `Turn 4 POST /prompt started before Case B interrupt cascade settled: ${JSON.stringify(traceB)}`,
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "protects concurrent probe borrows and draining OpenCode lease during force-close of in-flight unknown turns, and permits gentle cancel on shared server",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-unk-close-cross-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const stateDir = path.join(tmpDir, "state");
        const worktreesDir = path.join(tmpDir, "worktrees");
        const repoDir = path.join(tmpDir, "repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        mkdirSync(repoDir, { recursive: true });

        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "t@star.local"], {
          cwd: repoDir,
        });
        execFileSync("git", ["config", "user.name", "Star Test"], {
          cwd: repoDir,
        });
        writeFileSync(
          path.join(repoDir, "README.md"),
          "# oc cross-session\n",
          "utf8",
        );
        execFileSync("git", ["add", "README.md"], { cwd: repoDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

        const pluginGateEnablePath = path.join(tmpDir, "plugin-gate.enable");
        const pluginPausedPath = path.join(tmpDir, "plugin-paused.flag");
        const pluginReleasePath = path.join(tmpDir, "plugin-release.flag");
        const terminateStartedPath = path.join(tmpDir, "oc-term-started.flag");
        const dropSseGatePath = path.join(tmpDir, "oc-drop-sse.flag");
        const allowReconnectPath = path.join(tmpDir, "oc-allow-reconn.flag");
        const sseReconnectedPath = path.join(tmpDir, "oc-sse-reconn.flag");
        const gateBPath = path.join(tmpDir, "oc-gate-b.flag");

        writeMockOpenCodeBinary(
          binDir,
          `${mockOpenCodeServerPreamble}
const pluginGateEnablePath = ${JSON.stringify(pluginGateEnablePath)};
const pluginPausedPath = ${JSON.stringify(pluginPausedPath)};
const pluginReleasePath = ${JSON.stringify(pluginReleasePath)};
const terminateStartedPath = ${JSON.stringify(terminateStartedPath)};
const dropSseGatePath = ${JSON.stringify(dropSseGatePath)};
const allowReconnectPath = ${JSON.stringify(allowReconnectPath)};
const sseReconnectedPath = ${JSON.stringify(sseReconnectedPath)};
const gateBPath = ${JSON.stringify(gateBPath)};

let sesSeq = 0;
let sseConn = 0;
const sessions = new Map();
let ignoreStdinEnd = false;

process.on("SIGTERM", () => {
  if (ignoreStdinEnd) {
    fs.writeFileSync(terminateStartedPath, String(process.pid), "utf8");
    return;
  }
  server.closeAllConnections();
  server.close(() => process.exit(0));
});

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    return res.end();
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  }
  if (u.pathname === "/api/event") {
    if (fs.existsSync(dropSseGatePath) && !fs.existsSync(allowReconnectPath)) {
      res.statusCode = 503;
      return res.end("SSE reconnecting paused");
    }
    sseConn += 1;
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "e_conn_" + sseConn, type: "server.connected", data: { stream: "s" + sseConn } }) + "\\n\\n");
    if (fs.existsSync(allowReconnectPath)) {
      fs.writeFileSync(sseReconnectedPath, String(sseConn), "utf8");
    }
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    if (fs.existsSync(pluginGateEnablePath) && !fs.existsSync(pluginReleasePath)) {
      fs.writeFileSync(pluginPausedPath, "1", "utf8");
      const iv = setInterval(() => {
        if (fs.existsSync(pluginReleasePath)) {
          clearInterval(iv);
          res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
        }
      }, 15);
      iv.unref();
      return;
    }
    return res.end(JSON.stringify({ data: [{ id: "b", state: { status: "active" } }] }));
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [{ id: "star-one", activation: "enabled" }] }));
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({
      data: [{ id: "same/id", modelID: "same/id", providerID: "star-one", name: "S1", type: "chat", enabled: true, status: "active", variants: [], cost: [] }],
    }));
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: null }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_occ_" + String(++sesSeq);
    sessions.set(sid, { id: sid, dir: body.location?.directory || "/", model: body.model, outcome: null, messages: [] });
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: sid, model: body.model, location: { directory: body.location?.directory } } }));
  }
  const sesGetMatch = /^\\/api\\/session\\/([^/]+)$/.exec(u.pathname);
  if (req.method === "GET" && sesGetMatch) {
    const s = sessions.get(decodeURIComponent(sesGetMatch[1]));
    if (!s) { res.statusCode = 404; return res.end(JSON.stringify({ error: "not found" })); }
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: { id: s.id, model: s.model, outcome: s.outcome } }));
  }
  const msgGetMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(u.pathname);
  if (req.method === "GET" && msgGetMatch) {
    const s = sessions.get(decodeURIComponent(msgGetMatch[1]));
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: s ? s.messages : [] }));
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [] }));
  }
  const inbGetMatch = /^\\/api\\/session\\/([^/]+)\\/inbox$/.exec(u.pathname);
  if (req.method === "GET" && inbGetMatch) {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ data: [] }));
  }
  const intPostMatch = /^\\/api\\/session\\/([^/]+)\\/interrupt$/.exec(u.pathname);
  if (req.method === "POST" && intPostMatch) {
    const sid = decodeURIComponent(intPostMatch[1]);
    const s = sessions.get(sid);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { interrupted: true } }));
    if (s && s.promptText === "sse-drop-cancelable") {
      s.outcome = "interrupted";
      setTimeout(() => {
        emitSse({ id: "e_int_" + sid, type: "session.execution.interrupted", data: { sessionID: sid } });
      }, 25);
    }
    return;
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = decodeURIComponent(promptMatch[1]);
    const s = sessions.get(sid);
    const body = await readJson(req);
    s.promptText = body.text;
    s.outcome = null;
    if (body.text === "hang-and-catch-sigterm") {
      ignoreStdinEnd = true;
      return;
    }
    if (body.text === "fast-complete-after-drain") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { id: "inb_fast", sessionID: sid } }));
      emitSse({ id: "e_fast_start", type: "session.execution.started", data: { sessionID: sid } });
      emitSse({ id: "e_fast_deliv", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_fast" } });
      setTimeout(() => {
        s.outcome = "succeeded";
        emitSse({ id: "e_fast_txt", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "m_fast", ordinal: 0, text: "OC-fresh-completed" } });
        emitSse({ id: "e_fast_done", type: "session.execution.succeeded", data: { sessionID: sid } });
      }, 30);
      return;
    }
    if (body.text === "sse-drop-cancelable") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { id: "inb_drop_a", sessionID: sid } }));
      emitSse({ id: "e_drop_start", type: "session.execution.started", data: { sessionID: sid } });
      emitSse({ id: "e_drop_deliv", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_drop_a" } });
      setTimeout(() => {
        fs.writeFileSync(dropSseGatePath, "1", "utf8");
        for (const clientRes of sseClients) {
          clientRes.destroy(new Error("transient sse drop"));
        }
      }, 30);
      return;
    }
    if (body.text === "gated-running-b") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: { id: "inb_gate_b", sessionID: sid } }));
      emitSse({ id: "e_gb_start", type: "session.execution.started", data: { sessionID: sid } });
      emitSse({ id: "e_gb_deliv", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: "inb_gate_b" } });
      const iv = setInterval(() => {
        if (fs.existsSync(gateBPath)) {
          clearInterval(iv);
          s.outcome = "succeeded";
          emitSse({ id: "e_gb_txt", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "m_gb", ordinal: 0, text: "OC-B-completed" } });
          emitSse({ id: "e_gb_done", type: "session.execution.succeeded", data: { sessionID: sid } });
        }
      }, 20);
      iv.unref();
      return;
    }
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => {
  if (ignoreStdinEnd) {
    fs.writeFileSync(terminateStartedPath, String(process.pid), "utf8");
    return;
  }
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`,
        );

        const env = sanitizeIsolatedBaseEnv(process.env, {
          HOME: tmpDir,
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
          PATH: buildIsolatedPathWithoutHarnesses(
            `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            new Set(["agy", "codex", "mcode"]),
            tmpDir,
          ),
        });
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-oc-unk-close",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: env,
          dbInitMs: 1,
          dispatchAckTimeoutMs: 140,
          sseDisconnectGraceMs: 140,
        });

        try {
          // Counter-example A1 + A2:
          // A1: In-flight unknown turn on resident OpenCode lease + concurrent probe (`getModels refresh`) holding borrow.
          const invA = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "hang-and-catch-sigterm",
          });
          assert.equal(invA.ok, true);
          if (!invA.ok) return;
          const sesA = invA.body.session.sessionId;
          const turnA = invA.body.turn.turnId;

          const waitAUnk = await coordinator.waitForTurns({
            targets: [turnA],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitAUnk.ok, true);
          if (!waitAUnk.ok) return;
          assert.equal(waitAUnk.body.unknownTurnIds?.[0], turnA);
          const pidA = (
            await coordinator.getDiagnostics()
          ).workerPool.managedProcesses.find(
            (p) => p.harness === "opencode",
          )?.pid;
          assert.ok(pidA !== undefined && isPidAlive(pidA));

          // Gate /api/plugin and launch concurrent probe (`getModelsChecked refresh`) holding `lease.activeBorrows > 1`.
          writeFileSync(pluginGateEnablePath, "1", "utf8");
          const modelsPromise = coordinator.getModelsChecked({
            cwd: repoDir,
            refresh: true,
          });
          const pauseDl = Date.now() + 5000;
          while (Date.now() < pauseDl && !existsSync(pluginPausedPath)) {
            await new Promise((r) => setTimeout(r, 15));
          }
          assert.equal(existsSync(pluginPausedPath), true);

          const refusedClose = await coordinator.closeSession(sesA, {
            force: true,
          });
          assert.equal(
            refusedClose.ok,
            false,
            `Counter-example A1 failed: force-close must refuse while concurrent probe borrows resident lease, got ${JSON.stringify(refusedClose)}`,
          );
          if (!refusedClose.ok) {
            assert.equal(
              refusedClose.error.body.code,
              "SHARED_WORKER_FORCE_CLOSE_REFUSED",
            );
          }
          assert.equal(isPidAlive(pidA), true);

          writeFileSync(pluginReleasePath, "go\n", "utf8");
          const catalogOutcome = await modelsPromise;
          assert.equal(catalogOutcome.ok, true);
          if (!catalogOutcome.ok) return;
          const ocProbe = catalogOutcome.data.harnesses.find(
            (h) => h.harness === "opencode",
          );
          assert.equal(
            ocProbe?.status,
            "ready",
            `Concurrent probe must finish ready without SIGKILL interruption: ${JSON.stringify(ocProbe)}`,
          );

          // A2: Now probe borrow released; `forceStopTurnWorker` must set `lease.draining = true` & clear resident lease BEFORE terminate() closes stdin / SIGKILLs.
          const closeAPromise = coordinator.closeSession(sesA, { force: true });
          const termDl = Date.now() + 5000;
          while (Date.now() < termDl && !existsSync(terminateStartedPath)) {
            await new Promise((r) => setTimeout(r, 15));
          }
          assert.equal(existsSync(terminateStartedPath), true);

          const invB = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "fast-complete-after-drain",
          });
          assert.equal(invB.ok, true);
          if (!invB.ok) return;
          const sesB = invB.body.session.sessionId;
          const turnB = invB.body.turn.turnId;

          const [closeADone, waitBDone] = await Promise.all([
            closeAPromise,
            coordinator.waitForTurns({
              targets: [turnB],
              mode: "all",
              timeoutMs: 8000,
            }),
          ]);
          assert.equal(closeADone.ok, true);
          if (!closeADone.ok) return;
          assert.equal(closeADone.body.session.lifecycle, "aborted");
          assert.equal(
            (await coordinator.getTurnStatusLive(turnA))?.turn.status,
            "lost",
          );
          assert.equal(isPidAlive(pidA), false);

          assert.equal(waitBDone.ok, true);
          if (!waitBDone.ok) return;
          assert.equal(waitBDone.body.turns[0]?.status, "completed");
          assert.equal(
            waitBDone.body.turns[0]?.resultText,
            "OC-fresh-completed",
          );
          const pidB = storage.getTurnOwnership(turnB)?.workerPid;
          assert.ok(pidB !== undefined && pidB !== pidA);
          await coordinator.closeSession(sesB);

          // Counter-example B (OpenCode): Shared server hosts unknown turn C (from SSE grace) + running turn D;
          // `closeSession(C, { force: true })` uses gentle `/interrupt` cleanly without returning 409 or harming D.
          const invC = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "sse-drop-cancelable",
          });
          assert.equal(invC.ok, true);
          if (!invC.ok) return;
          const sesC = invC.body.session.sessionId;
          const turnC = invC.body.turn.turnId;

          const waitCUnk = await coordinator.waitForTurns({
            targets: [turnC],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitCUnk.ok, true);
          if (!waitCUnk.ok) return;
          assert.equal(waitCUnk.body.unknownTurnIds?.[0], turnC);

          writeFileSync(allowReconnectPath, "1", "utf8");
          const reconnDl = Date.now() + 5000;
          while (Date.now() < reconnDl && !existsSync(sseReconnectedPath)) {
            await new Promise((r) => setTimeout(r, 15));
          }
          assert.equal(existsSync(sseReconnectedPath), true);
          const invD = await coordinator.invoke({
            harness: "opencode",
            model: "star-one/same/id",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "gated-running-b",
          });
          assert.equal(invD.ok, true);
          if (!invD.ok) return;
          const sesD = invD.body.session.sessionId;
          const turnD = invD.body.turn.turnId;

          let pidSharedOc: number | undefined;
          const shareOcDl = Date.now() + 5000;
          while (Date.now() < shareOcDl) {
            const detailD = await coordinator.getTurnStatusLive(turnD);
            const ownershipC = storage.getTurnOwnership(turnC);
            const ownershipD = storage.getTurnOwnership(turnD);
            const diagOc = (
              await coordinator.getDiagnostics()
            ).workerPool.managedProcesses.find(
              (p) => p.harness === "opencode" && p.activeSessions === 2,
            );
            if (
              ownershipC?.workerPid !== undefined &&
              ownershipC.workerPid === ownershipD?.workerPid &&
              diagOc?.pid === ownershipC.workerPid &&
              detailD?.turn.status === "running"
            ) {
              pidSharedOc = ownershipC.workerPid;
              break;
            }
            await new Promise((r) => setTimeout(r, 20));
          }
          assert.ok(pidSharedOc !== undefined && isPidAlive(pidSharedOc));

          const closeC = await coordinator.closeSession(sesC, { force: true });
          assert.equal(
            closeC.ok,
            true,
            `OpenCode Counter-example B failed: gentle /interrupt must close shared unknown session C cleanly, got ${JSON.stringify(closeC)}`,
          );
          if (!closeC.ok) return;
          assert.equal(closeC.body.session.lifecycle, "aborted");
          assert.equal(
            (await coordinator.getTurnStatusLive(turnC))?.turn.status,
            "interrupted",
          );
          assert.equal(isPidAlive(pidSharedOc), true);

          writeFileSync(gateBPath, "go\n", "utf8");
          const waitDDone = await coordinator.waitForTurns({
            targets: [turnD],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitDDone.ok, true);
          if (!waitDDone.ok) return;
          assert.equal(waitDDone.body.turns[0]?.status, "completed");
          assert.equal(waitDDone.body.turns[0]?.resultText, "OC-B-completed");
          await coordinator.closeSession(sesD);
        } finally {
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "propagates exclusiveSessionId on isolated OpenCode leases so closeSession and evictIdleWorkers release them without leaking",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("oc-excl-", async (tmpDir) => {
        const binDir = path.join(tmpDir, "bin");
        const workDir = path.join(tmpDir, "work");
        const dbFilePath = path.join(tmpDir, "opencode.db");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(workDir, { recursive: true });

        const isolatedPath = buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "codex", "mcode"]),
          tmpDir,
        );
        writeMockOpenCodeBinary(
          binDir,
          `
${mockOpenCodeServerPreamble}
let seq = 0;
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
    res.write("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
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
    res.end(JSON.stringify({ data: [{ id: "acme", activation: "enabled" }] }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [{
        id: "shared-model",
        modelID: "shared-model",
        providerID: "acme",
        name: "shared-model",
        type: "chat",
        enabled: true,
        status: "active",
        variants: [],
        cost: [],
      }],
    }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    seq += 1;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: { id: "ses_oc_" + String(process.pid) + "_" + String(seq), model: body.model, location: body.location },
    }));
    return;
  }
  const promptMatch = u.pathname.match(/^\\/api\\/session\\/([^/]+)\\/prompt$/u);
  if (req.method === "POST" && promptMatch) {
    const nativeId = decodeURIComponent(promptMatch[1]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: "inb_" + nativeId, sessionID: nativeId } }));
    setTimeout(() => {
      emitSse({ id: "e1_" + nativeId, type: "session.execution.started", data: { sessionID: nativeId } });
      emitSse({ id: "e2_" + nativeId, type: "session.inbox.delivered", data: { sessionID: nativeId, inboxID: "inb_" + nativeId } });
      emitSse({ id: "e3_" + nativeId, type: "session.text.ended", data: { sessionID: nativeId, assistantMessageID: "m_" + nativeId, ordinal: 0, text: "pid=" + String(process.pid) } });
      emitSse({ id: "e4_" + nativeId, type: "session.execution.succeeded", data: { sessionID: nativeId } });
    }, 30);
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`,
        );

        const createdWorkers = new Map<string, string | undefined>();
        const closedWorkers = new Set<string>();
        const adapter = new OpenCodeAdapter({
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            PATH: isolatedPath,
            OPENCODE_DB: dbFilePath,
          }),
          catalogSettleTimeoutMs: 5000,
          managedWorkerCallbacks: {
            onWorkerCreated: (info) => {
              createdWorkers.set(info.workerId, info.exclusiveSessionId);
              return {
                workerToken: `wtok_${info.workerId}`,
                env: { STAR_MANAGED_WORKER_TOKEN: `wtok_${info.workerId}` },
              };
            },
            onWorkerClosed: (workerId) => {
              closedWorkers.add(workerId);
            },
          },
        });

        const workerBySession = new Map<
          string,
          { workerId: string; pid: number }
        >();
        try {
          const recordWorker =
            (sessionId: string) =>
            (w: { workerId: string; pid?: number | undefined }) => {
              if (w.pid !== undefined) {
                workerBySession.set(sessionId, {
                  workerId: w.workerId,
                  pid: w.pid,
                });
              }
            };

          const [norm1, norm2, auth1, auth2] = await Promise.all([
            adapter.runTurn(
              {
                sessionId: "ses_oc_norm_1",
                turnId: "trn_oc_norm_1",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "normal 1",
                cwd: workDir,
                tracingEnabled: false,
              },
              () => {},
              recordWorker("ses_oc_norm_1"),
            ),
            adapter.runTurn(
              {
                sessionId: "ses_oc_norm_2",
                turnId: "trn_oc_norm_2",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "normal 2",
                cwd: workDir,
                tracingEnabled: false,
              },
              () => {},
              recordWorker("ses_oc_norm_2"),
            ),
            adapter.runTurn(
              {
                sessionId: "ses_oc_auth_1",
                turnId: "trn_oc_auth_1",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "auth 1",
                cwd: workDir,
                tracingEnabled: false,
                allowNestedDispatch: true,
                managedCallerEnv: {
                  sessionId: "ses_oc_auth_1",
                  callerToken: "ctok_1",
                },
              },
              () => {},
              recordWorker("ses_oc_auth_1"),
            ),
            adapter.runTurn(
              {
                sessionId: "ses_oc_auth_2",
                turnId: "trn_oc_auth_2",
                target: { harness: "opencode", model: "acme/shared-model" },
                prompt: "auth 2",
                cwd: workDir,
                tracingEnabled: false,
                allowNestedDispatch: true,
                managedCallerEnv: {
                  sessionId: "ses_oc_auth_2",
                  callerToken: "ctok_2",
                },
              },
              () => {},
              recordWorker("ses_oc_auth_2"),
            ),
          ]);

          assert.equal(norm1.status, "completed", JSON.stringify(norm1));
          assert.equal(norm2.status, "completed", JSON.stringify(norm2));
          assert.equal(auth1.status, "completed", JSON.stringify(auth1));
          assert.equal(auth2.status, "completed", JSON.stringify(auth2));

          const wNorm1 = workerBySession.get("ses_oc_norm_1");
          const wNorm2 = workerBySession.get("ses_oc_norm_2");
          const wAuth1 = workerBySession.get("ses_oc_auth_1");
          const wAuth2 = workerBySession.get("ses_oc_auth_2");
          assert.ok(wNorm1 && wNorm2 && wAuth1 && wAuth2);

          // Two ordinary sessions share one process; two authorized sessions each own an exclusive process.
          assert.equal(wNorm1.pid, wNorm2.pid);
          assert.equal(new Set([wNorm1.pid, wAuth1.pid, wAuth2.pid]).size, 3);
          assert.equal(createdWorkers.get(wNorm1.workerId), undefined);
          assert.equal(createdWorkers.get(wAuth1.workerId), "ses_oc_auth_1");
          assert.equal(createdWorkers.get(wAuth2.workerId), "ses_oc_auth_2");

          const statsBefore = adapter.getWorkerPoolStats();
          assert.ok(statsBefore.hits >= 1);
          assert.equal(statsBefore.managedProcesses.length, 3);
          assert.equal(
            statsBefore.managedProcesses.find((p) => p.pid === wNorm1.pid)
              ?.activeSessions,
            2,
          );
          assert.equal(
            statsBefore.managedProcesses.find((p) => p.pid === wAuth1.pid)
              ?.activeSessions,
            1,
          );
          assert.equal(
            statsBefore.managedProcesses.find((p) => p.pid === wAuth2.pid)
              ?.activeSessions,
            1,
          );

          // Closing auth1 must immediately terminate and remove its isolated lease without affecting auth2 or shared.
          await adapter.closeSession("ses_oc_auth_1");
          assert.equal(isPidAlive(wAuth1.pid), false);
          assert.equal(closedWorkers.has(wAuth1.workerId), true);
          assert.equal(isPidAlive(wAuth2.pid), true);
          assert.equal(isPidAlive(wNorm1.pid), true);
          assert.deepStrictEqual(
            adapter
              .getWorkerPoolStats()
              .managedProcesses.map((p) => p.pid)
              .sort((a, b) => a - b),
            [wNorm1.pid, wAuth2.pid].sort((a, b) => a - b),
          );

          // Idle eviction must terminate and remove auth2's isolated lease and the shared lease cleanly.
          const evicted = await adapter.evictIdleWorkers(0);
          assert.equal(evicted.evictedCount, 2);
          assert.equal(isPidAlive(wAuth2.pid), false);
          assert.equal(isPidAlive(wNorm1.pid), false);
          assert.equal(closedWorkers.has(wAuth2.workerId), true);
          assert.equal(closedWorkers.has(wNorm1.workerId), true);
          assert.equal(adapter.getWorkerPoolStats().managedProcesses.length, 0);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );
});
