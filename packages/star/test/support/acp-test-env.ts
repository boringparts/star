import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { DaemonDiagnostics } from "@star/protocol";
import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

import { resolveExecutableOnPath } from "../../src/adapters/env.ts";
import {
  ensureDaemonClient,
  type DaemonClient,
} from "../../src/rpc/ensure-daemon.ts";
import { sanitizeIsolatedBaseEnv, testResultsRoot } from "./codex-test-env.ts";

const execFileAsync = promisify(execFile);

export type RecordedChatRequest = {
  readonly method: string;
  readonly url: string;
  readonly hasTools: boolean;
  readonly stream: boolean;
  readonly messages: readonly Record<string, unknown>[];
  readonly lastUserText: string;
  readonly hasToolResult: boolean;
  readonly model?: string | undefined;
};

export type FakeMcodeServerController = {
  readonly baseUrl: string;
  readonly port: number;
  readonly requests: RecordedChatRequest[];
  setMode: (mode: "normal" | "force_400") => void;
  setOnHttp400: (cb: (() => void) | undefined) => void;
  close: () => Promise<void>;
};

export type IsolatedMcodeTestContext = {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly dataDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly socketPath: string;
  readonly mcodePath: string;
  readonly mcodeVersion: string;
  readonly env: Record<string, string>;
  readonly server: FakeMcodeServerController;
  getDaemonClient(): Promise<DaemonClient>;
  readDiagnostics(): Promise<DaemonDiagnostics | undefined>;
  stopDaemonGracefully(): Promise<void>;
};

export type IsolatedAgyTestContext = {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly agyPath: string;
  readonly agyVersion: string;
  readonly appDataDir: string;
  readonly geminiDir: string;
  readonly env: Record<string, string>;
};

function initIsolatedGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@star.local"], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", "Star Test"], {
    cwd: repoDir,
  });
  writeFileSync(path.join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
}

/** Verifies `mcode` binary exists on `PATH` and matches `pinnedHarnessVersions.mcode.version`. */
export async function assertPinnedMcodeBinary(
  pathEnv: string | undefined = process.env.PATH,
): Promise<{ readonly path: string; readonly version: string }> {
  const expected = pinnedHarnessVersions.mcode.version;
  const resolved = resolveExecutableOnPath("mcode", pathEnv);
  if (resolved === undefined) {
    throw new Error(
      `Pinned mcode binary (${expected}) not found on PATH (${pathEnv ?? ""}). Install ${pinnedHarnessVersions.mcode.npmPackage}@${expected}.`,
    );
  }
  const { stdout } = await execFileAsync(resolved, ["--version"], {
    env: { PATH: pathEnv ?? "" },
    timeout: 10_000,
  });
  const actual = stdout.trim();
  if (actual !== expected) {
    throw new Error(
      `Pinned mcode version mismatch at '${resolved}': expected '${expected}', received '${actual}'.`,
    );
  }
  return { path: resolved, version: actual };
}

/** Verifies `agy` binary exists on `PATH` and matches `pinnedHarnessVersions.agy.version`. */
export async function assertPinnedAgyBinary(
  pathEnv: string | undefined = process.env.PATH,
): Promise<{ readonly path: string; readonly version: string }> {
  const expected = pinnedHarnessVersions.agy.version;
  const resolved = resolveExecutableOnPath("agy", pathEnv);
  if (resolved === undefined) {
    throw new Error(
      `Pinned agy binary (${expected}) not found on PATH (${pathEnv ?? ""}). Install from ${pinnedHarnessVersions.agy.linuxAmd64ArchiveUrl}.`,
    );
  }
  const { stdout } = await execFileAsync(resolved, ["--version"], {
    env: { PATH: pathEnv ?? "" },
    timeout: 10_000,
  });
  const actual = stdout.trim();
  if (actual !== expected) {
    throw new Error(
      `Pinned agy version mismatch at '${resolved}': expected '${expected}', received '${actual}'.`,
    );
  }
  return { path: resolved, version: actual };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((item) =>
        isRecord(item) && typeof item.text === "string" ? item.text : "",
      )
      .join(" ");
  }
  return "";
}

/**
 * Starts a local `127.0.0.1` OpenAI Completions mock server speaking `mcode 0.8.8`'s
 * `provider add --use` health probe, SSE streaming tool calls (`run_code`), retry, and hang/cancel flows.
 */
export async function startFakeMcodeCompletionsServer(): Promise<FakeMcodeServerController> {
  const requests: RecordedChatRequest[] = [];
  const openSockets = new Set<http.ServerResponse>();
  let mode: "normal" | "force_400" = "normal";
  let onHttp400: (() => void) | undefined;
  let retryFailedOnce = false;
  let reqSeq = 0;

  const server = http.createServer((req, res) => {
    if (req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }

    if (req.url?.includes("/responses/input_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ input_tokens: 10 }));
      return;
    }

    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      reqSeq += 1;
      let parsed: Record<string, unknown> = {};
      try {
        const rawJson: unknown = body.trim().length > 0 ? JSON.parse(body) : {};
        parsed = isRecord(rawJson) ? rawJson : {};
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid JSON" } }));
        return;
      }

      const rawMessages = Array.isArray(parsed.messages)
        ? parsed.messages.filter((m): m is Record<string, unknown> =>
            isRecord(m),
          )
        : [];
      const hasTools = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      const stream = parsed.stream === true;
      const userMsgs = rawMessages.filter((m) => m.role === "user");
      const lastUserText = extractMessageText(userMsgs.at(-1)?.content);
      const hasToolResult = rawMessages.some((m) => m.role === "tool");
      const model =
        typeof parsed.model === "string" ? parsed.model : "star-local";

      requests.push({
        method: req.method ?? "POST",
        url: req.url ?? "/",
        hasTools,
        stream,
        messages: rawMessages,
        lastUserText,
        hasToolResult,
        model,
      });

      if (!stream) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `cmpl_${String(reqSeq)}`,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "OK" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2,
              total_tokens: 12,
            },
          }),
        );
        return;
      }

      if (
        hasTools &&
        (mode === "force_400" || lastUserText.includes("force-http-400"))
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "Simulated HTTP 400 tool schema validation error",
              type: "invalid_request_error",
            },
          }),
        );
        onHttp400?.();
        return;
      }

      if (
        hasTools &&
        !hasToolResult &&
        lastUserText.includes("contract-will-retry") &&
        !retryFailedOnce
      ) {
        retryFailedOnce = true;
        res.writeHead(503, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "Transient 503 retry test" } }),
        );
        return;
      }

      res.writeHead(200, { "content-type": "text/event-stream" });
      openSockets.add(res);
      res.on("close", () => {
        openSockets.delete(res);
      });

      const chunkId = `cmpl_${String(reqSeq)}`;
      const sendChunk = (
        delta: Record<string, unknown>,
        finishReason: string | null = null,
        usage?: Record<string, unknown>,
      ) => {
        if (res.writableEnded) {
          return;
        }
        res.write(
          `data: ${JSON.stringify({
            id: chunkId,
            object: "chat.completion.chunk",
            created: 1,
            model,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
            ...(usage !== undefined ? { usage } : {}),
          })}\n\n`,
        );
      };

      const baseUsage = {
        prompt_tokens: 24,
        completion_tokens: 11,
        total_tokens: 35,
      };

      if (!hasTools) {
        sendChunk({ role: "assistant", content: "Title" });
        sendChunk({}, "stop", baseUsage);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (lastUserText.includes("contract-hang-interrupt")) {
        sendChunk({
          role: "assistant",
          reasoning_content: "thinking-before-cancel ",
          content: "partial-before-cancel ",
        });
        sendChunk({
          tool_calls: [
            {
              index: 0,
              id: `tc_hang_${String(reqSeq)}`,
              type: "function",
              function: {
                name: "run_code",
                arguments: '{"code":',
              },
            },
          ],
        });
        // Hold stream open until client aborts via session/cancel or timeout.
        const keepAlive = setTimeout(() => {
          if (!res.writableEnded) {
            sendChunk({}, "stop", baseUsage);
            res.write("data: [DONE]\n\n");
            res.end();
          }
        }, 30_000);
        keepAlive.unref();
        req.on("close", () => clearTimeout(keepAlive));
        return;
      }

      if (!hasToolResult && lastUserText.includes("contract-shell-write")) {
        sendChunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `tc_write_${String(reqSeq)}`,
              type: "function",
              function: {
                name: "run_code",
                arguments: JSON.stringify({
                  code: 'await tools.write({ path: "shared-contract/file.txt", content: "shared-contract\\n" }); return "wrote";',
                }),
              },
            },
          ],
        });
        sendChunk({}, "tool_calls", baseUsage);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      if (!hasToolResult && lastUserText.includes("read-sample")) {
        sendChunk({
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `tc_read_${String(reqSeq)}`,
              type: "function",
              function: {
                name: "run_code",
                arguments: JSON.stringify({
                  code: 'const text = await tools.read({ path: "sample.txt" }); return text;',
                }),
              },
            },
          ],
        });
        sendChunk({}, "tool_calls", baseUsage);
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      const lastToolMsg = rawMessages.findLast((m) => m.role === "tool");
      const toolOutput =
        lastToolMsg !== undefined
          ? extractMessageText(lastToolMsg.content)
          : "";
      const markerMatch = /marker:([A-Za-z0-9_-]+)/u.exec(lastUserText);
      const reply =
        markerMatch !== null
          ? `REPLY:${markerMatch[1]}`
          : toolOutput.length > 0
            ? `DONE_TOOL:${toolOutput}`
            : `REPLY:${lastUserText}`;

      sendChunk({ role: "assistant", content: reply });
      sendChunk({}, "stop", {
        prompt_tokens: 30,
        completion_tokens: 12,
        total_tokens: 42,
      });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for FakeMcodeCompletionsServer.");
  }

  return {
    baseUrl: `http://127.0.0.1:${String(addr.port)}`,
    port: addr.port,
    requests,
    setMode: (nextMode) => {
      mode = nextMode;
    },
    setOnHttp400: (cb) => {
      onHttp400 = cb;
    },
    close: async () => {
      for (const res of openSockets) {
        if (!res.destroyed) {
          res.destroy();
        }
      }
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

/**
 * Provisions an isolated `mcode 0.8.8` environment inside `packages/star/test-results/`
 * (hard-link capable filesystem & within `verule` package boundary), starts the local
 * Fake OpenAI Completions server, and registers `star-local` via `mcode provider add --use`.
 */
export async function withIsolatedMcodeTestEnv<T>(
  fn: (ctx: IsolatedMcodeTestContext) => Promise<T>,
): Promise<T> {
  const mcode = await assertPinnedMcodeBinary(process.env.PATH);
  mkdirSync(testResultsRoot, { recursive: true });
  const rootDir = mkdtempSync(path.join(testResultsRoot, "mcode-harness-"));
  const sockDir = mkdtempSync(path.join(tmpdir(), "mc-"));
  const homeDir = path.join(rootDir, "home");
  const dataDir = path.join(rootDir, "minimax-data");
  const repoDir = path.join(rootDir, "repo");
  const stateDir = path.join(rootDir, "state");
  const worktreesDir = path.join(rootDir, "worktrees");
  const codexHome = path.join(rootDir, "codex-home");
  const opencodeXdg = path.join(rootDir, "opencode-xdg");
  const socketPath = path.join(sockDir, "daemon.sock");

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(worktreesDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(opencodeXdg, { recursive: true });
  initIsolatedGitRepo(repoDir);

  const server = await startFakeMcodeCompletionsServer();
  const env = sanitizeIsolatedBaseEnv(process.env, {
    HOME: homeDir,
    MINIMAX_DATA_DIR: dataDir,
    MCODE_PROVIDER_API_KEY: "test-mcode-api-key",
    CODEX_HOME: codexHome,
    XDG_DATA_HOME: path.join(opencodeXdg, "data"),
    XDG_CONFIG_HOME: path.join(opencodeXdg, "config"),
    XDG_STATE_HOME: path.join(opencodeXdg, "state"),
    XDG_CACHE_HOME: path.join(opencodeXdg, "cache"),
    STAR_STATE_DIR: stateDir,
    STAR_WORKTREES_DIR: worktreesDir,
    STAR_SOCKET_PATH: socketPath,
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_AGY_APP_DATA_DIR: "agy-app",
    STAR_AGY_GEMINI_DIR: ".agy-gem",
  });

  const getDaemonClient = async (): Promise<DaemonClient> => {
    const res = await ensureDaemonClient({ env });
    return res.client;
  };

  const readDiagnostics = async (): Promise<DaemonDiagnostics | undefined> => {
    if (!existsSync(socketPath)) {
      return undefined;
    }
    try {
      const client = await getDaemonClient();
      const res = await client.diagnostics.$get();
      if (res.status === 200) {
        return await res.json();
      }
      return undefined;
    } catch {
      return undefined;
    }
  };

  const stopDaemonGracefully = async (): Promise<void> => {
    const diag = await readDiagnostics();
    if (diag === undefined) {
      return;
    }
    try {
      process.kill(diag.pid, "SIGTERM");
      await waitForPidExit(diag.pid, 4000);
    } catch {
      // Daemon already exited.
    }
  };

  try {
    await execFileAsync(
      mcode.path,
      [
        "provider",
        "add",
        "--name",
        "star-local",
        "--base-url",
        `${server.baseUrl}/v1`,
        "--api-format",
        "openai-completions",
        "--model",
        "star-local",
        "--api-key-env",
        "MCODE_PROVIDER_API_KEY",
        "--context-limit",
        "32768",
        "--output-limit",
        "4096",
        "--use",
      ],
      {
        cwd: repoDir,
        env,
        timeout: 20_000,
      },
    );

    return await fn({
      rootDir,
      homeDir,
      dataDir,
      repoDir,
      stateDir,
      worktreesDir,
      socketPath,
      mcodePath: mcode.path,
      mcodeVersion: mcode.version,
      env,
      server,
      getDaemonClient,
      readDiagnostics,
      stopDaemonGracefully,
    });
  } finally {
    await stopDaemonGracefully();
    await server.close();
    rmSync(rootDir, { recursive: true, force: true });
    rmSync(sockDir, { recursive: true, force: true });
  }
}

/**
 * Provisions a clean unauthenticated `agy` directory inside `packages/star/test-results/`
 * using relative `--app_data_dir` and `--gemini_dir` names (never `--cloud_code_endpoint`).
 */
export async function withIsolatedAgyUnauthTestEnv<T>(
  fn: (ctx: IsolatedAgyTestContext) => Promise<T>,
): Promise<T> {
  const agy = await assertPinnedAgyBinary(process.env.PATH);
  mkdirSync(testResultsRoot, { recursive: true });
  const rootDir = mkdtempSync(path.join(testResultsRoot, "agy-handshake-"));
  const homeDir = path.join(rootDir, "home");
  const repoDir = path.join(rootDir, "repo");
  const xdgDir = path.join(rootDir, "xdg");
  const appDataDir = "agy-app";
  const geminiDir = ".agy-gem";

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(xdgDir, { recursive: true });

  const env = sanitizeIsolatedBaseEnv(process.env, {
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(xdgDir, "config"),
    XDG_DATA_HOME: path.join(xdgDir, "data"),
    XDG_STATE_HOME: path.join(xdgDir, "state"),
    XDG_CACHE_HOME: path.join(xdgDir, "cache"),
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_AGY_APP_DATA_DIR: appDataDir,
    STAR_AGY_GEMINI_DIR: geminiDir,
  });

  try {
    return await fn({
      rootDir,
      homeDir,
      repoDir,
      agyPath: agy.path,
      agyVersion: agy.version,
      appDataDir,
      geminiDir,
      env,
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}
