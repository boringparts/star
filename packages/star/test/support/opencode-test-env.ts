import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import type { DaemonDiagnostics } from "@star/protocol";
import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

import { resolveExecutableOnPath } from "../../src/adapters/env.ts";
import {
  ensureDaemonClient,
  type DaemonClient,
} from "../../src/rpc/ensure-daemon.ts";
import { ensurePackageTestResultsDir } from "./codex-test-env.ts";

const SENSITIVE_VENDOR_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

export type OpenCodeCustomModelConfig = {
  readonly id: string;
  readonly modelID?: string | undefined;
  readonly name?: string | undefined;
  readonly reasoning?: boolean | undefined;
  readonly toolCall?: boolean | undefined;
  readonly variants?: readonly string[] | undefined;
  readonly disabled?: boolean | undefined;
  readonly cost?:
    | {
        readonly input: number;
        readonly output: number;
        readonly cache?: {
          readonly read?: number;
          readonly write?: number;
        };
      }
    | undefined;
};

export type OpenCodeCustomProviderConfig = {
  readonly id: string;
  readonly name?: string | undefined;
  readonly baseUrl: string;
  readonly apiKey?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly models: readonly OpenCodeCustomModelConfig[];
};

/**
 * Builds an `OPENCODE_CONFIG_CONTENT` document conforming to OpenCode v2.4.5
 * `Config.InfoEncoded` using `@opencode/ai/providers/openai-compatible`.
 */
export function buildOpenCodeConfigContent(options: {
  readonly providers: readonly OpenCodeCustomProviderConfig[];
}): Record<string, unknown> {
  const providerRecord: Record<string, unknown> = {};
  for (const provider of options.providers) {
    const modelsRecord: Record<string, unknown> = {};
    for (const model of provider.models) {
      const variants = model.variants?.map((variantId) => ({
        id: variantId,
        settings: {
          reasoningEffort: variantId,
        },
      }));
      modelsRecord[model.id] = {
        ...(model.modelID !== undefined ? { modelID: model.modelID } : {}),
        ...(model.name !== undefined ? { name: model.name } : {}),
        ...(model.disabled !== undefined ? { disabled: model.disabled } : {}),
        ...(model.cost !== undefined ? { cost: model.cost } : {}),
        capabilities: {
          tools: model.toolCall ?? true,
          ...(model.reasoning !== undefined
            ? model.reasoning
              ? {
                  reasoning: {
                    supported: true,
                    ...(model.variants !== undefined
                      ? { effort: [...model.variants] }
                      : {}),
                  },
                }
              : { reasoning: { supported: false } }
            : {}),
        },
        ...(variants !== undefined ? { variants } : {}),
      };
    }

    providerRecord[provider.id] = {
      name: provider.name ?? provider.id,
      package: "@opencode/ai/providers/openai-compatible",
      compatibility: {
        reasoningField: "reasoning_content",
      },
      settings: {
        baseURL: provider.baseUrl,
        apiKey: provider.apiKey ?? `fake-key-${provider.id}`,
      },
      ...(provider.headers !== undefined ? { headers: provider.headers } : {}),
      models: modelsRecord,
    };
  }

  return {
    providers: providerRecord,
  };
}

/**
 * Verifies the real `opencode` binary is installed on `PATH` and matches the
 * pinned repository version (`2.4.5`). Fails loudly when absent or mismatched.
 */
export function assertPinnedOpenCodeBinary(pathEnvOverride?: string): {
  readonly executable: string;
  readonly version: string;
} {
  const expectedVersion = pinnedHarnessVersions.opencode.version;
  const pathEnv = pathEnvOverride ?? process.env.PATH;
  const executable = resolveExecutableOnPath("opencode", pathEnv);
  assert.ok(
    executable !== undefined,
    `Pinned opencode binary (${expectedVersion}) not found on PATH (${pathEnv ?? ""}). Install ${pinnedHarnessVersions.opencode.npmPackage}@${expectedVersion}.`,
  );

  const versionOutput = execFileSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  })
    .trim()
    .split(/\r?\n/u)[0]
    ?.trim();
  const match = /^(?:opencode\s+)?v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/iu.exec(
    versionOutput ?? "",
  );
  const actualVersion = match?.[1];
  assert.equal(
    actualVersion,
    expectedVersion,
    `OpenCode binary version mismatch: expected ${expectedVersion}, got '${versionOutput ?? ""}' from ${executable}.`,
  );
  return {
    executable,
    version: actualVersion,
  };
}

export function initIsolatedGitRepo(
  repoDir: string,
  label = "opencode-s2",
): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", `${label}@star.local`], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", `Star ${label}`], {
    cwd: repoDir,
  });
  writeFileSync(path.join(repoDir, "README.md"), `# ${label}\n`, "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });
}

function collectDefinedProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      out[k] = v;
    }
  }
  return out;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

export type IsolatedOpenCodeTestEnv = {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly extraRepoDirs: readonly string[];
  readonly stateDir: string;
  readonly dbPath: string;
  readonly socketPath: string;
  readonly opencodeExecutable: string;
  readonly opencodeVersion: string;
  readonly env: Record<string, string>;
  getDaemonClient(): Promise<DaemonClient>;
  readDiagnostics(): Promise<DaemonDiagnostics | undefined>;
  stopDaemonGracefully(): Promise<void>;
};

/**
 * Provisions a completely isolated OpenCode XDG + HOME + DB environment inside
 * `packages/star/test-results/` for real `opencode v2.4.5` S2/S3 tests.
 */
export async function withIsolatedOpenCodeTestEnv(
  t: TestContext,
  options: {
    readonly configContent?: Record<string, unknown>;
    readonly dbMode?: "memory" | "file";
    readonly dbFilePath?: string;
    readonly extraRepoCount?: number;
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly assertCleanManagedProcesses?: boolean;
  },
  fn: (ctx: IsolatedOpenCodeTestEnv) => Promise<void>,
): Promise<void> {
  const binary = assertPinnedOpenCodeBinary();
  const base = ensurePackageTestResultsDir();
  const rootDir = mkdtempSync(path.join(base, "opencode-s2-"));
  const homeDir = path.join(rootDir, "home");
  const xdgRoot = path.join(rootDir, "xdg");
  const xdgData = path.join(xdgRoot, "data");
  const xdgConfig = path.join(xdgRoot, "config");
  const xdgState = path.join(xdgRoot, "state");
  const xdgCache = path.join(xdgRoot, "cache");
  const repoDir = path.join(rootDir, "repo-main");
  const stateDir = path.join(rootDir, "star-state");
  const dbPath = options.dbFilePath ?? path.join(rootDir, "opencode.db");
  const sockDir = mkdtempSync(path.join(tmpdir(), "so2-"));
  const socketPath = path.join(sockDir, "d.sock");

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  mkdirSync(xdgConfig, { recursive: true });
  mkdirSync(xdgState, { recursive: true });
  mkdirSync(xdgCache, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  initIsolatedGitRepo(repoDir, "opencode-main");
  const extraRepoDirs: string[] = [];
  const extraCount = options.extraRepoCount ?? 0;
  for (let i = 0; i < extraCount; i += 1) {
    const dir = path.join(rootDir, `repo-${String(i + 1)}`);
    initIsolatedGitRepo(dir, `opencode-${String(i + 1)}`);
    extraRepoDirs.push(dir);
  }

  const env: Record<string, string> = {
    ...collectDefinedProcessEnv(),
    HOME: homeDir,
    XDG_DATA_HOME: xdgData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: xdgCache,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DB: options.dbMode === "file" ? dbPath : ":memory:",
    ...(options.configContent !== undefined
      ? { OPENCODE_CONFIG_CONTENT: JSON.stringify(options.configContent) }
      : {}),
    STAR_STATE_DIR: stateDir,
    STAR_SOCKET_PATH: socketPath,
    STAR_NODE_NAME: "opencode-s2-node",
    ...options.extraEnv,
  };

  for (const key of SENSITIVE_VENDOR_ENV_KEYS) {
    if (options.extraEnv?.[key] === undefined) {
      delete env[key];
    }
  }
  if (options.extraEnv?.STAR_MANAGED === undefined) {
    delete env.STAR_MANAGED;
  }
  if (options.extraEnv?.OPENCODE_PASSWORD === undefined) {
    delete env.OPENCODE_PASSWORD;
  }
  delete env.STAR_TEST_FAKE_HARNESS;
  delete env.STAR_TEST_FAKE_HARNESS_CONFIG;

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

  const ctx: IsolatedOpenCodeTestEnv = {
    rootDir,
    homeDir,
    repoDir,
    extraRepoDirs,
    stateDir,
    dbPath,
    socketPath,
    opencodeExecutable: binary.executable,
    opencodeVersion: binary.version,
    env,
    getDaemonClient,
    readDiagnostics,
    stopDaemonGracefully,
  };

  let passed = false;
  try {
    await fn(ctx);
    if (options.assertCleanManagedProcesses !== false) {
      const diag = await readDiagnostics();
      if (diag !== undefined) {
        assert.deepStrictEqual(
          diag.workerPool.managedProcesses,
          [],
          "Expected zero managed harness worker processes after test completion",
        );
      }
    }
    passed = true;
  } finally {
    const diag = await readDiagnostics();
    if (!passed) {
      writeFileSync(
        path.join(rootDir, "failure-evidence.json"),
        JSON.stringify(
          {
            opencodeVersion: binary.version,
            opencodeExecutable: binary.executable,
            homeDir,
            diagnostics: diag,
          },
          null,
          2,
        ),
        "utf8",
      );
      t.diagnostic(`Preserved failed OpenCode S2 artifacts at ${rootDir}`);
    }
    await stopDaemonGracefully();
    rmSync(sockDir, { recursive: true, force: true });
    if (passed) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
}
