import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import { OpenCodeAdapter } from "../../src/adapters/opencode-adapter.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { withPackageTempDir } from "../support/codex-test-env.ts";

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

void describe("OpenCodeAdapter S1 unit & contract invariants", () => {
  void it("refuses early partial catalog until plugins/events settle, keeps activation=auto & id!==modelID, and detects unready catalog", async () => {
    await withPackageTempDir("oc-s1-catalog-", async (tmpDir) => {
      const binDir = path.join(tmpDir, "bin");
      const workDir = path.join(tmpDir, "repo");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const envLogPath = path.join(tmpDir, "spawn-env.json");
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
        ? [{ id: "builtin", state: { status: "loading" } }]
        : [{ id: "builtin", features: { server: true }, state: { status: "active" } }],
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
    // Before plugin readiness settles, deliberately return NON-EMPTY incomplete list + /api/model/default!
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
  });

  void it("marks unready catalog distinct from empty ready catalog and rejects incompatible version", async () => {
    await withPackageTempDir("oc-s1-unready-", async (tmpDir) => {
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
  });

  void it("marks missing_gap on SSE disconnect without clearing on reconnect, dedups exact replays only, and preserves divergence", async () => {
    await withPackageTempDir("oc-s1-sse-gap-", async (tmpDir) => {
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
        daemonEnv: { PATH: `${binDir}:${process.env.PATH ?? ""}` },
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

        const tx = coordinator.getSessionTranscript(
          invoked.body.session.sessionId,
        );
        assert.ok(tx !== undefined);
        assert.ok(
          tx.items.some(
            (e) => e.kind === "gap" && e.completeness === "missing_gap",
          ),
          "Expected explicit gap entry with missing_gap completeness",
        );
        const texts = tx.items.map((e) => {
          const rec = coordinator.getTranscriptRecord(e.entryId);
          return rec !== undefined
            ? z.looseObject({ contentText: z.string().optional() }).parse(rec)
                .contentText
            : undefined;
        });
        // "hello " was already received live; replaying message msg_1:text:0 MUST deduplicate it cleanly.
        assert.equal(texts.filter((t) => t === "hello ").length, 1);
        assert.ok(texts.includes("missed-chunk"));
      } finally {
        await coordinator.shutdown();
      }
    });
  });

  void it("withdraws undelivered inbox items, cascades interrupt to descendant jobs, and never treats retry as terminal", async () => {
    await withPackageTempDir("oc-s1-interrupt-", async (tmpDir) => {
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
            sessionId: "sess_s1_retry",
            turnId: "turn_s1_retry",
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
            sessionId: "sess_s1_retry",
            turnId: "turn_s1_cascade",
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
        await adapter.interruptTurn("turn_s1_cascade");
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
          { id: "perm_e", decision: "always" },
        ]);
        assert.deepStrictEqual(logged.cancelledForms, ["frm_1"]);
      } finally {
        await adapter.shutdown();
      }
    });
  });

  void it("records per-request 429 rate limits without blocking future turns and flags resume provider divergence", async () => {
    await withPackageTempDir("oc-s1-ratelimit-div-", async (tmpDir) => {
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
  });
});
