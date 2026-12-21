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

import { hubNodeDetailResponseSchema } from "@star/protocol";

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

void describe("Diagnostics, Directory Isolation, and Quota Refresh Contracts", () => {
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
          args: ["daemon", "status"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldStatusCli.exitCode, 0, coldStatusCli.stderr);
        const coldStatus = parseJson<{ readonly running: boolean }>(
          coldStatusCli.stdout,
        ).data;
        assert.equal(coldStatus.running, false);

        const coldDoctorCli = await runSourceCliCommand({
          args: ["doctor", "--no-refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldDoctorCli.exitCode, 0, coldDoctorCli.stderr);
        const coldDoctor = parseJson<{
          readonly ok: boolean;
          readonly overallStatus?: string;
          readonly daemonRunning: boolean;
          readonly snapshotAvailable: boolean;
          readonly snapshotStatus: string;
          readonly snapshotMessage?: string;
          readonly diagnostics?: unknown;
          readonly harnessesSummary?: { readonly probeTriggered: boolean };
          readonly storageCheck?: { readonly dbExists: boolean };
        }>(coldDoctorCli.stdout).data;
        assert.equal(coldDoctor.ok, false);
        assert.equal(coldDoctor.overallStatus, "unhealthy");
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

        const coldDoctorTextCli = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldDoctorTextCli.exitCode, 0, coldDoctorTextCli.stderr);
        assert.match(coldDoctorTextCli.stdout, /overallStatus=unhealthy/u);
        assert.match(coldDoctorTextCli.stdout, /daemonRunning=false/u);
        assert.match(coldDoctorTextCli.stdout, /not running/iu);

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
        assert.equal(runningColdDoctor.overallStatus, "unknown");
        assert.equal(runningColdDoctor.daemonRunning, true);
        assert.equal(runningColdDoctor.snapshotAvailable, false);
        assert.equal(runningColdDoctor.snapshotStatus, "missing_cold_cache");
        assert.equal(runningColdDoctor.harnessesSummary?.probeTriggered, false);
        assert.equal(runningColdDoctor.diagnostics?.harnesses.length, 0);
        assert.match(runningColdDoctor.snapshotMessage ?? "", /star doctor/iu);
        assert.match(
          runningColdDoctor.snapshotMessage ?? "",
          /not been probed/iu,
        );
        assert.equal(existsSync(probeLogPath), false);

        const runningColdDoctorText = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          runningColdDoctorText.exitCode,
          0,
          runningColdDoctorText.stderr,
        );
        assert.match(runningColdDoctorText.stdout, /overallStatus=unknown/u);
        assert.match(runningColdDoctorText.stdout, /ok=false/u);
        assert.match(runningColdDoctorText.stdout, /not been probed/iu);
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
            STAR_HUB_INGEST_URL: hub.baseUrl,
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
            args: ["daemon", "start"],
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
          assert.equal(coldC.ok, false);
          assert.equal(coldC.overallStatus, "unknown");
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
          assert.ok((stoppedDocA.diagnostics?.harnesses.length ?? 0) > 0);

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
          assert.ok((stoppedDocB.diagnostics?.harnesses.length ?? 0) > 0);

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
          args: ["doctor"],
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
            args: ["setup", "--hub-url", hubA.baseUrl, "--token-stdin"],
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
            const stA = doc.diagnostics?.outbox.sync;
            if (
              stA?.hubUrl === hubA.baseUrl &&
              stA.lastFactAckAt !== undefined &&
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

          // Bring Hub A down, queue turn 2 backlog + error, verify doctor reports Hub A sync error while paused=false.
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
            const stA = doc.diagnostics?.outbox.sync;
            if (
              stA?.hubUrl === hubA.baseUrl &&
              stA.lastSyncError !== undefined &&
              stA.pendingCount > 0
            ) {
              break;
            }
            await new Promise((r) => setTimeout(r, 40));
          }

          // Simulate unapplied manual edit + overly broad 0644 permissions on config.json.
          const configPath = path.join(envCtx.stateDir, "config.json");
          const parsedCfg = JSON.parse(readFileSync(configPath, "utf8")) as {
            readonly schemaVersion: 3;
            readonly nodeId?: string;
            readonly hub: {
              url: string;
              ingestToken: string;
              updatedAt: string;
            } | null;
            readonly paused: boolean;
            readonly updatedAt: string;
          };
          const editedCfg = {
            ...parsedCfg,
            hub: {
              url: "http://127.0.0.1:65431",
              ingestToken: tokenB,
              updatedAt: new Date().toISOString(),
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
            STAR_HUB_INGEST_URL: "http://127.0.0.1:5999",
            STAR_HUB_INGEST_TOKEN: callerToken,
            STAR_HUB_READ_TOKEN: readTokenEnv,
          };
          const docJsonRes = await runSourceCliCommand({
            args: ["doctor"],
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
                readonly hubUrl?: string;
                readonly paused?: boolean;
              };
              readonly callerEnv: {
                readonly hubUrl?: string;
                readonly hasIngestToken: boolean;
                readonly differsFromEffective: boolean;
              };
              readonly effective: {
                readonly source: string;
                readonly archiveHubUrl?: string;
                readonly paused?: boolean;
              };
              readonly hasPendingConfigChanges: boolean;
            };
            readonly diagnostics: {
              readonly outbox: {
                readonly configuredHubUrl?: string;
                readonly paused?: boolean;
                readonly sync?: {
                  readonly hubUrl: string;
                  readonly authState: string;
                  readonly pendingCount: number;
                  readonly lastFactAckAt?: string;
                  readonly lastHeartbeatAt?: string;
                  readonly lastSyncError?: string;
                };
              };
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
            report.configReport.persisted.hubUrl,
            "http://127.0.0.1:65431",
          );
          assert.equal(report.configReport.persisted.paused, false);
          assert.equal(
            report.configReport.callerEnv.hubUrl,
            "http://127.0.0.1:5999",
          );
          assert.equal(report.configReport.callerEnv.hasIngestToken, true);
          assert.equal("hasReadToken" in report.configReport.callerEnv, false);
          assert.equal(docTextRes.stdout.includes("hasReadToken"), false);
          assert.equal(
            report.configReport.callerEnv.differsFromEffective,
            true,
          );
          assert.equal(report.configReport.effective.source, "persisted");
          assert.equal(
            report.configReport.effective.archiveHubUrl,
            hubA.baseUrl,
          );

          const hubStateA = report.diagnostics.outbox.sync;
          assert.equal(
            report.diagnostics.outbox.configuredHubUrl,
            hubA.baseUrl,
          );
          assert.equal(report.diagnostics.outbox.paused, false);
          assert.equal(hubStateA?.hubUrl, hubA.baseUrl);
          assert.ok((hubStateA?.pendingCount ?? 0) > 0);
          assert.ok(hubStateA?.lastFactAckAt !== undefined);
          assert.ok(hubStateA?.lastHeartbeatAt !== undefined);
          assert.ok(hubStateA?.lastSyncError !== undefined);

          assert.ok(docTextRes.stdout.includes("Warning:"));
          assert.ok(docTextRes.stdout.includes("ConfigPersisted:"));
          assert.ok(docTextRes.stdout.includes("ConfigCallerEnv:"));
          assert.ok(docTextRes.stdout.includes("ConfigEffective:"));
          assert.ok(docTextRes.stdout.includes(`Outbox: hub=${hubA.baseUrl} `));
          assert.equal(docTextRes.stdout.includes("OutboxSync:"), false);

          await sdk.closeSession({ sessionId: sidA1 });
          await sdk.closeSession({ sessionId: sidA2 });
          await sdk.gc({ idleMs: 0 });

          // Corrupt config.json (bare-token JSON syntax error & embedded credentials in hub.url) must never leak secrets.
          const bareSyntaxSecret = "TOP_SECRET_SYNTAX_9911";
          writeFileSync(
            configPath,
            `{"schemaVersion":2,"hub":{"url":"http://127.0.0.1:4310","ingestToken":${bareSyntaxSecret},"updatedAt":"2026-01-01T00:00:00.000Z"},"paused":false,"updatedAt":"2026-01-01T00:00:00.000Z"}`,
            "utf8",
          );
          for (const args of [
            ["daemon", "status"],
            ["doctor", "--no-refresh"],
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
                schemaVersion: 3,
                hub: {
                  url: badHubUrlKey,
                  ingestToken: "tok_hidden_embedded",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                },
                paused: false,
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
              null,
              2,
            ),
            "utf8",
          );
          for (const args of [
            ["daemon", "status"],
            ["doctor", "--no-refresh"],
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
            assert.ok(res.stdout.includes("hub.url:"));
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
          args: ["quota"],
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
              const hubEntry =
                diagnostics?.outbox.sync?.hubUrl.replace(/\/+$/u, "") === hubKey
                  ? diagnostics.outbox.sync
                  : undefined;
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
            const hubEntry =
              doc.diagnostics?.outbox.sync?.hubUrl.replace(/\/+$/u, "") ===
              hubKey
                ? doc.diagnostics.outbox.sync
                : undefined;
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
            `${hub.baseUrl}/api/v2/sessions/${encodeURIComponent(archivedTurn.session.sessionId)}`,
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

  void it("scopes models --harness before probing, avoids spawning unrelated harnesses, and handles missing or failing harnesses without fallback", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
      },
      async (envCtx) => {
        const spawnLogPath = path.join(envCtx.rootDir, "harness-spawns.log");
        const probeActionLogPath = path.join(
          envCtx.rootDir,
          "harness-probe-actions.log",
        );
        const codexModePath = path.join(envCtx.rootDir, "codex-probe.mode");
        writeFileSync(codexModePath, "ready_v1\n", "utf8");

        const codexScript = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const spawnLogPath = ${JSON.stringify(spawnLogPath)};
const actionLogPath = ${JSON.stringify(probeActionLogPath)};
const modePath = ${JSON.stringify(codexModePath)};
fs.appendFileSync(spawnLogPath, "codex:" + process.argv.slice(2).join(" ") + "\\n", "utf8");
const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, "utf8").trim() : "ready_v1";
if (mode === "spawn_failed") {
  process.stderr.write("codex crashed before handshake\\n");
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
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
  if (req.method === "account/rateLimits/read") {
    send({ jsonrpc: "2.0", id: req.id, result: { rateLimits: {} } });
    return;
  }
  if (req.method === "model/list") {
    fs.appendFileSync(actionLogPath, "codex:model/list\\n", "utf8");
    const modelId = mode === "ready_v2" ? "gpt-5-codex-v2" : "gpt-5-codex-v1";
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        data: [
          {
            id: modelId,
            model: modelId,
            displayName: modelId,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "low",
          },
        ],
        nextCursor: null,
      },
    });
  }
});
`;
        writeExecutableScript(path.join(envCtx.binDir, "codex"), codexScript);

        const installSpyScript = (name: string, versionOutput: string) => {
          if (name === "opencode") {
            const spy = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, "opencode:" + process.argv.slice(2).join(" ") + "\\n", "utf8");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});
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
  if (url.pathname === "/api/provider" || url.pathname === "/api/model") {
    fs.appendFileSync(${JSON.stringify(probeActionLogPath)}, "opencode:" + url.pathname + "\\n", "utf8");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  if (url.pathname === "/api/experimental/usage/limits") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: {} }));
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
            writeExecutableScript(path.join(envCtx.binDir, name), spy);
            return;
          }
          const spy = `#!/usr/bin/env node
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(spawnLogPath)}, ${JSON.stringify(`${name}:`)} + process.argv.slice(2).join(" ") + "\\n", "utf8");
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(`${versionOutput}\n`)});
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(probeActionLogPath)}, ${JSON.stringify(`${name}:session`)} + "\\n", "utf8");
process.exit(1);
`;
          writeExecutableScript(path.join(envCtx.binDir, name), spy);
        };
        installSpyScript("opencode", "2.4.5");
        installSpyScript("agy", "agy 1.5.30");
        installSpyScript("mcode", "mcode 0.8.8");

        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        await assert.rejects(
          () => sdk.listModels({ harness: "" }),
          (err) => isStarClientError(err) && err.code === "INVALID_ARGUMENT",
        );

        // 1. Cold auto-start via scoped `models --harness codex`: must probe ONLY codex catalog (never opencode/agy/mcode catalog).
        //    (Independent daemon-startup background quota warmup may check binary versions/quotas, not catalog probes.)
        const scopedCli = await runSourceCliCommand({
          args: ["models", "--harness", "codex"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(scopedCli.exitCode, 0, scopedCli.stderr);
        const scopedBody = parseJson<{
          readonly harnesses: readonly {
            readonly harness: string;
            readonly status: string;
          }[];
          readonly models: readonly {
            readonly harness: string;
            readonly model: string;
          }[];
        }>(scopedCli.stdout).data;
        assert.deepStrictEqual(
          scopedBody.harnesses.map((h) => [h.harness, h.status]),
          [["codex", "ready"]],
        );
        assert.deepStrictEqual(
          scopedBody.models.map((m) => [m.harness, m.model]),
          [["codex", "gpt-5-codex-v1"]],
        );
        const actionsAfterInitial = readFileSync(probeActionLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        assert.deepStrictEqual(actionsAfterInitial, ["codex:model/list"]);

        // Wait for one-time startup background quota warmup to settle so subsequent spawnLog assertions
        // isolate spawns strictly caused by our scoped `models` requests.
        const settleDeadline = Date.now() + 8000;
        while (Date.now() < settleDeadline) {
          const q = await sdk.getQuota({ refresh: false });
          const ocState = q.harnessStates.find((s) => s.harness === "opencode");
          const codexState = q.harnessStates.find((s) => s.harness === "codex");
          if (
            ocState?.lastRefreshOutcome !== undefined &&
            codexState?.lastRefreshOutcome !== undefined
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }

        // 2. Subsequent cached query (`refresh: false`) hits codex cache with ZERO spawns of any binary.
        writeFileSync(spawnLogPath, "", "utf8");
        const cachedCodex = await sdk.listModels({
          harness: "codex",
          refresh: false,
        });
        assert.equal(cachedCodex.harnesses.length, 1);
        assert.equal(cachedCodex.models[0]?.model, "gpt-5-codex-v1");
        assert.equal(readFileSync(spawnLogPath, "utf8"), "");

        // 3. Scoped --refresh updates ONLY codex and still launches zero unrelated binaries.
        writeFileSync(spawnLogPath, "", "utf8");
        writeFileSync(codexModePath, "ready_v2\n", "utf8");
        const refreshedCodex = await runSourceCliCommand({
          args: ["models", "--harness", "codex", "--refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(refreshedCodex.exitCode, 0, refreshedCodex.stderr);
        const refreshedBody = parseJson<{
          readonly harnesses: readonly {
            readonly harness: string;
            readonly status: string;
          }[];
          readonly models: readonly {
            readonly harness: string;
            readonly model: string;
          }[];
        }>(refreshedCodex.stdout).data;
        assert.deepStrictEqual(
          refreshedBody.harnesses.map((h) => [h.harness, h.status]),
          [["codex", "ready"]],
        );
        assert.deepStrictEqual(
          refreshedBody.models.map((m) => [m.harness, m.model]),
          [["codex", "gpt-5-codex-v2"]],
        );
        const spawnsAfterRefresh = readFileSync(spawnLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
        assert.ok(spawnsAfterRefresh.length >= 1);
        assert.equal(
          spawnsAfterRefresh.every((line) => line.startsWith("codex:")),
          true,
          `Expected only codex spawns on --refresh, got: ${spawnsAfterRefresh.join(", ")}`,
        );

        // 4. Failing or missing specified harness returns single-harness failure health + empty models without fallback.
        writeFileSync(spawnLogPath, "", "utf8");
        writeFileSync(codexModePath, "spawn_failed\n", "utf8");
        const failedCodex = await sdk.listModels({
          harness: "codex",
          refresh: true,
        });
        assert.equal(failedCodex.harnesses.length, 1);
        assert.equal(failedCodex.harnesses[0]?.harness, "codex");
        assert.equal(failedCodex.harnesses[0]?.status, "spawn_failed");
        assert.deepStrictEqual(failedCodex.models, []);
        assert.equal(
          readFileSync(spawnLogPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .every((line) => line.startsWith("codex:")),
          true,
        );

        writeFileSync(spawnLogPath, "", "utf8");
        rmSync(path.join(envCtx.binDir, "codex"), { force: true });
        const missingCodex = await sdk.listModels({
          harness: "codex",
          refresh: true,
        });
        assert.equal(missingCodex.harnesses.length, 1);
        assert.equal(missingCodex.harnesses[0]?.harness, "codex");
        assert.equal(missingCodex.harnesses[0]?.status, "not_found");
        assert.deepStrictEqual(missingCodex.models, []);
        assert.equal(readFileSync(spawnLogPath, "utf8"), "");

        const unknownCustom = await runSourceCliCommand({
          args: ["models", "--harness", "unknown-custom-harness"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(unknownCustom.exitCode, 0, unknownCustom.stderr);
        const unknownCustomBody = parseJson<{
          readonly harnesses: readonly {
            readonly harness: string;
            readonly status: string;
            readonly message?: string;
          }[];
          readonly models: readonly unknown[];
        }>(unknownCustom.stdout).data;
        assert.equal(unknownCustomBody.harnesses.length, 1);
        assert.equal(
          unknownCustomBody.harnesses[0]?.harness,
          "unknown-custom-harness",
        );
        assert.equal(unknownCustomBody.harnesses[0]?.status, "not_found");
        assert.ok((unknownCustomBody.harnesses[0]?.message ?? "").length > 0);
        assert.deepStrictEqual(unknownCustomBody.models, []);
        assert.equal(readFileSync(spawnLogPath, "utf8"), "");
      },
    );
  });

  void it("separates scoped harness cache from full snapshots across cold scoped probes, full warmup, single-harness refresh, multi-cwd alternation, Hub telemetry, and target validation", async (t) => {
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
        const probeLogPath = path.join(
          envCtx.rootDir,
          "scoped-cache-probes.log",
        );
        const codexModePath = path.join(
          envCtx.rootDir,
          "codex-scoped-mode.txt",
        );
        writeFileSync(codexModePath, "v1\n", "utf8");

        installDirAwareMcodeScript(envCtx.binDir, { probeLogPath });
        installFakeOpenCodeGoScript(envCtx.binDir);
        const codexScript = `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const probeLogPath = ${JSON.stringify(probeLogPath)};
const modePath = ${JSON.stringify(codexModePath)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + "\\n"); }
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
  if (req.method === "account/rateLimits/read") {
    send({ jsonrpc: "2.0", id: req.id, result: { rateLimits: {} } });
    return;
  }
  if (req.method === "model/list") {
    const mode = fs.existsSync(modePath) ? fs.readFileSync(modePath, "utf8").trim() : "v1";
    fs.appendFileSync(probeLogPath, "codex:" + mode + "\\n", "utf8");
    const modelId = mode === "v2" ? "gpt-5-codex-v2" : "gpt-5-codex-v1";
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        data: [
          {
            id: modelId,
            model: modelId,
            displayName: modelId,
            supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
            defaultReasoningEffort: "low",
          },
        ],
        nextCursor: null,
      },
    });
  }
});
`;
        writeExecutableScript(path.join(envCtx.binDir, "codex"), codexScript);

        const ingestToken = "tok_ingest_scoped_cache_hub";
        const readToken = "tok_read_scoped_cache_hub";
        const hub = await startTempHubProxy({
          rootDir: envCtx.rootDir,
          name: "scopedhub",
          ingestToken,
          readToken,
        });

        try {
          const projectA = path.join(envCtx.rootDir, "project-a");
          const projectB = path.join(envCtx.rootDir, "project-b");
          mkdirSync(projectA, { recursive: true });
          mkdirSync(projectB, { recursive: true });

          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          await sdk.configureNode({
            hubUrl: hub.baseUrl,
            ingestToken,
          });
          const startDaemonRes = await spawnCliProcess({
            executable: process.execPath,
            prefix: [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              path.join(packageRoot, "src", "cli.ts"),
            ],
            args: ["daemon", "start"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(startDaemonRes.exitCode, 0, startDaemonRes.stderr);

          // 1. Cold start in repoDir: run scoped `models --harness codex` BEFORE checking passive doctor and Hub warmup.
          const coldScoped = await sdk.listModels({
            cwd: envCtx.repoDir,
            harness: "codex",
          });
          assert.deepStrictEqual(
            coldScoped.harnesses.map((h) => h.harness),
            ["codex"],
          );
          assert.deepStrictEqual(
            coldScoped.models.map((m) => m.model),
            ["gpt-5-codex-v1"],
          );

          // Scoped cache MUST NOT impersonate a full snapshot for passive `doctor --no-refresh`.
          const passiveAfterScoped = await sdk.doctor({
            cwd: envCtx.repoDir,
            refresh: false,
          });
          assert.equal(passiveAfterScoped.overallStatus, "unknown");
          assert.equal(passiveAfterScoped.ok, false);
          assert.equal(passiveAfterScoped.snapshotAvailable, false);
          assert.equal(passiveAfterScoped.snapshotStatus, "missing_cold_cache");
          assert.equal(passiveAfterScoped.diagnostics?.harnesses.length, 0);

          // Scoped cache MUST NOT shadow background full warmup (`warmTelemetry`) or shrink Hub catalog to 1 harness!
          const hubNodeBeforeFull = await (async () => {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const res = await fetch(
                `${hub.baseUrl}/api/v2/nodes/${encodeURIComponent("test-node")}`,
                { headers: { authorization: `Bearer ${readToken}` } },
              );
              if (res.status === 200) {
                const payload = hubNodeDetailResponseSchema.parse(
                  await res.json(),
                );
                if (
                  payload.catalog !== undefined &&
                  ["codex", "opencode", "mcode", "agy"].every((h) =>
                    payload.catalog?.harnesses.some((e) => e.harness === h),
                  )
                ) {
                  return payload;
                }
              }
              await new Promise((r) => setTimeout(r, 50));
            }
            throw new Error(
              "Expected Hub to receive full 4-harness warmup catalog despite prior scoped codex query",
            );
          })();
          assert.ok(
            hubNodeBeforeFull.catalog?.models.some(
              (m) =>
                m.harness === "opencode" && m.model === "opencode-go/glm-5",
            ),
          );
          assert.ok(
            hubNodeBeforeFull.catalog?.models.some(
              (m) =>
                m.harness === "mcode" && m.model === "default-dir/model-root",
            ),
          );

          // 2. Subsequent full `models` on repoDir fills the remaining harnesses and promotes full snapshot!
          writeFileSync(probeLogPath, "", "utf8");
          const fullRepoModels = await sdk.listModels({
            cwd: envCtx.repoDir,
            refresh: false,
          });
          assert.deepStrictEqual(
            fullRepoModels.harnesses.map((h) => h.harness).toSorted(),
            ["agy", "codex", "mcode", "opencode"],
          );
          assert.ok(
            fullRepoModels.models.some((m) => m.model === "gpt-5-codex-v1"),
          );
          assert.ok(
            fullRepoModels.models.some((m) => m.model === "opencode-go/glm-5"),
          );
          assert.ok(
            fullRepoModels.models.some(
              (m) => m.model === "default-dir/model-root",
            ),
          );

          const passiveAfterFull = await sdk.doctor({
            cwd: envCtx.repoDir,
            refresh: false,
          });
          assert.equal(passiveAfterFull.snapshotAvailable, true);
          assert.equal(passiveAfterFull.snapshotStatus, "cached");
          assert.deepStrictEqual(
            (passiveAfterFull.diagnostics?.harnesses ?? [])
              .map((h) => h.harness)
              .toSorted(),
            ["agy", "codex", "mcode", "opencode"],
          );

          // 3. With full snapshot present, `models --harness codex --refresh` updates ONLY codex in-place,
          //    returns ONLY codex, keeps full snapshot in passive doctor, and keeps all harnesses on Hub!
          writeFileSync(probeLogPath, "", "utf8");
          writeFileSync(codexModePath, "v2\n", "utf8");
          const refreshedScoped = await sdk.listModels({
            cwd: envCtx.repoDir,
            harness: "codex",
            refresh: true,
          });
          assert.deepStrictEqual(
            refreshedScoped.harnesses.map((h) => h.harness),
            ["codex"],
          );
          assert.deepStrictEqual(
            refreshedScoped.models.map((m) => m.model),
            ["gpt-5-codex-v2"],
          );
          const probesDuringScopedRefresh = readFileSync(probeLogPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean);
          assert.deepStrictEqual(probesDuringScopedRefresh, ["codex:v2"]);

          const passiveAfterScopedRefresh = await sdk.doctor({
            cwd: envCtx.repoDir,
            refresh: false,
          });
          assert.equal(passiveAfterScopedRefresh.snapshotAvailable, true);
          assert.equal(passiveAfterScopedRefresh.snapshotStatus, "cached");
          assert.deepStrictEqual(
            (passiveAfterScopedRefresh.diagnostics?.harnesses ?? [])
              .map((h) => h.harness)
              .toSorted(),
            ["agy", "codex", "mcode", "opencode"],
          );

          const fullAfterScopedRefresh = await sdk.listModels({
            cwd: envCtx.repoDir,
            refresh: false,
          });
          assert.ok(
            fullAfterScopedRefresh.models.some(
              (m) => m.harness === "codex" && m.model === "gpt-5-codex-v2",
            ),
          );
          assert.ok(
            fullAfterScopedRefresh.models.some(
              (m) =>
                m.harness === "opencode" && m.model === "opencode-go/glm-5",
            ),
          );
          assert.ok(
            fullAfterScopedRefresh.models.some(
              (m) =>
                m.harness === "mcode" && m.model === "default-dir/model-root",
            ),
          );

          // Wait for Hub to sync updated codex v2 while preserving opencode and mcode.
          const hubNodeAfterScopedRefresh = await (async () => {
            const deadline = Date.now() + 10_000;
            while (Date.now() < deadline) {
              const res = await fetch(
                `${hub.baseUrl}/api/v2/nodes/${encodeURIComponent("test-node")}`,
                { headers: { authorization: `Bearer ${readToken}` } },
              );
              if (res.status === 200) {
                const payload = hubNodeDetailResponseSchema.parse(
                  await res.json(),
                );
                if (
                  payload.catalog?.models.some(
                    (m) =>
                      m.harness === "codex" && m.model === "gpt-5-codex-v2",
                  )
                ) {
                  return payload;
                }
              }
              await new Promise((r) => setTimeout(r, 50));
            }
            throw new Error("Expected Hub catalog to update codex v2 in place");
          })();
          assert.deepStrictEqual(
            hubNodeAfterScopedRefresh.catalog?.harnesses
              .map((h) => h.harness)
              .toSorted(),
            ["agy", "codex", "mcode", "opencode"],
          );
          assert.ok(
            hubNodeAfterScopedRefresh.catalog?.models.some(
              (m) =>
                m.harness === "opencode" && m.model === "opencode-go/glm-5",
            ),
          );
          assert.ok(
            hubNodeAfterScopedRefresh.catalog?.models.some(
              (m) =>
                m.harness === "mcode" && m.model === "default-dir/model-root",
            ),
          );

          // 4. Alternating directories projectA vs projectB: scoped projectA stays cold, full projectB stays isolated,
          //    and dispatch still validates executionTarget strictly in the actual cwd.
          const scopedA = await sdk.listModels({
            cwd: projectA,
            harness: "mcode",
          });
          assert.deepStrictEqual(
            scopedA.harnesses.map((h) => h.harness),
            ["mcode"],
          );
          assert.deepStrictEqual(
            scopedA.models.map((m) => m.model),
            ["project-a/model-alpha"],
          );

          const fullB = await sdk.listModels({
            cwd: projectB,
            refresh: false,
          });
          assert.ok(
            fullB.models.some((m) => m.model === "project-b/model-beta"),
          );
          assert.equal(
            fullB.models.some((m) => m.model === "project-a/model-alpha"),
            false,
          );

          const scopedB = await sdk.listModels({
            cwd: projectB,
            harness: "mcode",
            refresh: true,
          });
          assert.deepStrictEqual(
            scopedB.models.map((m) => m.model),
            ["project-b/model-beta"],
          );

          const docA = await sdk.doctor({ cwd: projectA, refresh: false });
          assert.equal(docA.snapshotAvailable, false);
          assert.equal(docA.snapshotStatus, "missing_cold_cache");

          const docB = await sdk.doctor({ cwd: projectB, refresh: false });
          assert.equal(docB.snapshotAvailable, true);
          assert.equal(docB.snapshotStatus, "cached");

          await assert.rejects(
            () =>
              sdk.createSession({
                harness: "mcode",
                model: "project-b/model-beta",
                workspace: "inherit",
                cwd: projectA,
              }),
            (err) => isStarClientError(err) && err.code === "MODEL_NOT_FOUND",
          );
        } finally {
          await envCtx.stopDaemonGracefully();
          await hub.stop();
        }
      },
    );
  });

  void it("prioritizes known blocking faults (corrupt config, storage capacity, worktree conflict, zero ready harnesses) over unknown on passive doctor --no-refresh", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        initGit: true,
        installMcode: false,
        installAgy: false,
      },
      async (envCtx) => {
        const probeLogPath = path.join(envCtx.rootDir, "fault-probes.log");
        installDirAwareMcodeScript(envCtx.binDir, { probeLogPath });

        // 1. Running cold daemon with corrupt config.json -> must report unhealthy (not unknown) without probing.
        const sdk = createStarClient({ cwd: envCtx.repoDir, env: envCtx.env });
        await sdk.startDaemon();

        const coldUnknown = await sdk.doctor({ refresh: false });
        assert.equal(coldUnknown.overallStatus, "unknown");
        assert.equal(coldUnknown.ok, false);
        assert.equal(coldUnknown.snapshotAvailable, false);
        assert.equal(existsSync(probeLogPath), false);

        const configPath = path.join(envCtx.stateDir, "config.json");
        writeFileSync(configPath, "{not valid json", "utf8");
        const corruptDoc = await sdk.doctor({ refresh: false });
        assert.equal(corruptDoc.snapshotAvailable, false);
        assert.equal(corruptDoc.overallStatus, "unhealthy");
        assert.equal(corruptDoc.ok, false);
        assert.equal(corruptDoc.configReport?.persisted.state, "corrupt");
        assert.equal(existsSync(probeLogPath), false);

        rmSync(configPath, { force: true });

        // 2. Worktree ownership conflict while missing full snapshot -> must report unhealthy (not unknown).
        const worktreesDir = corruptDoc.storageCheck?.worktreesDir;
        assert.ok(worktreesDir !== undefined);
        mkdirSync(worktreesDir, { recursive: true });
        writeFileSync(
          path.join(worktreesDir, ".star-worktree-owner.json"),
          JSON.stringify({
            schemaVersion: 3,
            stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
            stateDirRealpath: "/tmp/foreign-state-dir",
            nodeId: "foreign-node",
            createdAt: new Date().toISOString(),
          }),
          "utf8",
        );
        const conflictDoc = await sdk.doctor({ refresh: false });
        assert.equal(conflictDoc.snapshotAvailable, false);
        assert.equal(conflictDoc.overallStatus, "unhealthy");
        assert.equal(conflictDoc.ok, false);
        assert.equal(
          conflictDoc.storageCheck?.worktreeOwnershipStatus,
          "conflict",
        );
        assert.equal(existsSync(probeLogPath), false);

        await envCtx.stopDaemonGracefully();

        // 3. Storage capacity blocked while missing full snapshot -> must report unhealthy (not unknown) without probing.
        const capStateDir = path.join(envCtx.rootDir, "cap-state");
        const capWorktreesDir = path.join(envCtx.rootDir, "cap-worktrees");
        const capEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: capStateDir,
          STAR_WORKTREES_DIR: capWorktreesDir,
          STAR_MIN_FREE_BYTES: String(Number.MAX_SAFE_INTEGER),
        };
        const capSdk = createStarClient({ cwd: envCtx.repoDir, env: capEnv });
        await capSdk.startDaemon();
        const capDoc = await capSdk.doctor({ refresh: false });
        assert.equal(capDoc.snapshotAvailable, false);
        assert.equal(capDoc.storageCheck?.capacityBlocked, true);
        assert.equal(capDoc.overallStatus, "unhealthy");
        assert.equal(capDoc.ok, false);
        assert.equal(existsSync(probeLogPath), false);
        await capSdk.stopDaemon();

        // 4. Full snapshot with zero ready harnesses -> doctor --no-refresh reports unhealthy, ok: false.
        const emptyBinRoot = path.join(envCtx.rootDir, "empty-bin-root");
        mkdirSync(emptyBinRoot, { recursive: true });
        const emptyPath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          emptyBinRoot,
        );
        const zeroReadyEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: path.join(envCtx.rootDir, "zero-ready-state"),
          STAR_WORKTREES_DIR: path.join(envCtx.rootDir, "zero-ready-wt"),
          PATH: emptyPath,
        };
        const zeroSdk = createStarClient({
          cwd: envCtx.repoDir,
          env: zeroReadyEnv,
        });
        await zeroSdk.listModels({ cwd: envCtx.repoDir, refresh: true });
        const zeroDoc = await zeroSdk.doctor({ refresh: false });
        assert.equal(zeroDoc.snapshotAvailable, true);
        assert.equal(zeroDoc.snapshotStatus, "cached");
        assert.equal(zeroDoc.harnessesSummary?.readyCount, 0);
        assert.equal(zeroDoc.overallStatus, "unhealthy");
        assert.equal(zeroDoc.ok, false);
        await zeroSdk.stopDaemon();

        // 5. Invalid archive configuration while missing full snapshot -> doctor --no-refresh prioritizes unhealthy.
        const badArchiveEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: path.join(envCtx.rootDir, "bad-archive-state"),
          STAR_WORKTREES_DIR: path.join(envCtx.rootDir, "bad-archive-wt"),
          STAR_HUB_INGEST_TOKEN: "orphan_ingest_token_without_url",
        };
        const badArchiveSdk = createStarClient({
          cwd: envCtx.repoDir,
          env: badArchiveEnv,
        });
        await badArchiveSdk.startDaemon();
        const badArchiveDoc = await badArchiveSdk.doctor({ refresh: false });
        assert.equal(badArchiveDoc.snapshotAvailable, false);
        assert.equal(badArchiveDoc.overallStatus, "unhealthy");
        assert.equal(badArchiveDoc.ok, false);
        await badArchiveSdk.stopDaemon();
      },
    );
  });

  void it("scopes doctor outbox counters strictly to the active hub (zero in local_only), merges Outbox text, prints ConfigCallerEnv: unset, and omits mirror fields", async (t) => {
    await withIsolatedTestEnv(t, {}, async (envCtx) => {
      installDirAwareMcodeScript(envCtx.binDir, {});
      const tokenA = "DOCTOR_SCOPE_TOKEN_A_1234";
      const tokenB = "DOCTOR_SCOPE_TOKEN_B_5678";
      const hubA = await startTempHubProxy({
        rootDir: envCtx.rootDir,
        name: "scope-huba",
        ingestToken: tokenA,
        readToken: "scope-read-a",
      });
      const hubB = await startTempHubProxy({
        rootDir: envCtx.rootDir,
        name: "scope-hubb",
        ingestToken: tokenB,
        readToken: "scope-read-b",
      });
      try {
        const setupA = await runSourceCliCommand({
          args: ["setup", "--hub-url", hubA.baseUrl, "--token-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: `${tokenA}\n`,
        });
        assert.equal(setupA.exitCode, 0, setupA.stderr);

        const invA = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "default-dir/model-root",
            "--workspace",
            "inherit",
            "-p",
            "scope-hub-a-turn",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invA.exitCode, 0, invA.stderr);
        const sidA = parseJson<{ readonly sessionId: string }>(invA.stdout).data
          .sessionId;

        const sdk = createStarClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const ackDeadline = Date.now() + 8000;
        let hubAAcked = 0;
        while (Date.now() < ackDeadline) {
          const doc = await sdk.doctor({ refresh: false });
          const outbox = doc.diagnostics?.outbox;
          if (
            outbox?.configuredHubUrl === hubA.baseUrl &&
            outbox.pendingCount === 0 &&
            outbox.ackedCount > 0
          ) {
            hubAAcked = outbox.ackedCount;
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.ok(hubAAcked > 0, "Expected Hub A ackedCount > 0");

        // Pause reporting -> local_only diagnostics must report all-zero outbox counters.
        await sdk.closeSession({ sessionId: sidA });
        const pauseRes = await runSourceCliCommand({
          args: ["setup", "--no-hub"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(pauseRes.exitCode, 0, pauseRes.stderr);

        // Drain close/reclamation facts by briefly resuming Hub A, then pause again cleanly.
        const resumeA = await runSourceCliCommand({
          args: ["setup", "--hub-url", hubA.baseUrl, "--token-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: `${tokenA}\n`,
        });
        assert.equal(resumeA.exitCode, 0, resumeA.stderr);
        const drainDeadline = Date.now() + 8000;
        while (Date.now() < drainDeadline) {
          const doc = await sdk.doctor({ refresh: false });
          if (doc.diagnostics?.outbox.pendingCount === 0) {
            break;
          }
          await new Promise((r) => setTimeout(r, 40));
        }

        const pauseClean = await runSourceCliCommand({
          args: ["setup", "--no-hub"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(pauseClean.exitCode, 0, pauseClean.stderr);

        const pausedDoc = await sdk.doctor({ refresh: false });
        assert.equal(pausedDoc.diagnostics?.outbox.configuredHubUrl, undefined);
        assert.equal(pausedDoc.diagnostics?.outbox.pendingCount, 0);
        assert.equal(pausedDoc.diagnostics?.outbox.pendingBytes, 0);
        assert.equal(pausedDoc.diagnostics?.outbox.ackedCount, 0);
        assert.equal(pausedDoc.diagnostics?.outbox.sync, undefined);

        // Switch to Hub B while Hub B is down so Hub B has 0 acks regardless of heartbeat timing.
        hubB.setDown(true);
        const setupB = await runSourceCliCommand({
          args: ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: `${tokenB}\n`,
        });
        assert.equal(setupB.exitCode, 0, setupB.stderr);

        const cleanEnv: Record<string, string | undefined> = {
          ...envCtx.env,
        };
        delete cleanEnv.STAR_HUB_INGEST_URL;
        delete cleanEnv.STAR_HUB_INGEST_TOKEN;
        delete cleanEnv.STAR_NODE_NAME;

        const docBJson = await runSourceCliCommand({
          args: ["doctor", "--no-refresh"],
          cwd: envCtx.repoDir,
          env: cleanEnv,
        });
        assert.equal(docBJson.exitCode, 0, docBJson.stderr);
        const docB = parseJson<Record<string, unknown>>(docBJson.stdout).data;
        assert.equal("archiveSummary" in docB, false);
        assert.equal(
          "harnesses" in
            ((docB.harnessesSummary as Record<string, unknown> | undefined) ??
              {}),
          false,
        );
        assert.equal(
          "daemonRunning" in
            ((docB.node as Record<string, unknown> | undefined) ?? {}),
          false,
        );
        const diagOutboxB = (
          docB.diagnostics as {
            readonly outbox: {
              readonly configuredHubUrl?: string;
              readonly pendingCount: number;
              readonly pendingBytes: number;
              readonly ackedCount: number;
              readonly sync?: {
                readonly hubUrl: string;
                readonly ackedCount: number;
              };
            };
          }
        ).outbox;
        assert.equal(diagOutboxB.configuredHubUrl, hubB.baseUrl);
        assert.equal(diagOutboxB.pendingCount, 0);
        assert.equal(diagOutboxB.pendingBytes, 0);
        assert.equal(diagOutboxB.ackedCount, 0);
        assert.equal(diagOutboxB.sync?.hubUrl, hubB.baseUrl);
        assert.equal(diagOutboxB.sync?.ackedCount, 0);

        const docBText = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: cleanEnv,
        });
        assert.equal(docBText.exitCode, 0, docBText.stderr);
        assert.match(docBText.stdout, /^ConfigCallerEnv: unset$/mu);
        assert.equal(docBText.stdout.includes("OutboxSync:"), false);
        assert.equal(
          docBText.stdout.includes(`Outbox: hub=${hubB.baseUrl} `),
          true,
        );
        assert.match(
          docBText.stdout,
          new RegExp(
            `^Outbox: hub=${hubB.baseUrl.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")} paused=false auth=\\S+ pendingCount=0 pendingBytes=0 ackedCount=0`,
            "mu",
          ),
        );
      } finally {
        await envCtx.stopDaemonGracefully();
        await hubA.stop();
        await hubB.stop();
      }
    });
  });

  void it(
    "reuses directory-scoped model catalog cache on consecutive create and invoke calls (including unmonitored opencode) and refreshes once on cache miss or unknown model",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const targetDir = path.join(envCtx.rootDir, "target-dir");
        mkdirSync(targetDir, { recursive: true });
        const realTargetDir = realpathSync(targetDir);
        const isolatedBin = path.join(envCtx.rootDir, "cache-bin");
        mkdirSync(isolatedBin, { recursive: true });
        const mcodeModelsPath = path.join(envCtx.rootDir, "mcode-models.json");
        const mcodeProbeLog = path.join(envCtx.rootDir, "mcode-probes.log");
        const opencodeProbeLog = path.join(
          envCtx.rootDir,
          "opencode-probes.log",
        );
        writeFileSync(
          mcodeModelsPath,
          JSON.stringify(["cached/model-a"]),
          "utf8",
        );
        writeFileSync(mcodeProbeLog, "", "utf8");
        writeFileSync(opencodeProbeLog, "", "utf8");

        // Record each `session/new` that is closed without `session/prompt` (i.e. catalog probe)
        // by appending on `session/close`.
        writeExecutableScript(
          path.join(isolatedBin, "mcode"),
          `#!${process.execPath}
const fs = require("node:fs");
const readline = require("node:readline");
const modelsPath = ${JSON.stringify(mcodeModelsPath)};
const probeLogPath = ${JSON.stringify(mcodeProbeLog)};
if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
let seq = 0;
const prompted = new Set();
const sessionCwds = new Map();
const targetDir = ${JSON.stringify(realTargetDir)};
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
const readModels = () => JSON.parse(fs.readFileSync(modelsPath, "utf8"));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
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
  if (req.method === "session/new") {
    seq += 1;
    const sid = "mcode_s_" + String(seq);
    const reqCwd = req.params?.cwd ?? process.cwd();
    const realCwd = fs.existsSync(reqCwd) ? fs.realpathSync(reqCwd) : reqCwd;
    sessionCwds.set(sid, realCwd);
    const models = readModels();
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        sessionId: sid,
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: models[0],
            options: models.map((m) => ({
              value: m,
              name: m,
              _meta: {
                "minimax-code/model": {
                  providerId: "cached",
                  modelId: m,
                  thinking: { effortOptions: ["low", "high"], defaultEffort: "low" },
                },
              },
            })),
          },
          {
            id: "thinkingEffort",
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
  if (req.method === "session/set_config_option") {
    const models = readModels();
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        configOptions: [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: req.params?.value ?? models[0],
            options: models.map((m) => ({
              value: m,
              name: m,
              _meta: {
                "minimax-code/model": {
                  providerId: "cached",
                  modelId: m,
                  thinking: { effortOptions: ["low", "high"], defaultEffort: "low" },
                },
              },
            })),
          },
          {
            id: "thinkingEffort",
            category: "thought_level",
            type: "select",
            currentValue: req.params?.configId === "thinkingEffort" ? req.params.value : "low",
            options: [{ value: "low", name: "low" }, { value: "high", name: "high" }],
          },
        ],
      },
    });
    return;
  }
  if (req.method === "session/prompt") {
    const sid = req.params?.sessionId;
    prompted.add(sid);
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "OK" },
        },
      },
    });
    send({ jsonrpc: "2.0", id: req.id, result: { stopReason: "end_turn" } });
    return;
  }
  if (req.method === "session/close") {
    const sid = req.params?.sessionId;
    if (!prompted.has(sid) && sessionCwds.get(sid) === targetDir) {
      fs.appendFileSync(probeLogPath, "probe:" + sid + "\\n", "utf8");
    }
    send({ jsonrpc: "2.0", id: req.id, result: {} });
  }
});
`,
        );

        writeExecutableScript(
          path.join(isolatedBin, "opencode"),
          `#!${process.execPath}
const fs = require("node:fs");
const http = require("node:http");
const probeLogPath = ${JSON.stringify(opencodeProbeLog)};
const targetDir = ${JSON.stringify(realTargetDir)};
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
      data: [{ id: "opencode-go", name: "OpenCode Go", env: [] }],
    }));
    return;
  }
  if (url.pathname === "/api/model") {
    const dirParam =
      url.searchParams.get("location[directory]") ||
      url.searchParams.get("directory") ||
      req.headers["x-opencode-directory"] ||
      "";
    const realDir = dirParam && fs.existsSync(dirParam) ? fs.realpathSync(dirParam) : dirParam;
    if (realDir === targetDir) {
      fs.appendFileSync(probeLogPath, "probe\\n", "utf8");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      data: [
        { id: "glm-5", modelID: "glm-5", providerID: "opencode-go", name: "GLM-5", enabled: true, capabilities: { reasoning: true }, status: "active" },
      ],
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
`,
        );

        const emptyPathRoot = path.join(envCtx.rootDir, "empty-path-root");
        mkdirSync(emptyPathRoot, { recursive: true });
        const basePath = buildIsolatedPathWithoutHarnesses(
          process.env.PATH,
          new Set(["codex", "opencode", "agy", "mcode"]),
          emptyPathRoot,
        );
        const sdk = createStarClient({
          env: {
            ...envCtx.env,
            PATH: `${isolatedBin}${path.delimiter}${basePath}`,
          },
          cwd: envCtx.repoDir,
        });
        const countLines = (filePath: string) =>
          readFileSync(filePath, "utf8").trim().split("\n").filter(Boolean)
            .length;

        const createdSessionIds: string[] = [];
        try {
          // Cold miss on mcode -> exactly 1 probe.
          const s1 = await sdk.createSession({
            harness: "mcode",
            model: "cached/model-a",
            effort: "low",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(s1.session.sessionId);
          assert.equal(countLines(mcodeProbeLog), 1);

          // Consecutive create & invoke for the same known target -> cache hit (still 1 probe!).
          const s2 = await sdk.createSession({
            harness: "mcode",
            model: "cached/model-a",
            effort: "low",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(s2.session.sessionId);
          const inv1 = await sdk.invoke({
            harness: "mcode",
            model: "cached/model-a",
            effort: "low",
            workspace: "inherit",
            cwd: targetDir,
            prompt: "hello cached",
          });
          createdSessionIds.push(inv1.session.sessionId);
          const waitInv1 = await sdk.waitForTurns({
            ids: [inv1.turn.turnId],
            mode: "all",
            timeoutMs: 10_000,
          });
          assert.equal(waitInv1.turns[0]?.status, "completed");
          assert.equal(countLines(mcodeProbeLog), 1);

          // Newly added model not in cache -> single live refresh updates cache (2 probes total).
          writeFileSync(
            mcodeModelsPath,
            JSON.stringify(["cached/model-a", "cached/model-b"]),
            "utf8",
          );
          const s3 = await sdk.createSession({
            harness: "mcode",
            model: "cached/model-b",
            effort: "high",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(s3.session.sessionId);
          assert.equal(countLines(mcodeProbeLog), 2);

          // Subsequent create for the refreshed model hits cache (still 2 probes!).
          const s4 = await sdk.createSession({
            harness: "mcode",
            model: "cached/model-b",
            effort: "high",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(s4.session.sessionId);
          assert.equal(countLines(mcodeProbeLog), 2);

          // Unmonitored OpenCode (`isCatalogMonitored() === false`) reuses valid directory cache too.
          const oc1 = await sdk.createSession({
            harness: "opencode",
            model: "opencode-go/glm-5",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(oc1.session.sessionId);
          assert.equal(countLines(opencodeProbeLog), 1);
          const oc2 = await sdk.createSession({
            harness: "opencode",
            model: "opencode-go/glm-5",
            workspace: "inherit",
            cwd: targetDir,
          });
          createdSessionIds.push(oc2.session.sessionId);
          assert.equal(countLines(opencodeProbeLog), 1);

          // Unknown OpenCode model triggers exactly one refresh probe (2 total) and fails with MODEL_NOT_FOUND.
          await assert.rejects(
            () =>
              sdk.createSession({
                harness: "opencode",
                model: "opencode-go/nonexistent",
                workspace: "inherit",
                cwd: targetDir,
              }),
            (err: unknown) =>
              isStarClientError(err) && err.code === "MODEL_NOT_FOUND",
          );
          assert.equal(countLines(opencodeProbeLog), 2);
        } finally {
          for (const id of createdSessionIds) {
            await sdk
              .closeSession({ sessionId: id, force: true })
              .catch(() => undefined);
          }
          await sdk.stopDaemon();
        }
      });
    },
  );
});
