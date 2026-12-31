import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { it, type TestContext, type TestOptions, type TestFn } from "node:test";
import { fileURLToPath } from "node:url";

import type { DaemonDiagnostics } from "@star/protocol";
import type { VerificationHarnessName } from "@star/tooling-config/verification-env";

import type { CliRuntime } from "../../src/main.ts";
import {
  ensureDaemonClient,
  type DaemonClient,
} from "../../src/rpc/ensure-daemon.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "./codex-test-env.ts";
import {
  installFakeAcpBinaries,
  type FakeAcpConfig,
} from "./fake-acp-harness.ts";

// Shared test files register only the contracts for the current runner process.
export function testHarness(
  harness: VerificationHarnessName,
  name: string,
  options: TestOptions,
  fn: TestFn,
): void {
  const selected = process.env.STAR_TEST_HARNESS;
  if (selected === undefined || selected === harness)
    void it(name, options, fn);
}

const supportDir = path.dirname(fileURLToPath(import.meta.url));
export const packageRoot = path.resolve(supportDir, "..", "..");

export type IsolatedTestEnv = {
  readonly rootDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly binDir: string;
  readonly socketPath: string;
  readonly fakeConfigPath: string;
  readonly seed: string;
  readonly env: Record<string, string>;
  writeFakeConfig(config: FakeAcpConfig): void;
  getDaemonClient(): Promise<DaemonClient>;
  readDiagnostics(): Promise<DaemonDiagnostics | undefined>;
  killDaemonForcefully(): Promise<void>;
  stopDaemonGracefully(): Promise<void>;
};

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

/**
 * Allocates an isolated Git repository, state dir, short IPC socket, and fake
 * ACP harness binaries on `PATH`. Before cleaning up on success, verifies via
 * public `/diagnostics` that zero managed harness subprocesses remain alive.
 */
export async function withIsolatedTestEnv(
  t: TestContext,
  options: {
    readonly initGit?: boolean;
    readonly fakeConfig?: FakeAcpConfig;
    readonly installMcode?: boolean;
    readonly installAgy?: boolean;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly assertCleanManagedProcesses?: boolean;
  },
  fn: (ctx: IsolatedTestEnv) => Promise<void>,
): Promise<void> {
  const seed = process.env.STAR_TEST_SEED ?? String(Date.now());
  const rootDir = mkdtempSync(path.join(tmpdir(), "star-test-"));
  const homeDir = path.join(rootDir, "home");
  const repoDir = path.join(rootDir, "repo");
  const stateDir = path.join(rootDir, "state");
  const binDir = path.join(rootDir, "bin");
  const codexHome = path.join(rootDir, "codex-home");
  const opencodeXdg = path.join(rootDir, "opencode-xdg");
  const sockDir = mkdtempSync(path.join(tmpdir(), "ss-"));
  const socketPath = path.join(sockDir, "d.sock");
  const fakeConfigPath = path.join(rootDir, "fake-harness.json");

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  for (const sub of ["data", "config", "state", "cache"]) {
    mkdirSync(path.join(opencodeXdg, sub), { recursive: true });
  }

  if (options.initGit !== false) {
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@star.local"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Star Test"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "# test repo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
  }

  installFakeAcpBinaries({
    binDir,
    configPath: fakeConfigPath,
    installMcode: options.installMcode,
    installAgy: options.installAgy,
  });

  const writeFakeConfig = (config: FakeAcpConfig) => {
    writeFileSync(fakeConfigPath, JSON.stringify(config, null, 2), "utf8");
  };
  writeFakeConfig(
    options.fakeConfig ?? {
      harnessVersion: "0.8.8",
      authenticated: true,
      models: [
        {
          model: "acme/shared-model",
          provider: "acme",
          displayName: "shared-model",
          supportedEfforts: ["low", "medium", "high"],
          defaultEffort: "medium",
          enabled: true,
        },
        {
          model: "globex/shared-model",
          provider: "globex",
          displayName: "shared-model",
          supportedEfforts: ["low"],
          defaultEffort: "low",
          enabled: true,
        },
      ],
    },
  );

  const sanitizedPath = buildIsolatedPathWithoutHarnesses(
    process.env.PATH,
    new Set(["codex", "opencode", "agy", "mcode"]),
    rootDir,
  );
  const isolatedPath = [binDir, ...(sanitizedPath ? [sanitizedPath] : [])].join(
    path.delimiter,
  );

  const env = sanitizeIsolatedBaseEnv(process.env, {
    PATH: isolatedPath,
    HOME: homeDir,
    CODEX_HOME: codexHome,
    MINIMAX_DATA_DIR: path.join(rootDir, "minimax-data"),
    STAR_AGY_APP_DATA_DIR: "agy-app",
    STAR_AGY_GEMINI_DIR: ".agy-gem",
    STAR_DISABLE_AGY_QUOTA: options.installAgy === true ? "0" : "1",
    STAR_CODEX_DISABLE_FEATURES: JSON.stringify([
      "daemon_auto_start",
      "in_app_updates",
      "remote_plugin",
      "plugins",
    ]),
    XDG_DATA_HOME: path.join(opencodeXdg, "data"),
    XDG_CONFIG_HOME: path.join(opencodeXdg, "config"),
    XDG_STATE_HOME: path.join(opencodeXdg, "state"),
    XDG_CACHE_HOME: path.join(opencodeXdg, "cache"),
    OPENCODE_DB: ":memory:",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({}),
    STAR_STATE_DIR: stateDir,
    STAR_SOCKET_PATH: socketPath,
    STAR_NODE_NAME: "test-node",
    STAR_FAKE_ACP_CONFIG: fakeConfigPath,
    ...options.extraEnv,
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

  const killDaemonForcefully = async (): Promise<void> => {
    const diag = await readDiagnostics();
    if (diag === undefined) {
      return;
    }
    try {
      process.kill(diag.pid, "SIGKILL");
      await waitForPidExit(diag.pid, 3000);
    } catch {
      // Already dead.
    }
  };

  const ctx: IsolatedTestEnv = {
    rootDir,
    repoDir,
    stateDir,
    binDir,
    socketPath,
    fakeConfigPath,
    seed,
    env,
    writeFakeConfig,
    getDaemonClient,
    readDiagnostics,
    killDaemonForcefully,
    stopDaemonGracefully,
  };

  let testPassed = false;
  try {
    await fn(ctx);
    if (options.assertCleanManagedProcesses !== false) {
      const diag = await readDiagnostics();
      if (diag !== undefined) {
        assert.deepStrictEqual(
          diag.workerPool.managedProcesses,
          [],
          "Expected zero managed harness processes after test completion",
        );
      }
    }
    testPassed = true;
  } finally {
    const diagBeforeCleanup = await readDiagnostics();
    if (!testPassed) {
      const paths = resolveStarPaths(env, env.HOME ?? homeDir);
      writeFileSync(
        path.join(rootDir, "failure-evidence.json"),
        JSON.stringify(
          {
            seed,
            paths,
            diagnostics: diagBeforeCleanup,
            fakeConfig: existsSync(fakeConfigPath)
              ? JSON.parse(readFileSync(fakeConfigPath, "utf8"))
              : undefined,
          },
          null,
          2,
        ),
        "utf8",
      );
      t.diagnostic(
        `Preserved failed test artifacts at ${rootDir} (seed=${seed})`,
      );
    }

    await stopDaemonGracefully();

    if (testPassed) {
      rmSync(rootDir, { recursive: true, force: true });
      rmSync(sockDir, { recursive: true, force: true });
    }
  }
}

export async function runSourceCliCommand(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | AsyncIterable<string | Uint8Array>;
  readonly signal?: AbortSignal;
  readonly settleSignal?: AbortSignal;
  readonly waitTimeoutMs?: number;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  const { cliCommandIdentity } =
    await import("../../src/cli-command-identity.ts");
  const { runCli } = await import("../../src/main.ts");
  const manifest = JSON.parse(
    readFileSync(path.join(packageRoot, "package.json"), "utf8"),
  ) as {
    readonly bin: Readonly<Record<string, string>>;
    readonly version?: string;
  };
  const identity = cliCommandIdentity(manifest);

  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: options.cwd,
    env: options.env,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.settleSignal !== undefined
      ? { settleSignal: options.settleSignal }
      : {}),
    ...(options.waitTimeoutMs !== undefined
      ? { waitTimeoutMs: options.waitTimeoutMs }
      : {}),
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  const exitCode = await runCli(runtime);
  return { exitCode, stdout, stderr };
}

export function spawnCliProcess(options: {
  readonly executable: string;
  readonly prefix: readonly string[];
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | Uint8Array;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      options.executable,
      [...options.prefix, ...options.args],
      {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: [
          options.stdin !== undefined ? "pipe" : "ignore",
          "pipe",
          "pipe",
        ],
      },
    );
    if (options.stdin !== undefined && child.stdin !== null) {
      if (typeof options.stdin === "string") {
        child.stdin.end(options.stdin, "utf8");
      } else {
        child.stdin.end(options.stdin);
      }
    }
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
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}
