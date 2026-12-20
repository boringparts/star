import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { executeSetupCommand } from "../../src/cli/handlers.ts";
import {
  createStarClient,
  isStarClientError,
  type StarClientErrorCategory,
} from "../../src/client/index.ts";
import {
  ensureNodeIdentityAnchor,
  readNodeConfig,
  writeNodeConfigAtomic,
} from "../../src/shared/node-config.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { sanitizeIsolatedBaseEnv } from "../support/codex-test-env.ts";
import {
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
} from "../support/test-harness.ts";

const MAX_UNIX_SOCKET_BYTES = 96;

interface IsolatedSetupSandbox {
  readonly rootDir: string;
  readonly sockDir: string;
  readonly binDir: string;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly socketPath: string;
  readonly env: Record<string, string | undefined>;
}

const activeSandboxes: IsolatedSetupSandbox[] = [];
const activeCleanups: (() => Promise<void>)[] = [];

function initTempGitRepo(repoDir: string): string {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "setup-test@example.test"], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", "Setup Test"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "# setup test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
  return realpathSync(repoDir);
}

function createSetupSandbox(prefix: string): IsolatedSetupSandbox {
  const baseTmp = tmpdir();
  const rootDir = realpathSync(
    mkdtempSync(path.join(baseTmp, `star-${prefix}-`)),
  );
  const binDir = path.join(rootDir, "bin");
  const stateDir = path.join(rootDir, "state");
  const worktreesDir = path.join(rootDir, "worktrees");
  let sockDir = mkdtempSync(path.join(baseTmp, "ss-"));
  let socketPath = path.join(sockDir, "d.sock");
  if (Buffer.byteLength(socketPath, "utf8") >= MAX_UNIX_SOCKET_BYTES) {
    rmSync(sockDir, { recursive: true, force: true });
    sockDir = mkdtempSync(path.join("/tmp", "ss-"));
    socketPath = path.join(sockDir, "d.sock");
  }
  mkdirSync(binDir, { recursive: true });

  const base = sanitizeIsolatedBaseEnv(process.env);
  delete base.STAR_NODE_NAME;
  delete base.STAR_HUB_INGEST_URL;
  delete base.STAR_HUB_INGEST_TOKEN;
  delete base.STAR_HUB_READ_URL;
  delete base.STAR_HUB_READ_TOKEN;
  delete base.STAR_MANAGED;
  delete base.STAR_SUBAGENT_DEPTH;

  const homeDir = path.join(rootDir, "home");
  mkdirSync(homeDir, { recursive: true });

  const env: Record<string, string | undefined> = {
    ...base,
    HOME: homeDir,
    PATH: `${binDir}${path.delimiter}${base.PATH ?? ""}`,
    STAR_STATE_DIR: stateDir,
    STAR_WORKTREES_DIR: worktreesDir,
    STAR_SOCKET_PATH: socketPath,
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_HUB_SYNC_INTERVAL_MS: "50",
    STAR_HUB_RETRY_BASE_MS: "40",
    STAR_HUB_RETRY_MAX_MS: "120",
  };

  const sandbox: IsolatedSetupSandbox = {
    rootDir,
    sockDir,
    binDir,
    stateDir,
    worktreesDir,
    socketPath,
    env,
  };
  activeSandboxes.push(sandbox);
  return sandbox;
}

async function waitForPidExit(
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 25));
    } catch {
      return true;
    }
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function stopPidIfAlive(pid: number | undefined): Promise<void> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) {
    return;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  if (await waitForPidExit(pid, 4000)) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited.
    return;
  }
  // Wait briefly after SIGKILL so the kernel/event loop reaps the daemon and closes its fds before rm.
  await waitForPidExit(pid, 2000);
}

function readFallbackDaemonPids(stateDir: string): readonly number[] {
  const pids = new Set<number>();
  // When the daemon IPC socket is already closed (mid-shutdown or ungraceful exit),
  // daemon.owner.json / daemon.json / daemon.startup.lock may still hold the daemon PID.
  for (const filename of [
    "daemon.owner.json",
    "daemon.json",
    "daemon.startup.lock",
  ]) {
    const filePath = path.join(stateDir, filename);
    try {
      if (!lstatSync(filePath).isFile()) {
        continue;
      }
      const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (typeof raw === "object" && raw !== null && "pid" in raw) {
        const pid = raw.pid;
        if (
          typeof pid === "number" &&
          Number.isInteger(pid) &&
          pid > 0 &&
          pid !== process.pid
        ) {
          pids.add(pid);
        }
      }
    } catch {
      // Missing, unreadable, or malformed record; check next candidate.
    }
  }
  return [...pids];
}

async function cleanupSandbox(sandbox: IsolatedSetupSandbox): Promise<void> {
  try {
    const client = createStarClient({ env: sandbox.env });
    const status = await client.getDaemonStatus().catch(() => undefined);
    if (status?.running && status.pid !== undefined) {
      await stopPidIfAlive(status.pid);
    } else {
      for (const pid of readFallbackDaemonPids(sandbox.stateDir)) {
        await stopPidIfAlive(pid);
      }
    }
  } catch {
    // Best-effort daemon shutdown on teardown.
  }
  const teardownRmOptions = {
    recursive: true,
    force: true,
    maxRetries: 15,
    retryDelay: 100,
  } as const;
  await rm(sandbox.sockDir, teardownRmOptions);
  await rm(sandbox.rootDir, teardownRmOptions);
}

afterEach(async () => {
  while (activeCleanups.length > 0) {
    const fn = activeCleanups.pop()!;
    await fn().catch(() => {});
  }
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop()!;
    await cleanupSandbox(sb);
  }
});

async function expectStarError(
  promise: Promise<unknown>,
  expected: {
    readonly category: StarClientErrorCategory;
    readonly code?: string;
    readonly notContaining?: readonly string[];
  },
) {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(
    isStarClientError(caught),
    `Expected StarClientError, got: ${String(caught)}`,
  );
  assert.equal(caught.category, expected.category);
  if (expected.code !== undefined) {
    assert.equal(caught.code, expected.code);
  }
  for (const secret of expected.notContaining ?? []) {
    assert.equal(
      caught.message.includes(secret),
      false,
      "Error message must not leak secret fragment",
    );
  }
  return caught;
}

async function reserveEphemeralPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close();
        reject(new Error("Expected numeric port"));
        return;
      }
      const port = addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function startBuiltHubServer(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
  readonly port?: number;
}): Promise<{
  readonly port: number;
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const port = options.port ?? (await reserveEphemeralPort());
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: String(port),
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

  const stop = async (): Promise<void> => {
    if (server.exitCode !== null || server.signalCode !== null) {
      return;
    }
    const closed = new Promise<void>((resolve) => {
      server.once("close", () => resolve());
    });
    server.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (server.exitCode === null) {
        server.kill("SIGKILL");
      }
    }, 3000);
    await closed;
    clearTimeout(timer);
  };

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
        rl.close();
        reject(
          new Error(
            `Hub exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
      });
    });
    return { port, baseUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

function installMockOpencodeForSetupTests(options: {
  readonly binDir: string;
  readonly envDumpDir: string;
}): void {
  mkdirSync(options.envDumpDir, { recursive: true });
  const mockOcPath = path.join(options.binDir, "opencode");
  writeFileSync(
    mockOcPath,
    `#!${process.execPath}
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
if (args[0] !== "serve") {
  process.exit(2);
}

const dumpPath = path.join(${JSON.stringify(options.envDumpDir)}, "child-env-" + String(process.pid) + ".json");
fs.writeFileSync(dumpPath, JSON.stringify(process.env), "utf8");

const password = process.env.OPENCODE_PASSWORD || "";
const expectedAuth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
const sseClients = new Set();
let sesSeq = 0;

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

async function waitForFile(filePath, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
}

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end();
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
  if (u.pathname === "/api/model/default") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { providerID: "acme", id: "shared-model" } }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [{
        id: "shared-model",
        modelID: "shared-model",
        providerID: "acme",
        name: "Shared Model",
        type: "chat",
        enabled: true,
        status: "active",
        variants: [{ id: "high" }],
        cost: [],
      }],
    }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { budgets: [] } }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_oc_setup_" + String(++sesSeq);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: sid, location: body.location } }));
    return;
  }
  const sesGetMatch = /^\\/api\\/session\\/([^/]+)$/.exec(u.pathname);
  if (req.method === "GET" && sesGetMatch) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: decodeURIComponent(sesGetMatch[1]) } }));
    return;
  }
  const msgListMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(u.pathname);
  if (req.method === "GET" && msgListMatch) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = decodeURIComponent(promptMatch[1]);
    const body = await readJson(req);
    const text = String(body.text || "");
    const inbId = "inb_" + sid + "_" + String(Date.now());
    const msgId = "msg_" + sid + "_" + String(Date.now());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: inbId, sessionID: sid } }));

    emitSse({ id: "e1", type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "e2", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: inbId } });
    emitSse({
      id: "e3",
      type: "session.step.started",
      data: { sessionID: sid, assistantMessageID: msgId, model: { providerID: "acme", id: "shared-model", variant: "high" } },
    });

    if (text.startsWith("wait-gate:")) {
      const rest = text.slice("wait-gate:".length);
      const sep = rest.indexOf("|");
      const startedFile = sep >= 0 ? rest.slice(0, sep) : rest;
      const releaseFile = sep >= 0 ? rest.slice(sep + 1) : rest;
      fs.writeFileSync(startedFile, "started\\n", "utf8");
      await waitForFile(releaseFile, 15000);
    }

    emitSse({
      id: "e4",
      type: "session.text.ended",
      data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "done:" + text },
    });
    emitSse({ id: "e5", type: "session.execution.succeeded", data: { sessionID: sid } });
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
    "utf8",
  );
  chmodSync(mockOcPath, 0o755);
}

async function listHubSessionIds(
  baseUrl: string,
  readToken: string,
): Promise<readonly string[]> {
  const res = await fetch(`${baseUrl}/api/v2/sessions?limit=100`, {
    headers: { authorization: `Bearer ${readToken}` },
  });
  assert.equal(res.status, 200);
  const rawBody: unknown = await res.json();
  if (
    typeof rawBody !== "object" ||
    rawBody === null ||
    !("items" in rawBody) ||
    !Array.isArray(rawBody.items)
  ) {
    throw new Error("Expected session list items");
  }
  const ids: string[] = [];
  for (const item of rawBody.items) {
    if (
      typeof item === "object" &&
      item !== null &&
      "sessionId" in item &&
      typeof item.sessionId === "string"
    ) {
      ids.push(item.sessionId);
    }
  }
  return ids;
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) {
      return val;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for ${description}`,
  );
}

function parseSetupCliEnvelope(raw: string): {
  readonly kind: string;
  readonly variant: string;
  readonly data: Record<string, unknown>;
} {
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !("kind" in parsed) ||
    typeof parsed.kind !== "string" ||
    !("variant" in parsed) ||
    typeof parsed.variant !== "string" ||
    !("data" in parsed) ||
    typeof parsed.data !== "object" ||
    parsed.data === null
  ) {
    throw new Error(`Expected CLI v3 envelope JSON, got: ${raw}`);
  }
  return {
    kind: parsed.kind,
    variant: parsed.variant,
    data: { ...parsed.data },
  };
}

void describe("Node setup SDK and configuration lifecycle", () => {
  void it("enforces STAR_MANAGED guard and rejects invalid SDK configureNode inputs without side effects or token leaks", async () => {
    const sb = createSetupSandbox("sdk-guard");

    await expectStarError(
      (async () => {
        const managedClient = createStarClient({
          env: { ...sb.env, STAR_MANAGED: "1" },
        });
        return await managedClient.configureNode({
          hubUrl: "http://127.0.0.1:4310",
          ingestToken: "tok_should_not_touch_disk",
        });
      })(),
      { category: "managed_forbidden", code: "MANAGED_RECURSION_FORBIDDEN" },
    );
    assert.equal(existsSync(sb.stateDir), false);

    const client = createStarClient({ env: sb.env });
    await expectStarError(client.configureNode({}), {
      category: "invalid_argument",
      code: "EMPTY_SETUP_OPTIONS",
    });
    await expectStarError(
      client.configureNode({ applyOnly: true, noHub: true }),
      { category: "invalid_argument", code: "CONFLICTING_SETUP_OPTIONS" },
    );
    await expectStarError(
      client.configureNode({
        noHub: true,
        hubUrl: "http://127.0.0.1:4310",
        ingestToken: "tok_a",
      }),
      { category: "invalid_argument", code: "CONFLICTING_SETUP_OPTIONS" },
    );
    await expectStarError(
      client.configureNode({ hubUrl: "http://127.0.0.1:4310" }),
      { category: "invalid_argument", code: "MISSING_HUB_AUTH_PAIR" },
    );
    await expectStarError(
      client.configureNode({ authOnly: true, nodeName: "alpha" }),
      { category: "invalid_argument", code: "INVALID_AUTH_ONLY_USAGE" },
    );
    await expectStarError(
      client.configureNode({
        hubUrl: "https://user:pass_secret@hub.example.test/api?x=1",
        ingestToken: "tok_valid",
      }),
      {
        category: "invalid_argument",
        code: "INVALID_HUB_URL",
        notContaining: ["pass_secret"],
      },
    );
    await expectStarError(
      client.configureNode({
        hubUrl: "http://127.0.0.1:4310",
        ingestToken: "tok_secret_with\nnewline",
      }),
      {
        category: "invalid_argument",
        code: "INVALID_INGEST_TOKEN",
        notContaining: ["tok_secret_with"],
      },
    );
    assert.equal(existsSync(sb.stateDir), false);
  });

  void it("supports cold setup without spawning daemon, shares config across repos, enforces 0o700/0o600 permissions, and forbids renaming an initialized node", async () => {
    const sb = createSetupSandbox("sdk-cold");
    const repo1 = initTempGitRepo(path.join(sb.rootDir, "repo1"));
    const repo2 = initTempGitRepo(path.join(sb.rootDir, "repo2"));
    mkdirSync(sb.stateDir, { recursive: true, mode: 0o755 });
    chmodSync(sb.stateDir, 0o755);

    const client = createStarClient({ cwd: repo1, env: sb.env });
    const pre = await client.configureNode({ nodeName: "alpha-node" });
    assert.equal(pre.action, "configured");
    assert.equal(pre.saved, true);
    assert.equal(pre.appliedToDaemon, false);
    assert.equal(pre.daemonRunning, false);
    assert.equal(pre.preConfiguredNodeId, "alpha-node");
    assert.equal(pre.nodeId, undefined);
    assert.equal(existsSync(path.join(sb.stateDir, "star.sqlite")), false);
    assert.equal(statSync(sb.stateDir).mode & 0o077, 0);
    assert.equal(statSync(pre.configPath).mode & 0o777, 0o600);

    // Pre-configured node identity can still change before initialization.
    const rePre = await client.configureNode({ nodeName: "beta-node" });
    assert.equal(rePre.preConfiguredNodeId, "beta-node");

    const hubA = "http://127.0.0.1:4311/";
    const tokA = "tok_cold_secret_alpha";
    const coldHub = await client.configureNode({
      hubUrl: hubA,
      ingestToken: tokA,
    });
    assert.equal(coldHub.archiveMode, "hub");
    assert.equal(coldHub.archiveHubUrl, "http://127.0.0.1:4311");
    assert.equal(coldHub.preConfiguredNodeId, "beta-node");
    assert.equal(JSON.stringify(coldHub).includes(tokA), false);
    assert.equal(existsSync(path.join(sb.stateDir, "star.sqlite")), false);

    // Second repo shares the same node state directory and config.
    const clientRepo2 = createStarClient({ cwd: repo2, env: sb.env });
    const statusBeforeBoot = await clientRepo2.getDaemonStatus();
    assert.equal(statusBeforeBoot.running, false);
    assert.equal(statusBeforeBoot.config.configPath, coldHub.configPath);
    assert.equal(
      statusBeforeBoot.config.archiveHubUrl,
      "http://127.0.0.1:4311",
    );

    // Boot daemon -> picks up beta-node and http://127.0.0.1:4311 cleanly.
    const started = await clientRepo2.startDaemon();
    assert.equal(started.running, true);
    assert.equal(started.nodeId, "beta-node");
    assert.equal(started.config.archiveMode, "hub");
    assert.equal(started.config.archiveHubUrl, "http://127.0.0.1:4311");

    // Once initialized, renaming must fail cleanly while identical name is idempotent.
    await expectStarError(client.configureNode({ nodeName: "gamma-node" }), {
      category: "node_conflict",
      code: "NODE_ALREADY_INITIALIZED",
    });
    const sameName = await client.configureNode({ nodeName: "beta-node" });
    assert.equal(sameName.nodeId, "beta-node");
    assert.equal(sameName.appliedToDaemon, true);
  });

  void it("hot-reloads live config via applyOnly, detects pending manual edits, and rejects corrupt files safely", async () => {
    const sb = createSetupSandbox("sdk-hot");
    const client = createStarClient({ env: sb.env });
    const started = await client.startDaemon();
    assert.equal(started.running, true);
    const originalPid = started.pid;
    const originalInstanceId = started.daemonInstanceId;

    const hubB = "http://127.0.0.1:4322";
    const switched = await client.configureNode({
      hubUrl: hubB,
      ingestToken: "tok_hot_b",
    });
    assert.equal(switched.saved, true);
    assert.equal(switched.appliedToDaemon, true);
    assert.equal(switched.daemonRunning, true);
    assert.equal(switched.pid, originalPid);
    assert.equal(switched.daemonInstanceId, originalInstanceId);
    assert.equal(switched.archiveHubUrl, hubB);

    // Manual edit on disk must not take effect until applyOnly is called.
    const hubC = "http://127.0.0.1:4323";
    writeNodeConfigAtomic(realpathSync(sb.stateDir), {
      schemaVersion: 1,
      nodeId: started.nodeId,
      defaultHubUrl: hubC,
      hubs: {
        [hubC]: {
          ingestToken: "tok_manual_c",
          updatedAt: new Date().toISOString(),
        },
      },
      updatedAt: new Date().toISOString(),
    });
    const beforeApply = await client.getDaemonStatus();
    assert.equal(beforeApply.config.archiveHubUrl, hubB);
    assert.equal(beforeApply.config.hasPendingConfigChanges, true);

    const appliedManual = await client.configureNode({ applyOnly: true });
    assert.equal(appliedManual.action, "applied");
    assert.equal(appliedManual.saved, false);
    assert.equal(appliedManual.appliedToDaemon, true);
    assert.equal(appliedManual.archiveHubUrl, hubC);
    assert.equal(appliedManual.pid, originalPid);
    assert.equal(appliedManual.daemonInstanceId, originalInstanceId);

    const afterApply = await client.getDaemonStatus();
    assert.equal(afterApply.config.archiveHubUrl, hubC);
    assert.equal(afterApply.config.hasPendingConfigChanges, false);

    // Corrupt manual file -> applyOnly rejects with 409 NODE_CONFIG_CORRUPT, leaving daemon on hubC and file intact.
    writeFileSync(switched.configPath, "{ invalid json !!!", "utf8");
    await expectStarError(client.configureNode({ applyOnly: true }), {
      category: "config_conflict",
      code: "NODE_CONFIG_CORRUPT",
    });
    assert.equal(
      readFileSync(switched.configPath, "utf8"),
      "{ invalid json !!!",
    );
    const statusDuringCorrupt = await client.getDaemonStatus();
    assert.equal(statusDuringCorrupt.config.archiveHubUrl, hubC);
    assert.equal(statusDuringCorrupt.config.configState, "corrupt");

    // Repair config on disk, stop daemon, then validate stopped applyOnly without starting daemon.
    writeNodeConfigAtomic(realpathSync(sb.stateDir), {
      schemaVersion: 1,
      nodeId: started.nodeId,
      defaultHubUrl: null,
      hubs: {},
      updatedAt: new Date().toISOString(),
    });
    await stopPidIfAlive(originalPid);

    const stoppedApply = await client.configureNode({ applyOnly: true });
    assert.equal(stoppedApply.action, "applied");
    assert.equal(stoppedApply.saved, false);
    assert.equal(stoppedApply.appliedToDaemon, false);
    assert.equal(stoppedApply.daemonRunning, false);
    assert.equal(stoppedApply.archiveMode, "local_only");
    const afterStoppedApply = await client.getDaemonStatus();
    assert.equal(afterStoppedApply.running, false);
  });

  void it("exposes non-interactive star setup CLI with strict usage constraints, real subprocess stdin, and secret redaction", async () => {
    const sb = createSetupSandbox("cli-cold");

    const helpRes = await runSourceCliCommand({
      args: ["setup", "--help"],
      cwd: sb.rootDir,
      env: sb.env,
    });
    assert.equal(helpRes.exitCode, 0);
    assert.equal(helpRes.stdout.includes("--token-stdin"), true);
    assert.equal(helpRes.stdout.includes("--no-hub"), true);
    assert.equal(helpRes.stdout.includes("--auth-only"), true);
    assert.equal(helpRes.stdout.includes("--apply"), true);
    assert.equal(helpRes.stdout.includes("--from-env"), false);

    // Usage constraint violations must exit with code 2.
    const usageInvalidCases: readonly (readonly string[])[] = [
      ["setup"],
      ["setup", "--from-env"],
      ["setup", "--token", "bad"],
      ["setup", "--hub-url", "http://127.0.0.1:4310"],
      ["setup", "--token-stdin"],
      ["setup", "--auth-only", "--node-name", "alpha"],
      [
        "setup",
        "--no-hub",
        "--hub-url",
        "http://127.0.0.1:4310",
        "--token-stdin",
      ],
      ["setup", "--no-hub", "--auth-only"],
      ["setup", "--apply", "--no-hub"],
      [
        "setup",
        "--apply",
        "--hub-url",
        "http://127.0.0.1:4310",
        "--token-stdin",
      ],
      ["setup", "--apply", "--node-name", "alpha"],
    ];
    for (const args of usageInvalidCases) {
      const bad = await runSourceCliCommand({
        args,
        cwd: sb.rootDir,
        env: sb.env,
        stdin: "unused\n",
      });
      assert.equal(
        bad.exitCode,
        2,
        `Expected exitCode=2 for args=${JSON.stringify(args)}, got ${String(bad.exitCode)} stderr=${bad.stderr}`,
      );
    }

    // Managed caller guard blocks CLI setup with zero disk or stdin side effects.
    const managedCli = await runSourceCliCommand({
      args: ["setup", "--hub-url", "http://127.0.0.1:4310", "--token-stdin"],
      cwd: sb.rootDir,
      env: { ...sb.env, STAR_MANAGED: "1" },
      stdin: "managed_secret_tok\n",
    });
    assert.equal(managedCli.exitCode, 1);
    assert.equal(managedCli.stderr.includes("managed_secret_tok"), false);
    assert.equal(existsSync(sb.stateDir), false);

    // Real subprocess CLI via piped stdin sets token without leaking plaintext or prefix.
    const cliEntry = path.join(packageRoot, "src", "cli.ts");
    const secretSubTok = "subproc_ingest_secret_value_789";
    const subProc = await spawnCliProcess({
      executable: process.execPath,
      prefix: [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        cliEntry,
      ],
      args: [
        "setup",
        "--node-name",
        "cli-sub-node",
        "--hub-url",
        "http://127.0.0.1:4319",
        "--token-stdin",
        "--output",
        "text",
      ],
      cwd: sb.rootDir,
      env: sb.env,
      stdin: `${secretSubTok}\r\n`,
    });
    assert.equal(subProc.exitCode, 0, subProc.stderr);
    assert.equal(subProc.stdout.includes(secretSubTok), false);
    assert.equal(subProc.stdout.includes("subproc_ingest"), false);
    assert.equal(subProc.stderr.includes(secretSubTok), false);
    assert.equal(existsSync(path.join(sb.stateDir, "star.sqlite")), false);

    // Stdin rejection must never echo any part of an invalid secret.
    for (const badTokenCase of ["", "\n", "tok_frag\n\n", "tok_frag two\n"]) {
      const badTok = await spawnCliProcess({
        executable: process.execPath,
        prefix: [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          cliEntry,
        ],
        args: ["setup", "--hub-url", "http://127.0.0.1:4319", "--token-stdin"],
        cwd: sb.rootDir,
        env: sb.env,
        stdin: badTokenCase,
      });
      assert.equal(badTok.exitCode, 1);
      assert.equal(badTok.stderr.includes("tok_frag"), false);
      assert.equal(badTok.stdout.includes("tok_frag"), false);
    }

    // Boot daemon and verify CLI refuses rename after initialization.
    const startedCli = await runSourceCliCommand({
      args: ["daemon", "start"],
      cwd: sb.rootDir,
      env: sb.env,
    });
    assert.equal(startedCli.exitCode, 0, startedCli.stderr);
    const renameCli = await runSourceCliCommand({
      args: ["setup", "--node-name", "cli-renamed"],
      cwd: sb.rootDir,
      env: sb.env,
    });
    assert.equal(renameCli.exitCode, 1);
    const renameErr = parseSetupCliEnvelope(renameCli.stderr);
    assert.equal(renameErr.data.code, "NODE_ALREADY_INITIALIZED");
    assert.equal(
      typeof renameErr.data.message === "string" &&
        renameErr.data.message.includes("cli-sub-node"),
      true,
    );
  });

  void it(
    "handles live Hub A -> B switching mid-turn while A is offline, keeps active turn and child env leak-free, isolates records across Hubs, and reclaims old credentials post-drain",
    { timeout: 60_000 },
    async () => {
      const sb = createSetupSandbox("hub-switch");
      const repo1 = initTempGitRepo(path.join(sb.rootDir, "repo1"));
      const repo2 = initTempGitRepo(path.join(sb.rootDir, "repo2"));
      const envDumpDir = path.join(sb.rootDir, "child-env-dumps");
      installMockOpencodeForSetupTests({ binDir: sb.binDir, envDumpDir });

      const tokA = "secret_ingest_hub_a_111";
      const readA = "secret_read_hub_a_111";
      const tokB = "secret_ingest_hub_b_222";
      const readB = "secret_read_hub_b_222";

      const hubADb = path.join(sb.rootDir, "hub-a.sqlite");
      const hubBDb = path.join(sb.rootDir, "hub-b.sqlite");
      let hubA = await startBuiltHubServer({
        dbPath: hubADb,
        ingestToken: tokA,
        readToken: readA,
      });
      activeCleanups.push(() => hubA.stop());
      const hubB = await startBuiltHubServer({
        dbPath: hubBDb,
        ingestToken: tokB,
        readToken: readB,
      });
      activeCleanups.push(() => hubB.stop());

      // Cold configure Hub A via CLI stdin and start daemon.
      const initSetup = await runSourceCliCommand({
        args: [
          "setup",
          "--node-name",
          "switch-node-1",
          "--hub-url",
          hubA.baseUrl,
          "--token-stdin",
        ],
        cwd: repo1,
        env: sb.env,
        stdin: `${tokA}\n`,
      });
      assert.equal(initSetup.exitCode, 0, initSetup.stderr);

      const client1 = createStarClient({ cwd: repo1, env: sb.env });
      const started = await client1.startDaemon();
      assert.equal(started.running, true);
      const originalPid = started.pid;
      const originalInstanceId = started.daemonInstanceId;

      // Start Session A on repo1 archived to Hub A, with Turn 1 paused in flight.
      const s1Created = await client1.createSession({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
      });
      const startedGate = path.join(sb.rootDir, "t1.started");
      const releaseGate = path.join(sb.rootDir, "t1.release");
      const turn1 = await client1.sendTurn({
        sessionId: s1Created.session.sessionId,
        prompt: `wait-gate:${startedGate}|${releaseGate}`,
      });
      await waitFor(
        async () => (existsSync(startedGate) ? true : undefined),
        10_000,
        "Turn 1 mock execution start",
      );

      // Take Hub A offline BEFORE switching default Hub A -> B while Session A is open and mid-turn!
      await hubA.stop();

      const switchRes = await runSourceCliCommand({
        args: ["setup", "--hub-url", hubB.baseUrl, "--token-stdin"],
        cwd: repo2,
        env: sb.env,
        stdin: `${tokB}\n`,
      });
      assert.equal(switchRes.exitCode, 0, switchRes.stderr);
      assert.equal(switchRes.stdout.includes(tokB), false);
      assert.equal(switchRes.stdout.includes(tokA), false);

      const switchEnv = parseSetupCliEnvelope(switchRes.stdout);
      assert.equal(switchEnv.data.pid, originalPid);
      assert.equal(switchEnv.data.daemonInstanceId, originalInstanceId);
      assert.equal(switchEnv.data.archiveHubUrl, hubB.baseUrl);
      assert.ok(
        Array.isArray(switchEnv.data.configuredHubUrls) &&
          switchEnv.data.configuredHubUrls.includes(hubA.baseUrl),
      );
      assert.ok(
        Array.isArray(switchEnv.data.configuredHubUrls) &&
          switchEnv.data.configuredHubUrls.includes(hubB.baseUrl),
      );

      // Create Session B on repo2 -> archives to Hub B immediately while Turn 1 on Session A still runs.
      const client2 = createStarClient({ cwd: repo2, env: sb.env });
      const s2Invoke = await client2.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
        prompt: "session-for-hub-b",
      });
      await waitFor(
        async () => {
          const st = await client2.getTurnStatus({
            turnId: s2Invoke.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "Session B turn completion",
      );
      await client2.closeSession({ sessionId: s2Invoke.session.sessionId });

      await waitFor(
        async () => {
          const ids = await listHubSessionIds(hubB.baseUrl, readB);
          return ids.includes(s2Invoke.session.sessionId) ? ids : undefined;
        },
        10_000,
        "Session B delivery to Hub B",
      );

      // Release Turn 1 -> completes cleanly without interruption; follow-up Turn 2 on Session A still targets Hub A!
      writeFileSync(releaseGate, "go\n", "utf8");
      await waitFor(
        async () => {
          const st = await client1.getTurnStatus({ turnId: turn1.turn.turnId });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "Turn 1 completion",
      );

      const turn2 = await client1.sendTurn({
        sessionId: s1Created.session.sessionId,
        prompt: "followup-still-on-hub-a",
      });
      await waitFor(
        async () => {
          const st = await client1.getTurnStatus({ turnId: turn2.turn.turnId });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "Turn 2 completion",
      );
      await client1.closeSession({ sessionId: s1Created.session.sessionId });

      // Restart Hub A on the same port/DB -> buffered Session A turns + close flush to Hub A automatically!
      hubA = await startBuiltHubServer({
        dbPath: hubADb,
        ingestToken: tokA,
        readToken: readA,
        port: hubA.port,
      });

      await waitFor(
        async () => {
          const idsA = await listHubSessionIds(hubA.baseUrl, readA);
          return idsA.includes(s1Created.session.sessionId) ? idsA : undefined;
        },
        10_000,
        "Session A backlog recovery to Hub A",
      );

      // Verify strict cross-Hub isolation & post-drain pruning of Hub A credential.
      const finalHubAIds = await listHubSessionIds(hubA.baseUrl, readA);
      const finalHubBIds = await listHubSessionIds(hubB.baseUrl, readB);
      assert.deepStrictEqual(finalHubAIds, [s1Created.session.sessionId]);
      assert.deepStrictEqual(finalHubBIds, [s2Invoke.session.sessionId]);

      await waitFor(
        async () => {
          const disk = readNodeConfig(realpathSync(sb.stateDir));
          return disk.kind === "ok" &&
            disk.config.hubs[hubA.baseUrl] === undefined
            ? true
            : undefined;
        },
        10_000,
        "post-drain reclamation of retired Hub A credential",
      );

      // Verify managed harness subprocess never receives Hub credentials or URLs.
      const diag = await runSourceCliCommand({
        args: ["doctor"],
        cwd: repo1,
        env: sb.env,
      });
      assert.equal(diag.exitCode, 0);
      assert.equal(diag.stdout.includes(tokA), false);
      assert.equal(diag.stdout.includes(tokB), false);

      const envFiles = readdirSync(envDumpDir).filter((f) =>
        f.endsWith(".json"),
      );
      assert.ok(envFiles.length > 0, "Expected at least one worker env dump");
      const dumpedRaw: unknown = JSON.parse(
        readFileSync(path.join(envDumpDir, envFiles[0]!), "utf8"),
      );
      assert.ok(typeof dumpedRaw === "object" && dumpedRaw !== null);
      const dumpedEnv = Object.fromEntries(Object.entries(dumpedRaw));
      assert.equal(dumpedEnv.STAR_MANAGED, "1");
      assert.equal(dumpedEnv.STAR_HUB_INGEST_URL, undefined);
      assert.equal(dumpedEnv.STAR_HUB_INGEST_TOKEN, undefined);
      assert.equal(dumpedEnv.STAR_HUB_READ_URL, undefined);
      assert.equal(dumpedEnv.STAR_HUB_READ_TOKEN, undefined);
    },
  );

  void it(
    "recovers paused ephemeral backlog via --auth-only without changing default Hub and supports --no-hub without breaking existing Hub sessions",
    { timeout: 60_000 },
    async () => {
      const sb = createSetupSandbox("auth-nohub");
      const repo1 = initTempGitRepo(path.join(sb.rootDir, "repo1"));
      installMockOpencodeForSetupTests({
        binDir: sb.binDir,
        envDumpDir: path.join(sb.rootDir, "child-env-dumps"),
      });

      const tokA = "ephem_tok_hub_a_333";
      const readA = "ephem_read_hub_a_333";
      const tokB = "persisted_tok_hub_b_444";
      const readB = "persisted_read_hub_b_444";

      const hubADb = path.join(sb.rootDir, "hub-a.sqlite");
      const hubBDb = path.join(sb.rootDir, "hub-b.sqlite");
      const hubAOfflinePort = await reserveEphemeralPort();
      const hubAUrl = `http://127.0.0.1:${String(hubAOfflinePort)}`;
      const hubB = await startBuiltHubServer({
        dbPath: hubBDb,
        ingestToken: tokB,
        readToken: readB,
      });
      activeCleanups.push(() => hubB.stop());

      // 1. Start daemon with ephemeral STAR_HUB_INGEST_URL/STAR_HUB_INGEST_TOKEN while Hub A is offline, create S_ephem, and verify env secret is NEVER saved to config.json.
      const ephemEnv = {
        ...sb.env,
        STAR_HUB_INGEST_URL: hubAUrl,
        STAR_HUB_INGEST_TOKEN: tokA,
      };
      const ephemClient = createStarClient({ cwd: repo1, env: ephemEnv });
      const ephemSession = await ephemClient.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
        prompt: "ephem-backlog-turn",
      });
      await waitFor(
        async () => {
          const st = await ephemClient.getTurnStatus({
            turnId: ephemSession.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "ephemeral session turn completion",
      );
      await ephemClient.closeSession({
        sessionId: ephemSession.session.sessionId,
      });

      const diskBeforeStop = readNodeConfig(realpathSync(sb.stateDir));
      assert.equal(diskBeforeStop.kind, "ok");
      if (diskBeforeStop.kind === "ok") {
        assert.equal(diskBeforeStop.config.defaultHubUrl, null);
        assert.deepStrictEqual(diskBeforeStop.config.hubs, {});
      }
      const statusBeforeStop = await ephemClient.getDaemonStatus();
      await stopPidIfAlive(statusBeforeStop.pid);

      // 2. Configure Hub B cleanly and restart WITHOUT ephemeral Hub A env -> Hub A enters missing_token while Hub B syncs cleanly.
      const cleanClient = createStarClient({ cwd: repo1, env: sb.env });
      await cleanClient.configureNode({
        hubUrl: hubB.baseUrl,
        ingestToken: tokB,
      });
      const restarted = await cleanClient.startDaemon();
      assert.equal(restarted.running, true);
      assert.equal(restarted.config.archiveHubUrl, hubB.baseUrl);

      const sB1 = await cleanClient.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
        prompt: "hub-b-session-1",
      });
      await waitFor(
        async () => {
          const ids = await listHubSessionIds(hubB.baseUrl, readB);
          return ids.includes(sB1.session.sessionId) ? ids : undefined;
        },
        10_000,
        "Hub B initial session sync",
      );

      const docPaused = parseSetupCliEnvelope(
        (
          await runSourceCliCommand({
            args: ["doctor"],
            cwd: repo1,
            env: sb.env,
          })
        ).stdout,
      );
      const diagnosticsObj = docPaused.data.diagnostics;
      assert.ok(
        typeof diagnosticsObj === "object" &&
          diagnosticsObj !== null &&
          "outbox" in diagnosticsObj,
      );
      const outboxObj = diagnosticsObj.outbox;
      assert.ok(
        typeof outboxObj === "object" &&
          outboxObj !== null &&
          "hubs" in outboxObj &&
          Array.isArray(outboxObj.hubs),
      );
      const pausedA = outboxObj.hubs.find(
        (h): h is { readonly hubUrl: string; readonly authState?: string } =>
          typeof h === "object" &&
          h !== null &&
          "hubUrl" in h &&
          h.hubUrl === hubAUrl,
      );
      assert.equal(pausedA?.authState, "missing_token");

      // 3. Start Hub A, run --auth-only -> recovers Hub A backlog WITHOUT changing defaultHubUrl (= Hub B).
      const hubA = await startBuiltHubServer({
        dbPath: hubADb,
        ingestToken: tokA,
        readToken: readA,
        port: hubAOfflinePort,
      });
      activeCleanups.push(() => hubA.stop());

      const authOnlyRes = await runSourceCliCommand({
        args: ["setup", "--hub-url", hubAUrl, "--token-stdin", "--auth-only"],
        cwd: repo1,
        env: sb.env,
        stdin: `${tokA}\n`,
      });
      assert.equal(authOnlyRes.exitCode, 0, authOnlyRes.stderr);
      assert.equal(authOnlyRes.stdout.includes(tokA), false);
      const authOnlyEnv = parseSetupCliEnvelope(authOnlyRes.stdout);
      assert.equal(authOnlyEnv.data.appliedToDaemon, true);
      assert.equal(authOnlyEnv.data.archiveHubUrl, hubB.baseUrl);

      await waitFor(
        async () => {
          const ids = await listHubSessionIds(hubA.baseUrl, readA);
          return ids.includes(ephemSession.session.sessionId) ? ids : undefined;
        },
        10_000,
        "ephemeral backlog recovery via --auth-only",
      );

      await cleanClient.closeSession({ sessionId: sB1.session.sessionId });

      // 4. Open session on B, run --no-hub -> new sessions stay local_only, while open Hub B session still completes & archives to B.
      const sOpenB = await cleanClient.createSession({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
      });
      const noHubRes = await runSourceCliCommand({
        args: ["setup", "--no-hub"],
        cwd: repo1,
        env: sb.env,
      });
      assert.equal(noHubRes.exitCode, 0, noHubRes.stderr);
      const noHubEnv = parseSetupCliEnvelope(noHubRes.stdout);
      assert.equal(noHubEnv.data.archiveMode, "local_only");
      assert.equal(noHubEnv.data.archiveHubUrl, undefined);
      assert.equal(noHubEnv.data.effectiveSource, "none");
      assert.ok(
        Array.isArray(noHubEnv.data.configuredHubUrls) &&
          noHubEnv.data.configuredHubUrls.includes(hubB.baseUrl),
      );

      const bFollowup = await cleanClient.sendTurn({
        sessionId: sOpenB.session.sessionId,
        prompt: "open-session-after-no-hub",
      });
      await waitFor(
        async () => {
          const st = await cleanClient.getTurnStatus({
            turnId: bFollowup.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "sOpenB follow-up completion",
      );
      await cleanClient.closeSession({ sessionId: sOpenB.session.sessionId });

      const sLocal = await cleanClient.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        effort: "high",
        workspace: "inherit",
        prompt: "local-after-no-hub",
      });
      await waitFor(
        async () => {
          const st = await cleanClient.getTurnStatus({
            turnId: sLocal.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "local-only session completion",
      );
      assert.equal(sLocal.session.archiveMode, "local_only");
      await cleanClient.closeSession({ sessionId: sLocal.session.sessionId });

      await waitFor(
        async () => {
          const idsB = await listHubSessionIds(hubB.baseUrl, readB);
          return idsB.includes(sOpenB.session.sessionId) ? idsB : undefined;
        },
        10_000,
        "open Hub B session completion archived to B after --no-hub",
      );

      const finalHubAIds = await listHubSessionIds(hubA.baseUrl, readA);
      const finalHubBIds = await listHubSessionIds(hubB.baseUrl, readB);
      assert.deepStrictEqual(finalHubAIds, [ephemSession.session.sessionId]);
      assert.equal(finalHubBIds.includes(sB1.session.sessionId), true);
      assert.equal(finalHubBIds.includes(sOpenB.session.sessionId), true);
      assert.equal(finalHubBIds.includes(sLocal.session.sessionId), false);
    },
  );

  void it("blocks symlinks and directory/filesystem write failures in config.json, node-identity.json, and daemon.endpoint with controlled StarClientError and exit code 1", async () => {
    const sb = createSetupSandbox("symlink-io");
    mkdirSync(sb.stateDir, { recursive: true, mode: 0o700 });
    const stateReal = realpathSync(sb.stateDir);
    const client = createStarClient({ env: sb.env });

    // 1. config.json as symlink pointing to external file -> read and write refused, target untouched.
    const externalTarget = path.join(sb.rootDir, "external-target.json");
    const externalBody = JSON.stringify({
      schemaVersion: 1,
      defaultHubUrl: "http://127.0.0.1:4399",
      hubs: {
        "http://127.0.0.1:4399": {
          ingestToken: "tok_external_untouched",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    writeFileSync(externalTarget, externalBody, "utf8");
    const configPath = path.join(stateReal, "config.json");
    symlinkSync(externalTarget, configPath);

    await expectStarError(
      client.configureNode({
        hubUrl: "http://127.0.0.1:4310",
        ingestToken: "tok_new_attempt",
      }),
      {
        category: "config_conflict",
        notContaining: ["tok_new_attempt", "tok_external_untouched"],
      },
    );
    const cliSymlinkRes = await runSourceCliCommand({
      args: ["setup", "--hub-url", "http://127.0.0.1:4310", "--token-stdin"],
      cwd: sb.rootDir,
      env: sb.env,
      stdin: "tok_new_attempt\n",
    });
    assert.equal(cliSymlinkRes.exitCode, 1);
    assert.equal(lstatSync(configPath).isSymbolicLink(), true);
    assert.equal(readFileSync(externalTarget, "utf8"), externalBody);

    // 2. config.json as dangling symlink -> treated as corrupt (never missing), write refused, target not created.
    unlinkSync(configPath);
    const danglingTarget = path.join(sb.rootDir, "dangling-target.json");
    symlinkSync(danglingTarget, configPath);
    await expectStarError(client.configureNode({ noHub: true }), {
      category: "config_conflict",
    });
    assert.equal(existsSync(danglingTarget), false);
    assert.equal(lstatSync(configPath).isSymbolicLink(), true);

    // 3. config.json as a directory -> EISDIR / non-regular write blocked with StarClientError and exit code 1.
    unlinkSync(configPath);
    mkdirSync(configPath);
    await expectStarError(client.configureNode({ noHub: true }), {
      category: "config_conflict",
    });
    const cliDirRes = await runSourceCliCommand({
      args: ["setup", "--no-hub"],
      cwd: sb.rootDir,
      env: sb.env,
    });
    assert.equal(cliDirRes.exitCode, 1);
    assert.equal(lstatSync(configPath).isDirectory(), true);
    rmSync(configPath, { recursive: true, force: true });

    // 4. Parent of STAR_STATE_DIR is a regular file -> writeNodeConfigAtomic fails on mkdir/write and wraps as StarClientError (exit code 1, not 70).
    const blockingFile = path.join(sb.rootDir, "not-a-dir");
    writeFileSync(blockingFile, "blocker\n", "utf8");
    const blockedEnv = {
      ...sb.env,
      STAR_STATE_DIR: path.join(blockingFile, "nested-state"),
    };
    const blockedClient = createStarClient({ env: blockedEnv });
    await expectStarError(blockedClient.configureNode({ noHub: true }), {
      category: "config_conflict",
    });
    const blockedCliRes = await runSourceCliCommand({
      args: ["setup", "--no-hub"],
      cwd: sb.rootDir,
      env: blockedEnv,
    });
    assert.equal(blockedCliRes.exitCode, 1);

    // 5. node-identity.json as symlink (pointing externally and dangling) -> blocked cleanly with exit code 1.
    const anchorPath = path.join(stateReal, "node-identity.json");
    const externalAnchor = path.join(sb.rootDir, "external-anchor.json");
    writeFileSync(
      externalAnchor,
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "spoofed-node",
        initializedAt: "2026-01-01T00:00:00.000Z",
      }),
      "utf8",
    );
    symlinkSync(externalAnchor, anchorPath);
    await expectStarError(client.configureNode({ noHub: true }), {
      category: "node_conflict",
      code: "NODE_IDENTITY_CONFLICT",
    });
    const cliAnchorSym = await runSourceCliCommand({
      args: ["setup", "--no-hub"],
      cwd: sb.rootDir,
      env: sb.env,
    });
    assert.equal(cliAnchorSym.exitCode, 1);
    unlinkSync(anchorPath);

    // 6. daemon.endpoint as symlink -> daemon refuses to follow or overwrite external file.
    const victimEndpointFile = path.join(sb.rootDir, "victim-endpoint.txt");
    writeFileSync(victimEndpointFile, "keep-me\n", "utf8");
    const endpointPath = path.join(stateReal, "daemon.endpoint");
    symlinkSync(victimEndpointFile, endpointPath);
    await expectStarError(client.startDaemon(), {
      category: "transport_failed",
    });
    assert.equal(readFileSync(victimEndpointFile, "utf8"), "keep-me\n");
    assert.equal(lstatSync(endpointPath).isSymbolicLink(), true);
  });

  void it("recovers corrupt regular-file config.json on explicit setup in cold and live states while preserving initialized nodeId, referenced in-memory credentials, and --apply protection", async () => {
    const sb = createSetupSandbox("corrupt-recover");
    const repo = initTempGitRepo(path.join(sb.rootDir, "repo"));
    installMockOpencodeForSetupTests({
      binDir: sb.binDir,
      envDumpDir: path.join(sb.rootDir, "child-env"),
    });
    const client = createStarClient({ cwd: repo, env: sb.env });
    mkdirSync(sb.stateDir, { recursive: true, mode: 0o700 });
    const stateReal = realpathSync(sb.stateDir);
    const configPath = path.join(stateReal, "config.json");

    // 1. Cold uninitialized: --apply fails with NODE_CONFIG_CORRUPT, explicit setup repairs config.json.
    writeFileSync(configPath, "{ broken cold json", "utf8");
    await expectStarError(client.configureNode({ applyOnly: true }), {
      category: "config_conflict",
      code: "NODE_CONFIG_CORRUPT",
    });
    assert.equal(readFileSync(configPath, "utf8"), "{ broken cold json");

    const hubA = "http://127.0.0.1:4331";
    const tokA = "tok_cold_recover_a";
    const coldFixed = await client.configureNode({
      nodeName: "recover-node-1",
      hubUrl: hubA,
      ingestToken: tokA,
    });
    assert.equal(coldFixed.saved, true);
    assert.equal(coldFixed.preConfiguredNodeId, "recover-node-1");
    assert.equal(coldFixed.archiveHubUrl, hubA);
    assert.equal(statSync(configPath).mode & 0o777, 0o600);

    // 2. Start daemon to anchor node-identity.json, stop, corrupt config schema, recover cold preserving nodeId.
    const started1 = await client.startDaemon();
    assert.equal(started1.nodeId, "recover-node-1");
    await stopPidIfAlive(started1.pid);

    writeFileSync(
      configPath,
      JSON.stringify({ schemaVersion: 999, wrong: true }),
      "utf8",
    );
    const coldNoHubFixed = await client.configureNode({ noHub: true });
    assert.equal(coldNoHubFixed.saved, true);
    assert.equal(coldNoHubFixed.nodeId, "recover-node-1");
    assert.equal(coldNoHubFixed.archiveMode, "local_only");
    const diskAfterColdNoHub = readNodeConfig(stateReal, {
      expectedNodeId: "recover-node-1",
    });
    assert.equal(diskAfterColdNoHub.kind, "ok");
    if (diskAfterColdNoHub.kind === "ok") {
      assert.equal(diskAfterColdNoHub.config.nodeId, "recover-node-1");
    }

    // 3. Start daemon WITH corrupt config.json (restricted configState = "corrupt"), then recover live.
    writeFileSync(configPath, "{ corrupt on boot", "utf8");
    const startedCorrupt = await client.startDaemon();
    assert.equal(startedCorrupt.running, true);
    assert.equal(startedCorrupt.config.configState, "corrupt");
    const originalPid = startedCorrupt.pid;

    await expectStarError(client.configureNode({ applyOnly: true }), {
      category: "config_conflict",
      code: "NODE_CONFIG_CORRUPT",
    });
    assert.equal(readFileSync(configPath, "utf8"), "{ corrupt on boot");

    const liveBootRecover = await client.configureNode({
      hubUrl: hubA,
      ingestToken: tokA,
    });
    assert.equal(liveBootRecover.saved, true);
    assert.equal(liveBootRecover.appliedToDaemon, true);
    assert.equal(liveBootRecover.pid, originalPid);
    assert.equal(liveBootRecover.archiveHubUrl, hubA);
    const statusRecovered = await client.getDaemonStatus();
    assert.equal(statusRecovered.config.configState, "ok");
    assert.equal(statusRecovered.config.archiveHubUrl, hubA);
    assert.equal(statusRecovered.config.hasPendingConfigChanges, false);

    // 4. Create an open session archived to Hub A so Hub A credentials are actively referenced,
    //    then corrupt config.json on disk while daemon is running with Hub A in memory.
    const openSes = await client.createSession({
      harness: "opencode",
      model: "acme/shared-model",
      workspace: "inherit",
    });
    assert.equal(openSes.session.archiveHubUrl, hubA);

    writeFileSync(configPath, "{ broken while running", "utf8");
    await expectStarError(client.configureNode({ applyOnly: true }), {
      category: "config_conflict",
      code: "NODE_CONFIG_CORRUPT",
    });
    assert.equal(readFileSync(configPath, "utf8"), "{ broken while running");

    // 4a. --auth-only repair preserves in-memory defaultHubUrl (Hub A) and Hub A token while adding Hub C.
    const hubC = "http://127.0.0.1:4333";
    const tokC = "tok_recover_auth_only_c";
    const authOnlyRecover = await client.configureNode({
      authOnly: true,
      hubUrl: hubC,
      ingestToken: tokC,
    });
    assert.equal(authOnlyRecover.appliedToDaemon, true);
    assert.equal(authOnlyRecover.archiveHubUrl, hubA);
    assert.equal(authOnlyRecover.configuredHubUrls.includes(hubA), true);
    assert.equal(authOnlyRecover.configuredHubUrls.includes(hubC), true);
    const diskAfterAuthOnly = readNodeConfig(stateReal, {
      expectedNodeId: "recover-node-1",
    });
    assert.equal(diskAfterAuthOnly.kind, "ok");
    if (diskAfterAuthOnly.kind === "ok") {
      assert.equal(diskAfterAuthOnly.config.defaultHubUrl, hubA);
      assert.equal(diskAfterAuthOnly.config.hubs[hubA]?.ingestToken, tokA);
      assert.equal(diskAfterAuthOnly.config.hubs[hubC]?.ingestToken, tokC);
    }

    // 4b. Corrupt again and switch to Hub B via CLI -> repairs config and retains referenced Hub A token on disk.
    writeFileSync(configPath, "{ broken before switch", "utf8");
    const hubB = "http://127.0.0.1:4332";
    const tokB = "tok_recover_switch_b";
    const switchRecover = await runSourceCliCommand({
      args: ["setup", "--hub-url", hubB, "--token-stdin"],
      cwd: repo,
      env: sb.env,
      stdin: `${tokB}\n`,
    });
    assert.equal(switchRecover.exitCode, 0, switchRecover.stderr);
    const switchPayload = parseSetupCliEnvelope(switchRecover.stdout);
    assert.equal(switchPayload.data.archiveHubUrl, hubB);
    assert.ok(
      Array.isArray(switchPayload.data.configuredHubUrls) &&
        switchPayload.data.configuredHubUrls.includes(hubA) &&
        switchPayload.data.configuredHubUrls.includes(hubB),
    );
    const diskAfterSwitch = readNodeConfig(stateReal, {
      expectedNodeId: "recover-node-1",
    });
    assert.equal(diskAfterSwitch.kind, "ok");
    if (diskAfterSwitch.kind === "ok") {
      assert.equal(diskAfterSwitch.config.defaultHubUrl, hubB);
      assert.equal(diskAfterSwitch.config.hubs[hubA]?.ingestToken, tokA);
      assert.equal(diskAfterSwitch.config.hubs[hubB]?.ingestToken, tokB);
    }

    // 4c. Corrupt again and run --no-hub while Hub A still has open session -> preserves Hub A, clears default.
    writeFileSync(configPath, "{ broken before no-hub", "utf8");
    const noHubRecover = await client.configureNode({ noHub: true });
    assert.equal(noHubRecover.archiveMode, "local_only");
    assert.equal(noHubRecover.configuredHubUrls.includes(hubA), true);
    const diskAfterNoHub = readNodeConfig(stateReal, {
      expectedNodeId: "recover-node-1",
    });
    assert.equal(diskAfterNoHub.kind, "ok");
    if (diskAfterNoHub.kind === "ok") {
      assert.equal(diskAfterNoHub.config.defaultHubUrl, null);
      assert.equal(diskAfterNoHub.config.hubs[hubA]?.ingestToken, tokA);
    }
  });

  void it(
    "keeps retired hub credentials while closed sessions retain worktrees until gc reclaims them and Hub confirms updateSessionWorkspace, and prunes unreferenced retired hubs at startup",
    { timeout: 60_000 },
    async () => {
      const sb = createSetupSandbox("wt-retain-hub");
      const repo = initTempGitRepo(path.join(sb.rootDir, "repo"));
      installMockOpencodeForSetupTests({
        binDir: sb.binDir,
        envDumpDir: path.join(sb.rootDir, "child-env"),
      });

      const tokA = "tok_wt_hub_a";
      const readA = "read_wt_hub_a";
      const tokB = "tok_wt_hub_b";
      const readB = "read_wt_hub_b";

      const hubA = await startBuiltHubServer({
        dbPath: path.join(sb.rootDir, "hub-a.sqlite"),
        ingestToken: tokA,
        readToken: readA,
      });
      activeCleanups.push(() => hubA.stop());
      const hubB = await startBuiltHubServer({
        dbPath: path.join(sb.rootDir, "hub-b.sqlite"),
        ingestToken: tokB,
        readToken: readB,
      });
      activeCleanups.push(() => hubB.stop());

      const client = createStarClient({ cwd: repo, env: sb.env });
      await client.configureNode({
        nodeName: "wt-prune-node",
        hubUrl: hubA.baseUrl,
        ingestToken: tokA,
      });
      const started = await client.startDaemon();
      assert.equal(started.running, true);

      // Create worktree session archived to Hub A, dirty the worktree so close retains it.
      const inv = await client.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        workspace: "worktree",
        prompt: "create-worktree-session",
      });
      const wtPath = inv.session.workspace.worktreePath;
      assert.ok(wtPath !== undefined);
      await waitFor(
        async () => {
          const st = await client.getTurnStatus({ turnId: inv.turn.turnId });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "worktree turn completion",
      );

      const dirtyFile = path.join(wtPath, "keep-me-dirty.txt");
      writeFileSync(dirtyFile, "uncommitted work\n", "utf8");
      const closed = await client.closeSession({
        sessionId: inv.session.sessionId,
      });
      assert.equal(closed.session.lifecycle, "closed");
      assert.equal(closed.worktreeRetained, true);

      const fetchHubSession = async (baseUrl: string, readToken: string) => {
        const res = await fetch(
          `${baseUrl}/api/v2/sessions/${inv.session.sessionId}`,
          { headers: { authorization: `Bearer ${readToken}` } },
        );
        if (res.status !== 200) {
          return undefined;
        }
        const raw: unknown = await res.json();
        if (
          typeof raw !== "object" ||
          raw === null ||
          !("session" in raw) ||
          typeof raw.session !== "object" ||
          raw.session === null ||
          !("lifecycle" in raw.session) ||
          typeof raw.session.lifecycle !== "string" ||
          !("workspace" in raw.session) ||
          typeof raw.session.workspace !== "object" ||
          raw.session.workspace === null ||
          !("worktreeRetained" in raw.session.workspace) ||
          typeof raw.session.workspace.worktreeRetained !== "boolean"
        ) {
          throw new Error("Unexpected Hub session detail payload");
        }
        return {
          session: {
            lifecycle: raw.session.lifecycle,
            workspace: {
              worktreeRetained: raw.session.workspace.worktreeRetained,
            },
          },
        };
      };

      // Wait for Hub A to receive the closed session with worktreeRetained: true (outbox drained).
      await waitFor(
        async () => {
          const detail = await fetchHubSession(hubA.baseUrl, readA);
          return detail?.session.lifecycle === "closed" &&
            detail.session.workspace.worktreeRetained
            ? detail
            : undefined;
        },
        10_000,
        "Hub A close sync with retained worktree",
      );

      // Switch default Hub A -> B while Session A is closed and outbox is empty, but worktree_retained = 1!
      const switched = await client.configureNode({
        hubUrl: hubB.baseUrl,
        ingestToken: tokB,
      });
      assert.equal(switched.archiveHubUrl, hubB.baseUrl);
      assert.equal(
        switched.configuredHubUrls.includes(hubA.baseUrl),
        true,
        "Retired Hub A credential must be retained while closed session still retains worktree",
      );

      // Restart daemon with an additional unreferenced stale hub in config.json:
      // startup prune must remove the stale unreferenced hub while preserving Hub A (worktree_retained = 1).
      await stopPidIfAlive(started.pid);
      const stateReal = realpathSync(sb.stateDir);
      const currentDisk = readNodeConfig(stateReal, {
        expectedNodeId: "wt-prune-node",
      });
      assert.equal(currentDisk.kind, "ok");
      const staleUnreferencedHub = "http://127.0.0.1:4998";
      if (currentDisk.kind === "ok") {
        writeNodeConfigAtomic(stateReal, {
          ...currentDisk.config,
          hubs: {
            ...currentDisk.config.hubs,
            [staleUnreferencedHub]: {
              ingestToken: "tok_stale_unreferenced",
              updatedAt: new Date().toISOString(),
            },
          },
        });
      }
      const restarted = await client.startDaemon();
      assert.equal(restarted.running, true);
      const diskAfterRestart = readNodeConfig(stateReal, {
        expectedNodeId: "wt-prune-node",
      });
      assert.equal(diskAfterRestart.kind, "ok");
      if (diskAfterRestart.kind === "ok") {
        assert.equal(
          diskAfterRestart.config.hubs[staleUnreferencedHub],
          undefined,
          "Unreferenced retired hub should be pruned on daemon startup",
        );
        assert.ok(
          diskAfterRestart.config.hubs[hubA.baseUrl] !== undefined,
          "Hub A credential must survive startup prune while worktree_retained = 1",
        );
      }

      // Now remove the dirty file and run gc -> updates session workspace (worktreeRetained=false)
      // and syncs to Hub A using retained hubs[A], then prunes hubs[A] only after Hub A acks!
      rmSync(dirtyFile, { force: true });
      const gcRes = await client.gc();
      assert.equal(gcRes.removedWorktreePaths.includes(wtPath), true);

      await waitFor(
        async () => {
          const detail = await fetchHubSession(hubA.baseUrl, readA);
          return detail?.session.workspace.worktreeRetained === false
            ? detail
            : undefined;
        },
        10_000,
        "Hub A sync of worktreeRetained=false after gc",
      );

      await waitFor(
        async () => {
          const disk = readNodeConfig(stateReal, {
            expectedNodeId: "wt-prune-node",
          });
          return disk.kind === "ok" &&
            disk.config.hubs[hubA.baseUrl] === undefined
            ? true
            : undefined;
        },
        10_000,
        "post-gc post-ack pruning of retired Hub A credential",
      );
    },
  );

  void it(
    "suppresses startup ephemeral STAR_HUB_INGEST_URL on star setup --apply when config.json sets defaultHubUrl to null while retaining ephemeral token for existing backlog",
    { timeout: 60_000 },
    async () => {
      const sb = createSetupSandbox("ephem-apply");
      const repo = initTempGitRepo(path.join(sb.rootDir, "repo"));
      installMockOpencodeForSetupTests({
        binDir: sb.binDir,
        envDumpDir: path.join(sb.rootDir, "child-env"),
      });

      const tokA = "tok_ephem_apply_a";
      const readA = "read_ephem_apply_a";
      const hubADb = path.join(sb.rootDir, "hub-a.sqlite");
      let hubA = await startBuiltHubServer({
        dbPath: hubADb,
        ingestToken: tokA,
        readToken: readA,
      });
      activeCleanups.push(() => hubA.stop());

      const ephemEnv = {
        ...sb.env,
        STAR_HUB_INGEST_URL: hubA.baseUrl,
        STAR_HUB_INGEST_TOKEN: tokA,
      };
      const ephemClient = createStarClient({ cwd: repo, env: ephemEnv });
      const started = await ephemClient.startDaemon();
      assert.equal(started.running, true);
      assert.equal(started.config.archiveMode, "hub");
      assert.equal(started.config.archiveHubUrl, hubA.baseUrl);
      assert.equal(started.config.effectiveSource, "ephemeral_env");

      // Take Hub A offline, create & close S_ephem so Hub A backlog sits in outbox.
      await hubA.stop();
      const sEphem = await ephemClient.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        workspace: "inherit",
        prompt: "ephem-before-apply-null",
      });
      await waitFor(
        async () => {
          const st = await ephemClient.getTurnStatus({
            turnId: sEphem.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "ephemeral turn completion",
      );
      await ephemClient.closeSession({
        sessionId: sEphem.session.sessionId,
      });

      // --auth-only must keep clearEphemeralDefault: false (preserving ephemeral_env default).
      const authOnlyRes = await runSourceCliCommand({
        args: [
          "setup",
          "--auth-only",
          "--hub-url",
          "http://127.0.0.1:4391",
          "--token-stdin",
        ],
        cwd: repo,
        env: ephemEnv,
        stdin: "tok_other_hub_4391\n",
      });
      assert.equal(authOnlyRes.exitCode, 0, authOnlyRes.stderr);
      const authOnlyPayload = parseSetupCliEnvelope(authOnlyRes.stdout);
      assert.equal(authOnlyPayload.data.effectiveSource, "ephemeral_env");
      assert.equal(authOnlyPayload.data.archiveHubUrl, hubA.baseUrl);

      // Manually edit config.json with defaultHubUrl: null and run star setup --apply -> must clear ephemeral default.
      const stateReal = realpathSync(sb.stateDir);
      writeNodeConfigAtomic(stateReal, {
        schemaVersion: 1,
        nodeId: started.nodeId,
        defaultHubUrl: null,
        hubs: {},
        updatedAt: new Date().toISOString(),
      });
      const applyRes = await runSourceCliCommand({
        args: ["setup", "--apply"],
        cwd: repo,
        env: ephemEnv,
      });
      assert.equal(applyRes.exitCode, 0, applyRes.stderr);
      const applyPayload = parseSetupCliEnvelope(applyRes.stdout);
      assert.equal(applyPayload.data.archiveMode, "local_only");
      assert.equal(applyPayload.data.effectiveSource, "none");
      assert.equal(applyPayload.data.archiveHubUrl, undefined);

      const statusAfterApply = await ephemClient.getDaemonStatus();
      assert.equal(statusAfterApply.config.archiveMode, "local_only");
      assert.equal(statusAfterApply.config.effectiveSource, "none");
      assert.equal(statusAfterApply.config.archiveHubUrl, undefined);

      // Stale Hub env vars in caller must be refused rather than silently downgraded;
      // clean callers or explicit `--local-only` create local_only sessions, while
      // Hub A backlog still syncs using retained #ephemeralHubTokens.
      await assert.rejects(
        () =>
          ephemClient.invoke({
            harness: "opencode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "ephem-conflict-after-apply-null",
          }),
        (err: unknown) =>
          isStarClientError(err) && err.code === "ARCHIVE_DESTINATION_CONFLICT",
      );
      const cleanClient = createStarClient({ cwd: repo, env: sb.env });
      const sLocal = await cleanClient.invoke({
        harness: "opencode",
        model: "acme/shared-model",
        workspace: "inherit",
        prompt: "local-after-apply-null",
      });
      assert.equal(sLocal.session.archiveMode, "local_only");
      await waitFor(
        async () => {
          const st = await cleanClient.getTurnStatus({
            turnId: sLocal.turn.turnId,
          });
          return st.turn.status === "completed" ? st : undefined;
        },
        10_000,
        "local turn completion after --apply",
      );
      await cleanClient.closeSession({ sessionId: sLocal.session.sessionId });

      hubA = await startBuiltHubServer({
        dbPath: hubADb,
        ingestToken: tokA,
        readToken: readA,
        port: hubA.port,
      });
      await waitFor(
        async () => {
          const idsA = await listHubSessionIds(hubA.baseUrl, readA);
          return idsA.includes(sEphem.session.sessionId) ? idsA : undefined;
        },
        10_000,
        "ephemeral backlog sync after --apply cleared ephemeral default",
      );
      const finalHubAIds = await listHubSessionIds(hubA.baseUrl, readA);
      assert.deepStrictEqual(finalHubAIds, [sEphem.session.sessionId]);
    },
  );

  void it("refuses --node-name rename in cold state when only node-identity.json or only star.sqlite exists without altering config.json", async () => {
    // 1. Cold state with only node-identity.json + config.json (no star.sqlite).
    const sbAnchor = createSetupSandbox("cold-anchor-rename");
    const stateAnchor = realpathSync(
      (() => {
        mkdirSync(sbAnchor.stateDir, { recursive: true, mode: 0o700 });
        return sbAnchor.stateDir;
      })(),
    );
    ensureNodeIdentityAnchor(stateAnchor, "anchored-cold-node");
    const savedAnchorCfg = writeNodeConfigAtomic(stateAnchor, {
      schemaVersion: 1,
      nodeId: "anchored-cold-node",
      defaultHubUrl: "http://127.0.0.1:4351",
      hubs: {
        "http://127.0.0.1:4351": {
          ingestToken: "tok_anchor_keep",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const rawAnchorCfgBefore = readFileSync(savedAnchorCfg.configPath, "utf8");

    const cliAnchorRename = await runSourceCliCommand({
      args: ["setup", "--node-name", "different-cold-node"],
      cwd: sbAnchor.rootDir,
      env: sbAnchor.env,
    });
    assert.equal(cliAnchorRename.exitCode, 1);
    assert.equal(
      parseSetupCliEnvelope(cliAnchorRename.stderr).data.code,
      "NODE_ALREADY_INITIALIZED",
    );
    assert.equal(
      readFileSync(savedAnchorCfg.configPath, "utf8"),
      rawAnchorCfgBefore,
    );
    assert.equal(existsSync(path.join(stateAnchor, "star.sqlite")), false);

    // 2. Cold state with only star.sqlite + config.json (no node-identity.json).
    const sbSqlite = createSetupSandbox("cold-sqlite-rename");
    mkdirSync(sbSqlite.stateDir, { recursive: true, mode: 0o700 });
    const stateSqlite = realpathSync(sbSqlite.stateDir);
    const storage = new StarStorage({
      dbPath: path.join(stateSqlite, "star.sqlite"),
      stateDir: stateSqlite,
      nodeId: "sqlite-cold-node",
    });
    storage.close();
    const savedSqliteCfg = writeNodeConfigAtomic(stateSqlite, {
      schemaVersion: 1,
      defaultHubUrl: "http://127.0.0.1:4352",
      hubs: {
        "http://127.0.0.1:4352": {
          ingestToken: "tok_sqlite_keep",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const rawSqliteCfgBefore = readFileSync(savedSqliteCfg.configPath, "utf8");

    const clientSqlite = createStarClient({ env: sbSqlite.env });
    await expectStarError(
      clientSqlite.configureNode({
        nodeName: "different-sqlite-node",
        hubUrl: "http://127.0.0.1:4353",
        ingestToken: "tok_should_not_save",
      }),
      {
        category: "node_conflict",
        code: "NODE_ALREADY_INITIALIZED",
        notContaining: ["tok_should_not_save"],
      },
    );
    const cliSqliteRename = await runSourceCliCommand({
      args: ["setup", "--node-name", "different-sqlite-node"],
      cwd: sbSqlite.rootDir,
      env: sbSqlite.env,
    });
    assert.equal(cliSqliteRename.exitCode, 1);
    assert.equal(
      parseSetupCliEnvelope(cliSqliteRename.stderr).data.code,
      "NODE_ALREADY_INITIALIZED",
    );
    assert.equal(
      readFileSync(savedSqliteCfg.configPath, "utf8"),
      rawSqliteCfgBefore,
    );
    assert.equal(
      existsSync(path.join(stateSqlite, "node-identity.json")),
      false,
    );
  });

  void it("aborts pending --token-stdin read immediately on signal (SIGINT/SIGTERM) with controlled cancellation failure", async () => {
    const sb = createSetupSandbox("stdin-abort");

    // 1. Handler-level AbortSignal cancels a hanging async stdin iterator immediately.
    const ac = new AbortController();
    let iteratorReturned = false;
    const hangingStdin: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        let cancelPending: (() => void) | undefined;
        return {
          async next() {
            count += 1;
            if (count === 1) {
              return { value: "partial_secret_prefix", done: false };
            }
            return await new Promise<IteratorResult<string>>((resolve) => {
              cancelPending = () => resolve({ value: undefined, done: true });
            });
          },
          async return() {
            iteratorReturned = true;
            cancelPending?.();
            return { value: undefined, done: true };
          },
        };
      },
    };
    const setupPromise = executeSetupCommand(
      {
        cwd: sb.rootDir,
        env: sb.env,
        stdin: hangingStdin,
        signal: ac.signal,
      },
      {
        hubUrl: "http://127.0.0.1:4360",
        tokenStdin: true,
        noHub: false,
        authOnly: false,
        apply: false,
      },
    );
    setTimeout(() => ac.abort("SIGTERM"), 30);
    const abortRes = await setupPromise;
    assert.equal(abortRes.kind, "failure");
    if (abortRes.kind === "failure") {
      assert.equal(abortRes.category, "aborted");
      assert.equal(abortRes.code, "OPERATION_ABORTED");
      assert.equal(abortRes.message.includes("partial_secret_prefix"), false);
    }
    assert.equal(iteratorReturned, true);
    assert.equal(existsSync(sb.stateDir), false);

    // 1b. Unexpected stream error while reading --token-stdin maps to exit-1 INVALID_INGEST_TOKEN (never 70) and never leaks partial bytes.
    const failingStdin: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next() {
            count += 1;
            if (count === 1) {
              return { value: "secret_partial_chunk_", done: false };
            }
            throw new Error("simulated stdin EIO");
          },
          async return() {
            return { value: undefined, done: true };
          },
        };
      },
    };
    const streamErrRes = await executeSetupCommand(
      {
        cwd: sb.rootDir,
        env: sb.env,
        stdin: failingStdin,
      },
      {
        hubUrl: "http://127.0.0.1:4360",
        tokenStdin: true,
        noHub: false,
        authOnly: false,
        apply: false,
      },
    );
    assert.equal(streamErrRes.kind, "failure");
    if (streamErrRes.kind === "failure") {
      assert.equal(streamErrRes.code, "INVALID_INGEST_TOKEN");
      assert.equal(
        streamErrRes.message.includes("secret_partial_chunk_"),
        false,
      );
    }

    // 1c. Invalid UTF-8 bytes on --token-stdin reject with INVALID_INGEST_TOKEN without writing stateDir.
    const invalidUtf8TokenRes = await executeSetupCommand(
      {
        cwd: sb.rootDir,
        env: sb.env,
        stdin: {
          async *[Symbol.asyncIterator]() {
            yield Buffer.from([0xff, 0xfe]);
          },
        },
      },
      {
        hubUrl: "http://127.0.0.1:4360",
        tokenStdin: true,
        noHub: false,
        authOnly: false,
        apply: false,
      },
    );
    assert.equal(invalidUtf8TokenRes.kind, "failure");
    if (invalidUtf8TokenRes.kind === "failure") {
      assert.equal(invalidUtf8TokenRes.code, "INVALID_INGEST_TOKEN");
    }
    assert.equal(existsSync(sb.stateDir), false);

    // 2. Real CLI subprocess with open stdin pipe exits cleanly with exitCode 1 on SIGTERM (not hanging or 70).
    const cliEntry = path.join(packageRoot, "src", "cli.ts");
    const preloadPath = path.join(sb.rootDir, "stdin-ready-preload.mjs");
    writeFileSync(
      preloadPath,
      [
        'import fs from "node:fs";',
        'process.stdin.once("newListener", (event) => {',
        '  if (event === "readable" || event === "data") {',
        "    setImmediate(() => {",
        '      fs.writeSync(3, "ready\\n");',
        "    });",
        "  }",
        "});",
        "",
      ].join("\n"),
      "utf8",
    );
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        "--import",
        preloadPath,
        cliEntry,
        "setup",
        "--hub-url",
        "http://127.0.0.1:4360",
        "--token-stdin",
      ],
      {
        cwd: sb.rootDir,
        env: sb.env,
        stdio: ["pipe", "pipe", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    const readyPipe = child.stdio[3];
    const exitResult = await new Promise<{
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      const killer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("CLI subprocess hung on stdin read after SIGTERM"));
      }, 10_000);
      let readyBuf = "";
      let signaled = false;
      readyPipe?.on("data", (chunk: unknown) => {
        readyBuf += Buffer.isBuffer(chunk)
          ? chunk.toString("utf8")
          : String(chunk);
        if (!signaled && readyBuf.includes("ready")) {
          signaled = true;
          child.kill("SIGTERM");
        }
      });
      child.once("error", (err) => {
        clearTimeout(killer);
        reject(err);
      });
      child.once("close", (code, sig) => {
        clearTimeout(killer);
        resolve({ code, signal: sig });
      });
    });
    assert.equal(exitResult.signal, null);
    assert.equal(exitResult.code, 1, `stdout=${stdout} stderr=${stderr}`);
    const errEnv = parseSetupCliEnvelope(stderr);
    assert.equal(errEnv.data.code, "OPERATION_ABORTED");
    assert.equal(existsSync(sb.stateDir), false);
  });
});
