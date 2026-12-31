import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { DaemonDiagnostics } from "@star/protocol";
import {
  buildIsolatedVerificationPath,
  verifyIsolatedHarness,
} from "@star/tooling-config/verification-env";

import {
  ensureDaemonClient,
  type DaemonClient,
} from "../../src/rpc/ensure-daemon.ts";
import { sanitizeIsolatedBaseEnv, testResultsRoot } from "./codex-test-env.ts";
import {
  startFakeChatCompletionsServer,
  type FakeChatCompletionsServerHandle,
  type FakeChatResolverContext,
  type FakeChatStep,
} from "./fake-chat-completions-server.ts";

const execFileAsync = promisify(execFile);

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
  readonly server: FakeChatCompletionsServerHandle;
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

export function mcodeReply({
  seq,
  latestUserText,
  latestToolResult,
}: FakeChatResolverContext): FakeChatStep {
  if (latestUserText.includes("contract-hang-interrupt")) {
    return {
      reasoningDeltas: ["thinking-before-cancel "],
      text: "partial-before-cancel ",
      toolCalls: [
        {
          id: `tc_hang_${String(seq)}`,
          name: "run_code",
          arguments: '{"code":',
        },
      ],
      hangUntilAborted: true,
    };
  }

  if (latestToolResult === undefined) {
    const code = latestUserText.includes("contract-shell-write")
      ? 'await tools.write({ path: "shared-contract/file.txt", content: "shared-contract\\n" }); return "wrote";'
      : latestUserText.includes("read-sample")
        ? 'const text = await tools.read({ path: "sample.txt" }); return text;'
        : undefined;
    if (code !== undefined) {
      return {
        toolCalls: [
          { id: `tc_${String(seq)}`, name: "run_code", arguments: { code } },
        ],
        usage: { prompt_tokens: 24, completion_tokens: 11 },
      };
    }
  }

  const marker = /marker:([A-Za-z0-9_-]+)/u.exec(latestUserText);
  return {
    text:
      marker !== null
        ? `REPLY:${marker[1]}`
        : latestToolResult !== undefined
          ? `DONE_TOOL:${latestToolResult}`
          : `REPLY:${latestUserText}`,
    usage: { prompt_tokens: 30, completion_tokens: 12 },
  };
}

/**
 * Provisions an isolated `mcode` environment inside `packages/star/test-results/`
 * (hard-link capable filesystem & within `verule` package boundary), starts the local
 * Fake OpenAI Completions server, and registers `star-local` via `mcode provider add --use`.
 */
export async function withIsolatedMcodeTestEnv<T>(
  fn: (ctx: IsolatedMcodeTestContext) => Promise<T>,
): Promise<T> {
  const mcode = verifyIsolatedHarness("mcode");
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

  const isolatedPath = buildIsolatedVerificationPath({
    env: process.env,
    verified: [mcode],
    scratchRoot: rootDir,
  });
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
    PATH: isolatedPath,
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

  const server = await startFakeChatCompletionsServer();
  server.setHandler(mcodeReply);
  try {
    await execFileAsync(
      mcode.executable,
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
      mcodePath: mcode.executable,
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
  const agy = verifyIsolatedHarness("agy");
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

  const isolatedPath = buildIsolatedVerificationPath({
    env: process.env,
    verified: [agy],
    scratchRoot: rootDir,
  });

  const env = sanitizeIsolatedBaseEnv(process.env, {
    HOME: homeDir,
    XDG_CONFIG_HOME: path.join(xdgDir, "config"),
    XDG_DATA_HOME: path.join(xdgDir, "data"),
    XDG_STATE_HOME: path.join(xdgDir, "state"),
    XDG_CACHE_HOME: path.join(xdgDir, "cache"),
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_AGY_APP_DATA_DIR: appDataDir,
    STAR_AGY_GEMINI_DIR: geminiDir,
    PATH: isolatedPath,
  });

  try {
    return await fn({
      rootDir,
      homeDir,
      repoDir,
      agyPath: agy.executable,
      agyVersion: agy.version,
      appDataDir,
      geminiDir,
      env,
    });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}
