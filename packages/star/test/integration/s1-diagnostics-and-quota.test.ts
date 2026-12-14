import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { buildIsolatedPathWithoutHarnesses } from "../support/codex-test-env.ts";
import {
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseJson<T>(raw: string): {
  readonly data: T;
  readonly kind: string;
  readonly variant?: string;
} {
  return JSON.parse(raw) as {
    readonly data: T;
    readonly kind: string;
    readonly variant?: string;
  };
}

function writeExecutableScript(filePath: string, body: string): void {
  writeFileSync(filePath, body, { encoding: "utf8", mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function installDirAwareMcodeScript(
  binDir: string,
  options: {
    readonly probeLogPath?: string;
    readonly quotaScenario?: "rate_limit_then_ok";
    readonly gateFilePath?: string;
  } = {},
): void {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const path = require("node:path");

const probeLogPath = ${JSON.stringify(options.probeLogPath ?? null)};
const gateFilePath = ${JSON.stringify(options.gateFilePath ?? null)};
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}

let sessionCounter = 0;
let turnCounter = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
    return;
  }
  if (req.method === "session/new" || req.method === "session/load") {
    sessionCounter += 1;
    const reqCwd = req.params?.cwd ?? process.cwd();
    const realCwd = fs.existsSync(reqCwd) ? fs.realpathSync(reqCwd) : reqCwd;
    if (probeLogPath) {
      fs.appendFileSync(probeLogPath, "mcode:" + realCwd + "\\n", "utf8");
    }
    const baseName = path.basename(realCwd);
    const modelId = baseName === "project-a"
      ? "project-a/model-alpha"
      : baseName === "project-b"
        ? "project-b/model-beta"
        : "default-dir/model-root";
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: "mcode_ses_" + String(sessionCounter),
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: modelId,
            options: [{ value: modelId, name: modelId }],
          },
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "low",
            options: [{ value: "low", name: "low" }, { value: "high", name: "high" }],
          },
        ],
      },
    });
    return;
  }
  if (req.method === "session/prompt") {
    turnCounter += 1;
    const sid = req.params?.sessionId ?? "mcode_ses_1";
    const text = req.params?.prompt?.[0]?.text ?? "";
    const triggerRateLimit =
      gateFilePath !== null &&
      fs.existsSync(gateFilePath) &&
      text.includes("hit-429");
    if (triggerRateLimit) {
      send({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32029, message: "429 Too Many Requests from upstream" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "MCODE_OK:" + text },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: { stopReason: "end_turn" },
    });
    return;
  }
  if (req.method === "session/close" || req.method === "session/cancel") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`;
  writeExecutableScript(path.join(binDir, "mcode"), script);
}

function installQuotaCodexScript(
  binDir: string,
  options: { readonly modeFilePath: string },
): void {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const modeFilePath = ${JSON.stringify(options.modeFilePath)};
const readMode = () => (fs.existsSync(modeFilePath) ? fs.readFileSync(modeFilePath, "utf8").trim() : "ok");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({ jsonrpc: "2.0", id: req.id, result: { userAgent: "codex-cli/0.177.0" } });
    return;
  }
  if (req.method === "account/read") {
    send({ jsonrpc: "2.0", id: req.id, result: { account: { email: "user@example.com" }, requiresOpenaiAuth: true } });
    return;
  }
  if (req.method === "config/read") {
    send({ jsonrpc: "2.0", id: req.id, result: { config: { model_provider: "openai" } } });
    return;
  }
  if (req.method === "model/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        data: [
          { id: "gpt-5-codex", displayName: "GPT-5 Codex", supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }], defaultReasoningEffort: "low" },
        ],
        nextCursor: null,
      },
    });
    return;
  }
  if (req.method === "account/rateLimits/read") {
    const mode = readMode();
    if (mode === "auth_failed") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: 401, message: "401 Unauthorized from codex quota RPC" } });
      return;
    }
    if (mode === "rate_limited") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: 429, message: "429 Too Many Requests from codex quota RPC" } });
      return;
    }
    if (mode === "probe_failed") {
      send({ jsonrpc: "2.0", id: req.id, error: { code: -32603, message: "Internal codex quota RPC crash" } });
      return;
    }
    if (mode === "no_data") {
      send({ jsonrpc: "2.0", id: req.id, result: { rateLimits: {} } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        rateLimits: {
          limitId: "codex",
          primary: { windowDurationMins: 300, usedPercent: 25, resetsAt: "2026-12-14T12:00:00.000Z" },
        },
      },
    });
  }
});
`;
  writeExecutableScript(path.join(binDir, "codex"), script);
}

function installSlowAgyScript(
  binDir: string,
  options: { readonly markerPath: string; readonly delayMs?: number },
): void {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");

const markerPath = ${JSON.stringify(options.markerPath)};
const delayMs = ${String(options.delayMs ?? 4000)};
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("agy 1.5.30\\n");
  process.exit(0);
}
if (args[0] === "usage") {
  fs.appendFileSync(markerPath, "usage_start\\n", "utf8");
  const timer = setTimeout(() => {
    process.stdout.write(JSON.stringify({
      command: { output: JSON.stringify({ modelConfig: { clientModelSorts: [] } }) }
    }) + "\\n");
    process.exit(0);
  }, delayMs);
  process.on("SIGTERM", () => {
    clearTimeout(timer);
    process.exit(0);
  });
  return;
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}
let timer = null;
process.on("SIGTERM", () => {
  if (timer) clearTimeout(timer);
  process.exit(0);
});
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "agy", version: "1.5.30" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
    return;
  }
  if (req.method === "session/new") {
    fs.appendFileSync(markerPath, "probe_start\\n", "utf8");
    timer = setTimeout(() => {
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          sessionId: "agy_slow_1",
          configOptions: [
            { id: "model", category: "model", type: "select", currentValue: "google/gemini-pro", options: [{ value: "google/gemini-pro", name: "Gemini Pro" }] },
          ],
        },
      });
    }, delayMs);
    return;
  }
  if (req.method === "session/close") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`;
  writeExecutableScript(path.join(binDir, "agy"), script);
}

function installFakeOpenCodeGoScript(
  binDir: string,
  options: { readonly modeFilePath?: string } = {},
): void {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const modeFilePath = ${JSON.stringify(options.modeFilePath ?? null)};
const readMode = () => (modeFilePath && fs.existsSync(modeFilePath) ? fs.readFileSync(modeFilePath, "utf8").trim() : "ok");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("2.4.5\\n");
  process.exit(0);
}
const portFlagIdx = args.indexOf("--port");
const requestedPort = portFlagIdx >= 0 ? Number(args[portFlagIdx + 1]) : 0;
const password = process.env.OPENCODE_PASSWORD || "";
const authExpected = "Basic " + Buffer.from("opencode:" + password).toString("base64");

const server = http.createServer((req, res) => {
  if (req.headers.authorization !== authExpected) {
    res.writeHead(401).end("unauthorized");
    return;
  }
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (url.pathname === "/api/info") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
    return;
  }
  if (url.pathname === "/api/event") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.flushHeaders?.();
    res.write("data: " + JSON.stringify({ id: "oc_conn", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    return;
  }
  if (url.pathname === "/api/plugin") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "p1", name: "core", version: "1.0.0", state: { status: "active" } }] }));
    return;
  }
  if (url.pathname === "/api/provider") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "opencode-go", name: "OpenCode Go", env: [] },
        { id: "minimax-cn-coding-plan", name: "MiniMax CN", env: [] },
      ],
    }));
    return;
  }
  if (url.pathname === "/api/model") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "glm-5", modelID: "glm-5", providerID: "opencode-go", name: "GLM-5", enabled: true, capabilities: { reasoning: true }, status: "active" },
        { id: "MiniMax-M1", modelID: "MiniMax-M1", providerID: "minimax-cn-coding-plan", name: "MiniMax-M1", enabled: true, capabilities: { reasoning: true }, status: "active" },
      ],
    }));
    return;
  }
  if (url.pathname === "/api/experimental/usage/limits") {
    const mode = readMode();
    if (mode === "401") {
      res.writeHead(401).end("unauthorized");
      return;
    }
    if (mode === "429") {
      res.writeHead(429).end("rate limited");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: {
        go: {
          rolling: { percent: 18, limited: false, resetsAt: Date.parse("2026-12-14T10:00:00.000Z") },
        },
      },
    }));
    return;
  }
  res.writeHead(404).end();
});
server.listen(Number.isFinite(requestedPort) ? requestedPort : 0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + String(addr.port) }) + "\\n");
});
process.on("SIGTERM", () => {
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
});
`;
  writeExecutableScript(path.join(binDir, "opencode"), script);
}

async function startTempHubProxy(options: {
  readonly rootDir: string;
  readonly name: string;
  readonly ingestToken: string;
  readonly readToken: string;
}) {
  const hubDbPath = path.join(options.rootDir, `${options.name}.sqlite`);
  const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const hubProc = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", hubEntry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: hubDbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const realHubUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Hub start timeout")),
      10_000,
    );
    const rl = createInterface({ input: hubProc.stdout });
    rl.on("line", (line) => {
      const m = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(m[1]);
      }
    });
  });

  let down = false;
  const proxyServer = http.createServer(async (req, res) => {
    if (down) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ code: "HUB_DOWN", message: "Hub down for test" }),
      );
      return;
    }
    const targetUrl = new URL(req.url ?? "/", realHubUrl);
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") {
        headers[k] = v;
      }
    }
    const upstream = await fetch(targetUrl, {
      method: req.method ?? "GET",
      headers,
      ...(body !== undefined && req.method !== "GET" && req.method !== "HEAD"
        ? { body }
        : {}),
    });
    res.writeHead(
      upstream.status,
      Object.fromEntries(upstream.headers.entries()),
    );
    const ab = await upstream.arrayBuffer();
    res.end(Buffer.from(ab));
  });
  await new Promise<void>((resolve) =>
    proxyServer.listen(0, "127.0.0.1", resolve),
  );
  const addr = proxyServer.address();
  assert.ok(addr !== null && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    baseUrl,
    setDown(value: boolean) {
      down = value;
    },
    async stop() {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      hubProc.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (hubProc.exitCode !== null) return resolve();
        hubProc.once("close", () => resolve());
        setTimeout(() => {
          try {
            hubProc.kill("SIGKILL");
          } catch {
            // Already exited.
          }
          resolve();
        }, 2000).unref();
      });
    },
  };
}

void describe("S1 Diagnostics, Directory Isolation, and Quota Refresh Contracts", () => {
  void it("keeps daemon status and doctor --no-refresh strictly passive across cold stopped, cold running, warm cached, and persisted stopped states", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_DISABLE_AGY_QUOTA: "0",
        },
      },
      async (envCtx) => {
        const probeLogPath = path.join(envCtx.rootDir, "probes.log");
        installDirAwareMcodeScript(envCtx.binDir, { probeLogPath });

        // 1. Cold stopped node: stateDir doesn't exist yet; daemon status & doctor --no-refresh never start daemon or create SQLite.
        const coldStatusCli = await runSourceCliCommand({
          args: ["daemon", "status", "--json"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldStatusCli.exitCode, 0, coldStatusCli.stderr);
        const coldStatus = parseJson<{ readonly running: boolean }>(
          coldStatusCli.stdout,
        ).data;
        assert.equal(coldStatus.running, false);

        const coldDoctorCli = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--json"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldDoctorCli.exitCode, 0, coldDoctorCli.stderr);
        const coldDoctor = parseJson<{
          readonly ok: boolean;
          readonly daemonRunning: boolean;
          readonly snapshotAvailable: boolean;
          readonly snapshotStatus: string;
          readonly snapshotMessage?: string;
          readonly diagnostics?: unknown;
          readonly harnessesSummary?: { readonly probeTriggered: boolean };
          readonly storageCheck?: { readonly dbExists: boolean };
        }>(coldDoctorCli.stdout).data;
        assert.equal(coldDoctor.ok, false);
        assert.equal(coldDoctor.daemonRunning, false);
        assert.equal(coldDoctor.snapshotAvailable, false);
        assert.equal(coldDoctor.snapshotStatus, "missing_daemon_stopped");
        assert.equal(coldDoctor.diagnostics, undefined);
        assert.equal(coldDoctor.harnessesSummary?.probeTriggered, false);
        assert.equal(coldDoctor.storageCheck?.dbExists, false);
        assert.match(coldDoctor.snapshotMessage ?? "", /not running/iu);
        assert.equal(
          existsSync(path.join(envCtx.stateDir, "star.sqlite")),
          false,
        );
        assert.equal(existsSync(probeLogPath), false);

        // SDK doctor({ refresh: false }) on cold stopped state matches CLI identically.
        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        const coldDoctorSdk = await sdk.doctor({ refresh: false });
        assert.equal(coldDoctorSdk.daemonRunning, false);
        assert.equal(coldDoctorSdk.snapshotAvailable, false);
        assert.equal(
          existsSync(path.join(envCtx.stateDir, "star.sqlite")),
          false,
        );
        assert.equal(existsSync(probeLogPath), false);

        // Cold node: invalid explicit cwd on list / listSessions must reject BEFORE connecting or starting daemon.
        const coldRegularFile = path.join(envCtx.rootDir, "cold-file.txt");
        writeFileSync(coldRegularFile, "plain file", "utf8");
        for (const badColdCwd of [
          path.join(envCtx.rootDir, "no-such-cold-dir"),
          coldRegularFile,
        ]) {
          await assert.rejects(
            () => sdk.listSessions({ cwd: badColdCwd }),
            (err) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_CWD" &&
              err.status === 422,
          );
          const badListCli = await runSourceCliCommand({
            args: ["list", "--cwd", badColdCwd],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(badListCli.exitCode, 1);
          assert.equal(
            parseJson<{ readonly code: string }>(badListCli.stderr).data.code,
            "INVALID_CWD",
          );
          const statusAfterBadList = await sdk.getDaemonStatus();
          assert.equal(statusAfterBadList.running, false);
          assert.equal(
            existsSync(path.join(envCtx.stateDir, "star.sqlite")),
            false,
          );
        }

        // STAR_MANAGED=1 guard across SDK and CLI commands with zero side effects.
        assert.throws(
          () =>
            createStarClient({
              cwd: envCtx.repoDir,
              env: { ...envCtx.env, STAR_MANAGED: "1" },
            }),
          (err) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );

        // 2. Start daemon explicitly -> cold running daemon doctor --no-refresh never probes harnesses and reports missing snapshot.
        const started = await sdk.startDaemon();
        assert.equal(started.running, true);
        assert.equal(existsSync(probeLogPath), false);

        const runningColdDoctor = await sdk.doctor({ refresh: false });
        assert.equal(runningColdDoctor.ok, false);
        assert.equal(runningColdDoctor.daemonRunning, true);
        assert.equal(runningColdDoctor.snapshotAvailable, false);
        assert.equal(runningColdDoctor.snapshotStatus, "missing_cold_cache");
        assert.equal(runningColdDoctor.harnessesSummary?.probeTriggered, false);
        assert.equal(runningColdDoctor.harnessesSummary?.harnesses.length, 0);
        assert.match(runningColdDoctor.snapshotMessage ?? "", /star doctor/iu);
        assert.equal(existsSync(probeLogPath), false);

        // 3. Explicit active doctor probes once and caches per directory; follow-up doctor --no-refresh reuses cache without spawning.
        const liveDoctor = await sdk.doctor({ refresh: true });
        assert.equal(liveDoctor.ok, true);
        assert.equal(liveDoctor.daemonRunning, true);
        assert.equal(liveDoctor.snapshotAvailable, true);
        assert.equal(liveDoctor.snapshotStatus, "live");
        assert.equal(liveDoctor.harnessesSummary?.probeTriggered, true);
        assert.equal(existsSync(probeLogPath), true);

        writeFileSync(probeLogPath, "", "utf8");
        const cachedDoctor = await sdk.doctor({ refresh: false });
        assert.equal(cachedDoctor.ok, true);
        assert.equal(cachedDoctor.snapshotAvailable, true);
        assert.equal(cachedDoctor.snapshotStatus, "cached");
        assert.equal(cachedDoctor.harnessesSummary?.probeTriggered, false);
        assert.equal(readFileSync(probeLogPath, "utf8"), "");

        // 4. Stop daemon -> doctor --no-refresh reads persisted snapshot without restarting daemon or spawning harnesses.
        await envCtx.stopDaemonGracefully();
        writeFileSync(probeLogPath, "", "utf8");
        const stoppedPersisted = await sdk.doctor({ refresh: false });
        assert.equal(stoppedPersisted.ok, false);
        assert.equal(stoppedPersisted.daemonRunning, false);
        assert.equal(stoppedPersisted.snapshotAvailable, true);
        assert.equal(stoppedPersisted.snapshotStatus, "persisted_stale");
        assert.equal(
          stoppedPersisted.observedCwd,
          realpathSync(envCtx.repoDir),
        );
        assert.equal(stoppedPersisted.observedAt, liveDoctor.observedAt);
        assert.ok(stoppedPersisted.diagnostics !== undefined);
        assert.equal(readFileSync(probeLogPath, "utf8"), "");

        // Stopped daemon queried for an unprobed directory MUST report missing_daemon_stopped, never borrow repoDir's snapshot.
        const unprobedDir = path.join(envCtx.rootDir, "project-b-unprobed");
        mkdirSync(unprobedDir, { recursive: true });
        const stoppedUnprobed = await sdk.doctor({
          cwd: unprobedDir,
          refresh: false,
        });
        assert.equal(stoppedUnprobed.ok, false);
        assert.equal(stoppedUnprobed.daemonRunning, false);
        assert.equal(stoppedUnprobed.snapshotAvailable, false);
        assert.equal(stoppedUnprobed.snapshotStatus, "missing_daemon_stopped");
        assert.equal(stoppedUnprobed.observedCwd, realpathSync(unprobedDir));
        assert.equal(stoppedUnprobed.harnessesSummary?.harnesses.length, 0);
        assert.equal(stoppedUnprobed.diagnostics, undefined);
        assert.equal(readFileSync(probeLogPath, "utf8"), "");

        const afterStopStatus = await sdk.getDaemonStatus();
        assert.equal(afterStopStatus.running, false);
      },
    );
  });

  void it("isolates models/doctor observations per directory, rejects explicit invalid cwd, reports observedCwd/nodeReportedCwd, and enforces mutual-exclusion flags", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_HUB_SYNC_INTERVAL_MS: "80",
        },
      },
      async (envCtx) => {
        const probeLogPath = path.join(envCtx.rootDir, "dir-probes.log");
        installDirAwareMcodeScript(envCtx.binDir, { probeLogPath });
        const hub = await startTempHubProxy({
          rootDir: envCtx.rootDir,
          name: "dirhub",
          ingestToken: "dir-ingest-tok",
          readToken: "dir-read-tok",
        });

        try {
          const projectA = path.join(envCtx.rootDir, "project-a");
          const projectB = path.join(envCtx.rootDir, "project-b");
          const projectC = path.join(envCtx.rootDir, "project-c");
          const regularFile = path.join(envCtx.rootDir, "not-a-dir.txt");
          mkdirSync(projectA, { recursive: true });
          mkdirSync(projectB, { recursive: true });
          mkdirSync(projectC, { recursive: true });
          writeFileSync(regularFile, "plain file", "utf8");

          const hubEnv = {
            ...envCtx.env,
            STAR_HUB_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: "dir-ingest-tok",
          };

          // Start daemon in repoDir so background Hub telemetry warms up on repoDir.
          const startRes = await spawnCliProcess({
            executable: process.execPath,
            prefix: [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              path.join(packageRoot, "src", "cli.ts"),
            ],
            args: ["daemon", "start", "--json"],
            cwd: envCtx.repoDir,
            env: hubEnv,
          });
          assert.equal(startRes.exitCode, 0, startRes.stderr);

          // Wait briefly for telemetry warmup to record nodeReportedCwd on daemon's startup dir.
          const sdk = createStarClient({ cwd: envCtx.repoDir, env: hubEnv });
          let reportedCwdObserved: string | undefined;
          const deadline = Date.now() + 8000;
          while (Date.now() < deadline) {
            const modelsProbe = await sdk.listModels({
              cwd: projectA,
              refresh: false,
            });
            if (modelsProbe.nodeReportedCwd !== undefined) {
              reportedCwdObserved = modelsProbe.nodeReportedCwd;
              break;
            }
            await new Promise((r) => setTimeout(r, 50));
          }
          assert.equal(reportedCwdObserved, realpathSync(envCtx.repoDir));

          // Query models for projectA vs projectB: strictly distinct models and observedCwd.
          const modelsA = await sdk.listModels({
            cwd: projectA,
            refresh: false,
          });
          const modelsB = await sdk.listModels({
            cwd: projectB,
            refresh: false,
          });
          assert.equal(modelsA.observedCwd, realpathSync(projectA));
          assert.equal(modelsA.nodeReportedCwd, realpathSync(envCtx.repoDir));
          assert.ok(modelsA.observedAt.length > 0);
          assert.ok(
            modelsA.models.some((m) => m.model === "project-a/model-alpha"),
          );
          assert.equal(
            modelsA.models.some((m) => m.model === "project-b/model-beta"),
            false,
          );

          assert.equal(modelsB.observedCwd, realpathSync(projectB));
          assert.equal(modelsB.nodeReportedCwd, realpathSync(envCtx.repoDir));
          assert.ok(
            modelsB.models.some((m) => m.model === "project-b/model-beta"),
          );
          assert.equal(
            modelsB.models.some((m) => m.model === "project-a/model-alpha"),
            false,
          );

          const textModelsB = await runSourceCliCommand({
            args: ["models", "--cwd", projectB, "--output", "text"],
            cwd: envCtx.repoDir,
            env: hubEnv,
          });
          assert.equal(textModelsB.exitCode, 0, textModelsB.stderr);
          assert.ok(
            textModelsB.stdout.includes(
              `ObservedCwd: ${realpathSync(projectB)}`,
            ),
          );
          assert.ok(
            textModelsB.stdout.includes(
              `NodeReportedCwd: ${realpathSync(envCtx.repoDir)}`,
            ),
          );

          // Unprobed projectC stays cold on doctor --no-refresh even though projectA/B and warmTelemetry ran.
          const coldC = await sdk.doctor({ cwd: projectC, refresh: false });
          assert.equal(coldC.snapshotAvailable, false);
          assert.equal(coldC.snapshotStatus, "missing_cold_cache");
          assert.equal(coldC.observedCwd, realpathSync(projectC));

          // Explicit invalid --cwd (missing path or regular file) MUST fail loudly with INVALID_CWD, never fall back.
          const missingDir = path.join(envCtx.rootDir, "does-not-exist");
          for (const badCwd of [missingDir, regularFile]) {
            await assert.rejects(
              () => sdk.listModels({ cwd: badCwd }),
              (err) => isStarClientError(err) && err.code === "INVALID_CWD",
            );
            await assert.rejects(
              () => sdk.doctor({ cwd: badCwd, refresh: false }),
              (err) => isStarClientError(err) && err.code === "INVALID_CWD",
            );
            await assert.rejects(
              () => sdk.listSessions({ cwd: badCwd }),
              (err) => isStarClientError(err) && err.code === "INVALID_CWD",
            );

            for (const cliArgs of [
              ["models", "--cwd", badCwd],
              ["doctor", "--cwd", badCwd],
              ["doctor", "--no-refresh", "--cwd", badCwd],
              ["list", "--cwd", badCwd],
            ]) {
              const cliBad = await runSourceCliCommand({
                args: cliArgs,
                cwd: envCtx.repoDir,
                env: hubEnv,
              });
              assert.equal(
                cliBad.exitCode,
                1,
                `Expected exit 1 for ${cliArgs.join(" ")}`,
              );
              const body = parseJson<{ readonly code: string }>(cliBad.stderr);
              assert.equal(body.data.code, "INVALID_CWD");
            }
          }

          // Mutually exclusive flags must exit with usage code 2 before execution.
          for (const badArgs of [
            ["models", "--refresh", "--no-refresh"],
            ["doctor", "--refresh", "--no-refresh"],
            ["quota", "--refresh", "--no-refresh"],
            ["list", "--all-repos", "--cwd", projectA],
            ["list", "--all", "--cwd", projectA],
          ]) {
            const res = await runSourceCliCommand({
              args: badArgs,
              cwd: envCtx.repoDir,
              env: hubEnv,
            });
            assert.equal(
              res.exitCode,
              2,
              `Expected usage failure exit=2 for ${badArgs.join(" ")}, got ${String(res.exitCode)} stderr=${res.stderr}`,
            );
          }

          // Probe doctor actively for both projectA and projectB, then stop daemon and verify per-dir persisted isolation.
          const liveDocA = await sdk.doctor({ cwd: projectA, refresh: true });
          const liveDocB = await sdk.doctor({ cwd: projectB, refresh: true });
          assert.equal(liveDocA.snapshotAvailable, true);
          assert.equal(liveDocA.observedCwd, realpathSync(projectA));
          assert.equal(liveDocB.snapshotAvailable, true);
          assert.equal(liveDocB.observedCwd, realpathSync(projectB));

          await envCtx.stopDaemonGracefully();

          const stoppedDocA = await sdk.doctor({
            cwd: projectA,
            refresh: false,
          });
          assert.equal(stoppedDocA.daemonRunning, false);
          assert.equal(stoppedDocA.snapshotAvailable, true);
          assert.equal(stoppedDocA.snapshotStatus, "persisted_stale");
          assert.equal(stoppedDocA.observedCwd, realpathSync(projectA));
          assert.equal(stoppedDocA.observedAt, liveDocA.observedAt);
          assert.equal(
            stoppedDocA.nodeReportedCwd,
            realpathSync(envCtx.repoDir),
          );
          assert.ok((stoppedDocA.harnessesSummary?.harnesses.length ?? 0) > 0);

          const stoppedDocB = await sdk.doctor({
            cwd: projectB,
            refresh: false,
          });
          assert.equal(stoppedDocB.daemonRunning, false);
          assert.equal(stoppedDocB.snapshotAvailable, true);
          assert.equal(stoppedDocB.snapshotStatus, "persisted_stale");
          assert.equal(stoppedDocB.observedCwd, realpathSync(projectB));
          assert.equal(stoppedDocB.observedAt, liveDocB.observedAt);
          assert.equal(
            stoppedDocB.nodeReportedCwd,
            realpathSync(envCtx.repoDir),
          );
          assert.ok((stoppedDocB.harnessesSummary?.harnesses.length ?? 0) > 0);

          const stoppedDocC = await sdk.doctor({
            cwd: projectC,
            refresh: false,
          });
          assert.equal(stoppedDocC.daemonRunning, false);
          assert.equal(stoppedDocC.snapshotAvailable, false);
          assert.equal(stoppedDocC.snapshotStatus, "missing_daemon_stopped");
          assert.equal(stoppedDocC.observedCwd, realpathSync(projectC));
          assert.equal(
            stoppedDocC.nodeReportedCwd,
            realpathSync(envCtx.repoDir),
          );
          assert.ok(stoppedDocC.nodeReportedAt !== undefined);
          assert.equal(stoppedDocC.harnessesSummary?.harnesses.length, 0);
          assert.equal(stoppedDocC.diagnostics, undefined);
        } finally {
          await envCtx.stopDaemonGracefully();
          await hub.stop();
        }
      },
    );
  });

  void it("reports accurate active doctor health breakdown, 0644 permission warnings, 4-state config without secret leaks, and isolated two-hub archive states", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_HUB_SYNC_INTERVAL_MS: "80",
        },
      },
      async (envCtx) => {
        // 1. All harnesses unavailable while disk has plenty of space: ok must be false, canDispatch false.
        const emptyRoot = path.join(envCtx.rootDir, "empty-path-root");
        mkdirSync(emptyRoot, { recursive: true });
        const emptyPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          emptyRoot,
        );
        const noHarnessEnv = {
          ...envCtx.env,
          PATH: emptyPath,
        };
        const noHarnessDocRes = await runSourceCliCommand({
          args: ["doctor", "--json"],
          cwd: envCtx.repoDir,
          env: noHarnessEnv,
        });
        assert.equal(noHarnessDocRes.exitCode, 0, noHarnessDocRes.stderr);
        const noHarnessDoc = parseJson<{
          readonly ok: boolean;
          readonly overallStatus: string;
          readonly harnessesSummary: {
            readonly readyCount: number;
            readonly unavailableCount: number;
            readonly canDispatch: boolean;
          };
          readonly storageCheck: { readonly capacityBlocked: boolean };
        }>(noHarnessDocRes.stdout).data;
        assert.equal(noHarnessDoc.storageCheck.capacityBlocked, false);
        assert.equal(noHarnessDoc.harnessesSummary.readyCount, 0);
        assert.ok(noHarnessDoc.harnessesSummary.unavailableCount >= 4);
        assert.equal(noHarnessDoc.harnessesSummary.canDispatch, false);
        assert.equal(noHarnessDoc.overallStatus, "unhealthy");
        assert.equal(noHarnessDoc.ok, false);
        await envCtx.stopDaemonGracefully();

        // 2. Two real Hubs (hubA offline backlog + earlier ack/heartbeat, hubB healthy default) + 0644 warning + 4-state config.
        installDirAwareMcodeScript(envCtx.binDir, {});
        const tokenA = "SECRET_TOKEN_ALPHA_998877";
        const tokenB = "SECRET_TOKEN_BRAVO_554433";
        const callerToken = "SECRET_CALLER_TOKEN_112233";
        const readTokenEnv = "SECRET_READ_TOKEN_445566";
        const hubA = await startTempHubProxy({
          rootDir: envCtx.rootDir,
          name: "huba",
          ingestToken: tokenA,
          readToken: "hub-a-read-secret",
        });
        const hubB = await startTempHubProxy({
          rootDir: envCtx.rootDir,
          name: "hubb",
          ingestToken: tokenB,
          readToken: "hub-b-read-secret",
        });

        try {
          const setupA = await runSourceCliCommand({
            args: [
              "setup",
              "--hub-url",
              hubA.baseUrl,
              "--token-stdin",
              "--json",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: `${tokenA}\n`,
          });
          assert.equal(setupA.exitCode, 0, setupA.stderr);

          // Run turn 1 to Hub A while online to confirm lastFactAckAt + lastHeartbeatAt.
          const invA1 = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "default-dir/model-root",
              "--workspace",
              "inherit",
              "-p",
              "hub-a-ack",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(invA1.exitCode, 0, invA1.stderr);
          const sidA1 = parseJson<{ readonly sessionId: string }>(invA1.stdout)
            .data.sessionId;

          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          const deadline = Date.now() + 8000;
          let seenAck = false;
          while (Date.now() < deadline) {
            const doc = await sdk.doctor({ refresh: false });
            const stA = doc.archiveSummary?.hubs.find(
              (h) => h.hubUrl === hubA.baseUrl,
            );
            if (
              stA?.lastFactAckAt !== undefined &&
              stA.lastHeartbeatAt !== undefined &&
              stA.pendingCount === 0
            ) {
              seenAck = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }
          assert.equal(
            seenAck,
            true,
            "Expected Hub A to confirm turn 1 and record timestamps",
          );

          // Bring Hub A down, queue turn 2 backlog + error, then switch default Hub to healthy Hub B.
          hubA.setDown(true);
          const invA2 = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "default-dir/model-root",
              "--workspace",
              "inherit",
              "-p",
              "hub-a-backlog",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(invA2.exitCode, 0, invA2.stderr);
          const sidA2 = parseJson<{ readonly sessionId: string }>(invA2.stdout)
            .data.sessionId;

          const waitErrDeadline = Date.now() + 8000;
          while (Date.now() < waitErrDeadline) {
            const doc = await sdk.doctor({ refresh: false });
            const stA = doc.archiveSummary?.hubs.find(
              (h) => h.hubUrl === hubA.baseUrl,
            );
            if (stA?.lastSyncError !== undefined && stA.pendingCount > 0) {
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }

          const setupB = await runSourceCliCommand({
            args: [
              "setup",
              "--hub-url",
              hubB.baseUrl,
              "--token-stdin",
              "--json",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: `${tokenB}\n`,
          });
          assert.equal(setupB.exitCode, 0, setupB.stderr);

          // Simulate unapplied manual edit + overly broad 0644 permissions on config.json.
          const configPath = path.join(envCtx.stateDir, "config.json");
          const parsedCfg = JSON.parse(readFileSync(configPath, "utf8")) as {
            readonly schemaVersion: 1;
            readonly nodeId?: string;
            readonly defaultHubUrl: string | null;
            readonly hubs: Record<
              string,
              { ingestToken: string; updatedAt: string }
            >;
            readonly updatedAt: string;
          };
          const editedCfg = {
            ...parsedCfg,
            hubs: {
              ...parsedCfg.hubs,
              "http://127.0.0.1:65431": {
                ingestToken: tokenB,
                updatedAt: new Date().toISOString(),
              },
            },
          };
          writeFileSync(
            configPath,
            `${JSON.stringify(editedCfg, null, 2)}\n`,
            "utf8",
          );
          chmodSync(configPath, 0o644);

          const callerEnv = {
            ...envCtx.env,
            STAR_HUB_URL: "http://127.0.0.1:5999",
            STAR_HUB_INGEST_TOKEN: callerToken,
            STAR_HUB_READ_TOKEN: readTokenEnv,
          };
          const docJsonRes = await runSourceCliCommand({
            args: ["doctor", "--json"],
            cwd: envCtx.repoDir,
            env: callerEnv,
          });
          assert.equal(docJsonRes.exitCode, 0, docJsonRes.stderr);

          const docTextRes = await runSourceCliCommand({
            args: ["doctor", "--output", "text"],
            cwd: envCtx.repoDir,
            env: callerEnv,
          });
          assert.equal(docTextRes.exitCode, 0, docTextRes.stderr);

          // Zero token / fragment leakage anywhere in JSON or text.
          for (const secret of [tokenA, tokenB, callerToken, readTokenEnv]) {
            assert.equal(docJsonRes.stdout.includes(secret), false);
            assert.equal(docJsonRes.stdout.includes(secret.slice(0, 8)), false);
            assert.equal(docJsonRes.stdout.includes(secret.slice(-8)), false);
            assert.equal(docTextRes.stdout.includes(secret), false);
            assert.equal(docTextRes.stdout.includes(secret.slice(0, 8)), false);
            assert.equal(docTextRes.stdout.includes(secret.slice(-8)), false);
          }

          const report = parseJson<{
            readonly ok: boolean;
            readonly overallStatus: string;
            readonly storageCheck: {
              readonly configPermissionsTooBroad: boolean;
              readonly configPermissionsMode?: string;
              readonly warnings: readonly string[];
            };
            readonly configReport: {
              readonly persisted: {
                readonly state: string;
                readonly configuredHubUrls: readonly string[];
              };
              readonly callerEnv: {
                readonly hubUrl?: string;
                readonly hasIngestToken: boolean;
                readonly hasReadToken: boolean;
                readonly differsFromEffective: boolean;
              };
              readonly effective: {
                readonly source: string;
                readonly archiveHubUrl?: string;
              };
              readonly hasPendingConfigChanges: boolean;
            };
            readonly archiveSummary: {
              readonly defaultHubUrl?: string;
              readonly hubs: readonly {
                readonly hubUrl: string;
                readonly isDefault?: boolean;
                readonly authState: string;
                readonly pendingCount: number;
                readonly lastFactAckAt?: string;
                readonly lastHeartbeatAt?: string;
                readonly lastSyncError?: string;
              }[];
            };
          }>(docJsonRes.stdout).data;

          assert.equal(report.ok, true);
          assert.equal(report.overallStatus, "degraded");
          assert.equal(report.storageCheck.configPermissionsTooBroad, true);
          assert.equal(report.storageCheck.configPermissionsMode, "0644");
          assert.ok(
            report.storageCheck.warnings.some((w) => w.includes("0644")),
          );
          assert.equal(report.configReport.hasPendingConfigChanges, true);
          assert.equal(
            report.configReport.persisted.configuredHubUrls.includes(
              "http://127.0.0.1:65431",
            ),
            true,
          );
          assert.equal(
            report.configReport.callerEnv.hubUrl,
            "http://127.0.0.1:5999",
          );
          assert.equal(report.configReport.callerEnv.hasIngestToken, true);
          assert.equal(report.configReport.callerEnv.hasReadToken, true);
          assert.equal(
            report.configReport.callerEnv.differsFromEffective,
            true,
          );
          assert.equal(report.configReport.effective.source, "persisted");
          assert.equal(
            report.configReport.effective.archiveHubUrl,
            hubB.baseUrl,
          );

          const hubStateA = report.archiveSummary.hubs.find(
            (h) => h.hubUrl === hubA.baseUrl,
          );
          const hubStateB = report.archiveSummary.hubs.find(
            (h) => h.hubUrl === hubB.baseUrl,
          );
          assert.equal(report.archiveSummary.defaultHubUrl, hubB.baseUrl);
          assert.equal(hubStateA?.isDefault, false);
          assert.ok((hubStateA?.pendingCount ?? 0) > 0);
          assert.ok(hubStateA?.lastFactAckAt !== undefined);
          assert.ok(hubStateA?.lastHeartbeatAt !== undefined);
          assert.ok(hubStateA?.lastSyncError !== undefined);
          assert.equal(hubStateB?.isDefault, true);
          assert.equal(hubStateB?.authState, "ok");
          assert.equal(hubStateB?.pendingCount, 0);
          assert.equal(hubStateB?.lastSyncError, undefined);

          assert.ok(docTextRes.stdout.includes("Warning:"));
          assert.ok(docTextRes.stdout.includes("ConfigPersisted:"));
          assert.ok(docTextRes.stdout.includes("ConfigCallerEnv:"));
          assert.ok(docTextRes.stdout.includes("ConfigEffective:"));
          assert.ok(docTextRes.stdout.includes("OutboxHub:"));
          assert.ok(docTextRes.stdout.includes("ArchiveScope:"));

          await sdk.closeSession({ sessionId: sidA1 });
          await sdk.closeSession({ sessionId: sidA2 });
          await sdk.gc({ idleMs: 0 });

          // Corrupt config.json (bare-token JSON syntax error & embedded credentials in hubs key) must never leak secrets.
          const bareSyntaxSecret = "TOP_SECRET_SYNTAX_9911";
          writeFileSync(
            configPath,
            `{"schemaVersion":1,"defaultHubUrl":null,"hubs":{"http://127.0.0.1:4310":{"ingestToken":${bareSyntaxSecret},"updatedAt":"2026-01-01T00:00:00.000Z"}},"updatedAt":"2026-01-01T00:00:00.000Z"}`,
            "utf8",
          );
          for (const args of [
            ["daemon", "status", "--json"],
            ["doctor", "--no-refresh", "--json"],
            ["doctor", "--no-refresh", "--output", "text"],
          ]) {
            const res = await runSourceCliCommand({
              args,
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(res.exitCode, 0, res.stderr);
            assert.equal(res.stdout.includes(bareSyntaxSecret), false);
            assert.equal(res.stdout.includes("TOP_SECRET"), false);
            assert.equal(res.stdout.includes('"estToken"'), false);
          }

          const embeddedSecret = "EMBEDDED_SECRET_7766";
          const badHubUrlKey = `http://admin:${embeddedSecret}@127.0.0.1:4310`;
          writeFileSync(
            configPath,
            JSON.stringify(
              {
                schemaVersion: 1,
                defaultHubUrl: null,
                hubs: {
                  [badHubUrlKey]: {
                    ingestToken: "tok_hidden_embedded",
                    updatedAt: "2026-01-01T00:00:00.000Z",
                  },
                },
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              null,
              2,
            ),
            "utf8",
          );
          for (const args of [
            ["daemon", "status", "--json"],
            ["doctor", "--no-refresh", "--json"],
            ["doctor", "--no-refresh", "--output", "text"],
          ]) {
            const res = await runSourceCliCommand({
              args,
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(res.exitCode, 0, res.stderr);
            assert.equal(res.stdout.includes(embeddedSecret), false);
            assert.equal(res.stdout.includes(badHubUrlKey), false);
            assert.equal(res.stdout.includes("tok_hidden_embedded"), false);
            assert.ok(res.stdout.includes("hubs[<invalid-url>]"));
          }
        } finally {
          await envCtx.stopDaemonGracefully();
          await Promise.all([hubA.stop(), hubB.stop()]);
        }
      },
    );
  });

  void it("preserves 429 rate-limit errors and valid watermarks across no_data and probe_failed quota refreshes without copying across providers or blocking dispatch", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_DISABLE_AGY_QUOTA: "0",
        },
      },
      async (envCtx) => {
        const rateLimitGatePath = path.join(envCtx.rootDir, "hit-429.gate");
        const codexModePath = path.join(envCtx.rootDir, "codex-quota.mode");
        const opencodeModePath = path.join(
          envCtx.rootDir,
          "opencode-quota.mode",
        );
        writeFileSync(rateLimitGatePath, "1\n", "utf8");
        writeFileSync(codexModePath, "ok\n", "utf8");
        writeFileSync(opencodeModePath, "ok\n", "utf8");

        installDirAwareMcodeScript(envCtx.binDir, {
          gateFilePath: rateLimitGatePath,
        });
        installQuotaCodexScript(envCtx.binDir, { modeFilePath: codexModePath });
        installFakeOpenCodeGoScript(envCtx.binDir, {
          modeFilePath: opencodeModePath,
        });

        // 1. Trigger a real 429 rate-limit on mcode turn.
        const rateLimitedTurn = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "default-dir/model-root",
            "--workspace",
            "inherit",
            "-p",
            "hit-429-first",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rateLimitedTurn.exitCode, 1);
        const rateLimitedMeta = JSON.parse(rateLimitedTurn.stderr) as {
          readonly data?: { readonly sessionId?: string };
        };
        const failedSessionId = rateLimitedMeta.data?.sessionId;

        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        const beforeRefresh = await sdk.getQuota({ refresh: false });
        const initialMcodeSnap = beforeRefresh.snapshots.find(
          (s) => s.harness === "mcode",
        );
        assert.ok(initialMcodeSnap !== undefined);
        assert.match(initialMcodeSnap.rateLimitError ?? "", /429/);

        // 2. Refresh all quotas: codex & opencode update valid windows; mcode is no_data and MUST preserve 429 untouched!
        const refreshed1 = await sdk.getQuota({ refresh: true });
        assert.equal(refreshed1.refreshed, true);
        const afterMcodeSnap = refreshed1.snapshots.find(
          (s) => s.harness === "mcode",
        );
        assert.equal(afterMcodeSnap?.snapshotId, initialMcodeSnap.snapshotId);
        assert.equal(afterMcodeSnap?.observedAt, initialMcodeSnap.observedAt);
        assert.match(afterMcodeSnap?.rateLimitError ?? "", /429/);

        const mcodeState1 = refreshed1.harnessStates.find(
          (s) => s.harness === "mcode",
        );
        assert.equal(mcodeState1?.lastRefreshOutcome, "no_data");
        assert.match(mcodeState1?.rateLimitError ?? "", /429/);
        assert.equal(
          mcodeState1?.rateLimitObservedAt,
          initialMcodeSnap.observedAt,
        );

        const codexSnap1 = refreshed1.snapshots.find(
          (s) => s.harness === "codex",
        );
        assert.ok(codexSnap1 !== undefined);
        assert.equal(codexSnap1.windows.length, 1);
        assert.equal(codexSnap1.windows[0]?.usedPercent, 25);

        const ocSnap = refreshed1.snapshots.find(
          (s) => s.harness === "opencode",
        );
        assert.ok(ocSnap !== undefined);
        assert.equal(ocSnap.authError, undefined);
        assert.equal(ocSnap.windows.length, 1);
        assert.equal(ocSnap.windows[0]?.provider, "opencode-go");
        assert.equal(ocSnap.windows[0]?.usedPercent, 18);
        assert.equal(
          ocSnap.windows.some((w) => w.provider === "minimax-cn-coding-plan"),
          false,
        );
        const ocState1 = refreshed1.harnessStates.find(
          (s) => s.harness === "opencode",
        );
        assert.equal(ocState1?.lastRefreshOutcome, "updated");

        // 2b. Subsequent 401 on opencode -> lastRefreshOutcome="probe_failed" in harnessStates without mutating/replacing valid snapshot!
        writeFileSync(opencodeModePath, "401\n", "utf8");
        const refreshedOc401 = await sdk.getQuota({
          refresh: true,
          harness: "opencode",
        });
        const ocSnapAfter401 = refreshedOc401.snapshots.find(
          (s) => s.harness === "opencode",
        );
        assert.deepStrictEqual(ocSnapAfter401, ocSnap);

        const ocStateAfter401 = refreshedOc401.harnessStates.find(
          (s) => s.harness === "opencode",
        );
        assert.equal(ocStateAfter401?.lastRefreshOutcome, "probe_failed");
        assert.match(ocStateAfter401?.lastRefreshError ?? "", /401/);
        assert.equal(ocStateAfter401?.lastValidObservedAt, ocSnap.observedAt);
        assert.equal(ocStateAfter401?.lastValidWindows?.length, 1);
        assert.equal(ocStateAfter401?.lastValidWindows?.[0]?.usedPercent, 18);

        // 2c. Subsequent 429 on codex -> lastRefreshOutcome="probe_failed" in harnessStates without mutating/replacing valid snapshot!
        writeFileSync(codexModePath, "rate_limited\n", "utf8");
        const refreshedCodex429 = await sdk.getQuota({
          refresh: true,
          harness: "codex",
        });
        const codexSnapAfter429 = refreshedCodex429.snapshots.find(
          (s) => s.harness === "codex",
        );
        assert.deepStrictEqual(codexSnapAfter429, codexSnap1);

        const codexStateAfter429 = refreshedCodex429.harnessStates.find(
          (s) => s.harness === "codex",
        );
        assert.equal(codexStateAfter429?.lastRefreshOutcome, "probe_failed");
        assert.match(codexStateAfter429?.lastRefreshError ?? "", /429/);
        assert.equal(
          codexStateAfter429?.lastValidObservedAt,
          codexSnap1.observedAt,
        );
        assert.equal(
          codexStateAfter429?.lastValidWindows?.[0]?.usedPercent,
          25,
        );

        // 3. Cause codex quota probe to crash -> lastRefreshOutcome="probe_failed" while preserving prior valid snapshot!
        writeFileSync(codexModePath, "probe_failed\n", "utf8");
        const refreshed2 = await sdk.getQuota({
          refresh: true,
          harness: "codex",
        });
        const codexSnap2 = refreshed2.snapshots.find(
          (s) => s.harness === "codex",
        );
        assert.deepStrictEqual(codexSnap2, codexSnap1);

        const codexState2 = refreshed2.harnessStates.find(
          (s) => s.harness === "codex",
        );
        assert.equal(codexState2?.lastRefreshOutcome, "probe_failed");
        assert.match(codexState2?.lastRefreshError ?? "", /crash/iu);
        assert.equal(codexState2?.lastValidObservedAt, codexSnap1.observedAt);
        assert.equal(codexState2?.lastValidWindows?.[0]?.usedPercent, 25);

        // Verify text & JSON CLI parity.
        const cliQuotaJson = await runSourceCliCommand({
          args: ["quota", "--json"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliQuotaJson.exitCode, 0, cliQuotaJson.stderr);
        const cliQuotaText = await runSourceCliCommand({
          args: ["quota", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliQuotaText.exitCode, 0, cliQuotaText.stderr);
        assert.ok(
          cliQuotaText.stdout.includes("HarnessState mcode: outcome=no_data"),
        );
        assert.ok(
          cliQuotaText.stdout.includes(
            "HarnessState codex: outcome=probe_failed",
          ),
        );
        assert.ok(cliQuotaText.stdout.includes("429 Too Many Requests"));

        // 4. Historical 429 must NEVER block subsequent create/send/invoke, and outputs must omit quota/pricing.
        rmSync(rateLimitGatePath, { force: true });
        const okAfter429 = await sdk.invokeAndWait({
          harness: "mcode",
          model: "default-dir/model-root",
          workspace: "inherit",
          prompt: "recover-after-429",
        });
        assert.equal(okAfter429.turn.status, "completed");
        assert.equal(okAfter429.turn.resultText, "MCODE_OK:recover-after-429");
        const serializedTurn = JSON.stringify(okAfter429);
        assert.equal(serializedTurn.includes("rateLimitError"), false);
        assert.equal(serializedTurn.includes("usedPercent"), false);
        assert.equal(serializedTurn.includes("rawAmount"), false);

        if (failedSessionId !== undefined) {
          await sdk.closeSession({ sessionId: failedSessionId });
        }
        await sdk.closeSession({ sessionId: okAfter429.session.sessionId });
        await sdk.gc({ idleMs: 0 });
      },
    );
  });

  void it("keeps Hub sync, heartbeats, and session archiving healthy with zero 409 conflicts across turn 429 and probe 401/429 failures", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_DISABLE_AGY_QUOTA: "0",
          STAR_HUB_SYNC_INTERVAL_MS: "80",
        },
      },
      async (envCtx) => {
        const rateLimitGatePath = path.join(envCtx.rootDir, "hit-429.gate");
        const codexModePath = path.join(envCtx.rootDir, "codex-quota.mode");
        const opencodeModePath = path.join(
          envCtx.rootDir,
          "opencode-quota.mode",
        );
        writeFileSync(rateLimitGatePath, "1\n", "utf8");
        writeFileSync(codexModePath, "ok\n", "utf8");
        writeFileSync(opencodeModePath, "ok\n", "utf8");

        installDirAwareMcodeScript(envCtx.binDir, {
          gateFilePath: rateLimitGatePath,
        });
        installQuotaCodexScript(envCtx.binDir, { modeFilePath: codexModePath });
        installFakeOpenCodeGoScript(envCtx.binDir, {
          modeFilePath: opencodeModePath,
        });

        const ingestToken = "tok_ingest_quota_hub_regression";
        const readToken = "tok_read_quota_hub_regression";
        const hub = await startTempHubProxy({
          rootDir: envCtx.rootDir,
          name: "quotahub",
          ingestToken,
          readToken,
        });

        try {
          // 1. Bind temp Hub and sync healthy codex (25%) + opencode (18%) quota watermarks.
          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          await sdk.configureNode({
            hubUrl: hub.baseUrl,
            ingestToken,
          });
          await sdk.startDaemon();

          const initialQuota = await sdk.getQuota({ refresh: true });
          const codexInitial = initialQuota.snapshots.find(
            (s) => s.harness === "codex",
          );
          const ocInitial = initialQuota.snapshots.find(
            (s) => s.harness === "opencode",
          );
          assert.ok(codexInitial !== undefined);
          assert.equal(codexInitial.windows[0]?.usedPercent, 25);
          assert.ok(ocInitial !== undefined);
          assert.equal(ocInitial.windows[0]?.usedPercent, 18);

          const hubKey = hub.baseUrl.replace(/\/+$/u, "");
          const waitForHubSettled = async (
            predicate?: (hubState: {
              readonly hubUrl: string;
              readonly ackedCount: number;
              readonly lastHeartbeatAt?: string | undefined;
              readonly lastSyncAt?: string | undefined;
              readonly lastSyncError?: string | undefined;
            }) => boolean,
          ) => {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const doc = await sdk.doctor({ refresh: false });
              const diagnostics = doc.diagnostics;
              const hubEntry = diagnostics?.outbox.hubs?.find(
                (h) => h.hubUrl.replace(/\/+$/u, "") === hubKey,
              );
              if (
                diagnostics !== undefined &&
                hubEntry !== undefined &&
                hubEntry.lastSyncError === undefined &&
                diagnostics.outbox.pendingCount === 0 &&
                (predicate === undefined || predicate(hubEntry))
              ) {
                return { diagnostics, hubEntry };
              }
              await new Promise((r) => setTimeout(r, 60));
            }
            const lastDoc = await sdk.doctor({ refresh: false });
            assert.fail(
              `Hub did not settle cleanly: ${JSON.stringify(lastDoc.diagnostics?.outbox)}`,
            );
          };

          const settled1 = await waitForHubSettled((h) => h.ackedCount >= 2);
          assert.equal(settled1.hubEntry.lastSyncError, undefined);
          assert.equal(settled1.diagnostics.outbox.pendingCount, 0);

          // 2. Trigger an archiveable business-turn 429 on mcode, plus 401/429 quota probe failures on opencode/codex.
          const rateLimitedTurn = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "default-dir/model-root",
              "--workspace",
              "inherit",
              "-p",
              "hit-429-hub-regression",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(rateLimitedTurn.exitCode, 1);
          const rateLimitedMeta = JSON.parse(rateLimitedTurn.stderr) as {
            readonly data?: { readonly sessionId?: string };
          };
          const failedSessionId = rateLimitedMeta.data?.sessionId;

          writeFileSync(opencodeModePath, "401\n", "utf8");
          writeFileSync(codexModePath, "rate_limited\n", "utf8");
          await sdk.getQuota({ refresh: true });

          // 3. Wait for multiple Hub heartbeat ticks after the probe/turn errors; zero 409 conflicts must occur.
          const baselineDoc = await waitForHubSettled();
          let distinctHeartbeatTicks = 0;
          let prevHeartbeatAt =
            baselineDoc.hubEntry.lastHeartbeatAt ??
            baselineDoc.hubEntry.lastSyncAt;
          const heartbeatDeadline = Date.now() + 8000;
          while (Date.now() < heartbeatDeadline && distinctHeartbeatTicks < 3) {
            await new Promise((r) => setTimeout(r, 90));
            const doc = await sdk.doctor({ refresh: false });
            const hubEntry = doc.diagnostics?.outbox.hubs?.find(
              (h) => h.hubUrl.replace(/\/+$/u, "") === hubKey,
            );
            assert.equal(
              hubEntry?.lastSyncError,
              undefined,
              `Unexpected Hub sync error: ${hubEntry?.lastSyncError ?? ""}`,
            );
            assert.equal(doc.diagnostics?.outbox.pendingCount, 0);
            const currHeartbeatAt =
              hubEntry?.lastHeartbeatAt ?? hubEntry?.lastSyncAt;
            if (
              currHeartbeatAt !== undefined &&
              currHeartbeatAt !== prevHeartbeatAt
            ) {
              prevHeartbeatAt = currHeartbeatAt;
              distinctHeartbeatTicks += 1;
            }
          }
          assert.ok(
            distinctHeartbeatTicks >= 3,
            `Expected >= 3 conflict-free Hub heartbeat ticks, observed ${String(distinctHeartbeatTicks)}`,
          );

          // 4. Create & archive a new mcode session after the 401/429 errors; it must archive cleanly into Hub.
          rmSync(rateLimitGatePath, { force: true });
          const archivedTurn = await sdk.invokeAndWait({
            harness: "mcode",
            model: "default-dir/model-root",
            workspace: "inherit",
            prompt: "archive-after-quota-errors",
          });
          assert.equal(archivedTurn.turn.status, "completed");

          const settledAfterArchive = await waitForHubSettled();
          assert.equal(settledAfterArchive.hubEntry.lastSyncError, undefined);
          assert.equal(settledAfterArchive.diagnostics.outbox.pendingCount, 0);

          const hubSessionRes = await fetch(
            `${hub.baseUrl}/api/v1/sessions/${encodeURIComponent(archivedTurn.session.sessionId)}`,
            { headers: { authorization: `Bearer ${readToken}` } },
          );
          assert.equal(hubSessionRes.status, 200);
          const hubSessionJson = (await hubSessionRes.json()) as {
            readonly session?: { readonly sessionId?: string };
          };
          assert.equal(
            hubSessionJson.session?.sessionId,
            archivedTurn.session.sessionId,
          );

          // 5. getQuota() must still retain prior valid watermarks and latest probe/turn errors without corruption.
          const finalQuota = await sdk.getQuota({ refresh: false });
          const finalCodexSnap = finalQuota.snapshots.find(
            (s) => s.harness === "codex",
          );
          const finalOcSnap = finalQuota.snapshots.find(
            (s) => s.harness === "opencode",
          );
          const finalMcodeSnap = finalQuota.snapshots.find(
            (s) => s.harness === "mcode",
          );
          assert.deepStrictEqual(finalCodexSnap, codexInitial);
          assert.deepStrictEqual(finalOcSnap, ocInitial);
          assert.match(finalMcodeSnap?.rateLimitError ?? "", /429/);

          const finalCodexState = finalQuota.harnessStates.find(
            (s) => s.harness === "codex",
          );
          assert.equal(finalCodexState?.lastRefreshOutcome, "probe_failed");
          assert.match(finalCodexState?.lastRefreshError ?? "", /429/);
          assert.equal(
            finalCodexState?.lastValidObservedAt,
            codexInitial.observedAt,
          );
          assert.equal(finalCodexState?.lastValidWindows?.[0]?.usedPercent, 25);

          const finalOcState = finalQuota.harnessStates.find(
            (s) => s.harness === "opencode",
          );
          assert.equal(finalOcState?.lastRefreshOutcome, "probe_failed");
          assert.match(finalOcState?.lastRefreshError ?? "", /401/);
          assert.equal(finalOcState?.lastValidObservedAt, ocInitial.observedAt);
          assert.equal(finalOcState?.lastValidWindows?.[0]?.usedPercent, 18);

          const finalMcodeState = finalQuota.harnessStates.find(
            (s) => s.harness === "mcode",
          );
          assert.match(finalMcodeState?.rateLimitError ?? "", /429/);
          assert.ok(finalMcodeState?.rateLimitObservedAt !== undefined);

          if (failedSessionId !== undefined) {
            await sdk.closeSession({ sessionId: failedSessionId });
          }
          await sdk.closeSession({ sessionId: archivedTurn.session.sessionId });
          await sdk.gc({ idleMs: 0 });
        } finally {
          await envCtx.stopDaemonGracefully();
          await hub.stop();
        }
      },
    );
  });

  void it("cancels active doctor, models, and quota refresh via AbortSignal without impacting daemon or concurrent sessions", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
        extraEnv: {
          STAR_DISABLE_AGY_QUOTA: "0",
        },
      },
      async (envCtx) => {
        const agyMarkerPath = path.join(envCtx.rootDir, "agy-slow.log");
        installDirAwareMcodeScript(envCtx.binDir, {});
        installSlowAgyScript(envCtx.binDir, {
          markerPath: agyMarkerPath,
          delayMs: 5000,
        });

        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        const started = await sdk.startDaemon();
        assert.equal(started.running, true);

        // Start a concurrent mcode session turn that runs independently.
        const slowTurn = await sdk.invoke({
          harness: "mcode",
          model: "default-dir/model-root",
          workspace: "inherit",
          prompt: "concurrent-safe",
        });

        // Cancel active doctor({ refresh: true }), listModels({ refresh: true }), and getQuota({ refresh: true }).
        const acDoc = new AbortController();
        const docPromise = sdk.doctor(
          { refresh: true },
          { signal: acDoc.signal },
        );
        setTimeout(() => acDoc.abort(), 120);
        await assert.rejects(
          () => docPromise,
          (err) => isStarClientError(err) && err.category === "aborted",
        );

        const acModels = new AbortController();
        const modelsPromise = sdk.listModels(
          { refresh: true },
          { signal: acModels.signal },
        );
        setTimeout(() => acModels.abort(), 120);
        await assert.rejects(
          () => modelsPromise,
          (err) => isStarClientError(err) && err.category === "aborted",
        );

        const acQuota = new AbortController();
        const quotaPromise = sdk.getQuota(
          { refresh: true },
          { signal: acQuota.signal },
        );
        setTimeout(() => acQuota.abort(), 120);
        await assert.rejects(
          () => quotaPromise,
          (err) => isStarClientError(err) && err.category === "aborted",
        );

        // Daemon remains alive with identical PID, and concurrent mcode turn completes cleanly.
        const afterCancelStatus = await sdk.getDaemonStatus();
        assert.equal(afterCancelStatus.running, true);
        assert.equal(afterCancelStatus.pid, started.pid);

        const waited = await sdk.waitForTurns({
          ids: [slowTurn.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waited.satisfied, true);
        assert.equal(waited.turns[0]?.status, "completed");
        await sdk.closeSession({ sessionId: slowTurn.session.sessionId });
      },
    );
  });
});
