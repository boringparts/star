import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { DaemonDiagnostics } from "@star/protocol";
import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

import { resolveExecutableOnPath } from "../../src/adapters/env.ts";
import {
  ensureDaemonClient,
  type DaemonClient,
} from "../../src/rpc/ensure-daemon.ts";

const supportDir = path.dirname(fileURLToPath(import.meta.url));
export const packageRoot = path.resolve(supportDir, "..", "..");
export const testResultsRoot = path.join(packageRoot, "test-results");

export const codexIsolationDisableFlags = [
  "daemon_auto_start",
  "in_app_updates",
  "remote_plugin",
  "plugins",
] as const;

export function ensurePackageTestResultsDir(): string {
  mkdirSync(testResultsRoot, { recursive: true });
  return testResultsRoot;
}

/**
 * Creates a package-local temporary directory outside `/tmp` (required by both
 * `package-fs-boundary` and Codex 0.177.0 schema/app-server behavior) and removes it on exit.
 */
export async function withPackageTempDir<T>(
  prefix: string,
  fn: (dir: string) => Promise<T> | T,
  options?: { readonly keepOnFailure?: boolean },
): Promise<T> {
  const base = ensurePackageTestResultsDir();
  const dir = mkdtempSync(path.join(base, prefix));
  let succeeded = false;
  try {
    const result = await fn(dir);
    succeeded = true;
    return result;
  } finally {
    if (succeeded || options?.keepOnFailure !== true) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Verifies the real `codex` binary is installed on `PATH` and matches the pinned
 * repository version. Fails loudly when absent or mismatched; never skips.
 */
export function assertPinnedCodexBinary(
  pathEnv: string | undefined = process.env.PATH,
): {
  readonly executable: string;
  readonly version: string;
  readonly rawVersionOutput: string;
} {
  const expectedVersion = pinnedHarnessVersions.codex.version;
  const executable = resolveExecutableOnPath("codex", pathEnv);
  assert.ok(
    executable !== undefined,
    `Pinned codex binary (${expectedVersion}) not found on PATH (${pathEnv ?? ""}). Install ${pinnedHarnessVersions.codex.npmPackage}@${expectedVersion}.`,
  );

  let stdout = "";
  try {
    stdout = execFileSync(executable, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 5000,
    }).trim();
  } catch (error) {
    assert.fail(
      `Failed to execute '${executable} --version': ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const expectedBanner = `codex-cli ${expectedVersion}`;
  assert.equal(
    stdout,
    expectedBanner,
    `Codex binary version mismatch at ${executable}: expected '${expectedBanner}', got '${stdout}'`,
  );

  return {
    executable,
    version: expectedVersion,
    rawVersionOutput: stdout,
  };
}

/**
 * Builds `-c` TOML override entries for pointing real `codex app-server` at a
 * local Fake OpenAI Responses server (and optional local ChatGPT rate-limit endpoint).
 */
export function buildFakeCodexConfigOverrides(options: {
  readonly responsesBaseUrl: string;
  readonly model?: string;
  readonly chatgptBaseUrl?: string;
  readonly extraOverrides?: readonly string[];
}): readonly string[] {
  const overrides: string[] = [
    `model=${JSON.stringify(options.model ?? "gpt-6.2-sol")}`,
    `model_provider="fake"`,
    `model_providers.fake={name="Fake",base_url=${JSON.stringify(options.responsesBaseUrl)},wire_api="responses",requires_openai_auth=false}`,
  ];
  if (options.chatgptBaseUrl !== undefined) {
    overrides.push(
      `chatgpt_base_url=${JSON.stringify(options.chatgptBaseUrl)}`,
    );
  }
  if (options.extraOverrides !== undefined) {
    overrides.push(...options.extraOverrides);
  }
  return overrides;
}

export const SENSITIVE_VENDOR_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MCODE_PROVIDER_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AZURE_OPENAI_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "XAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "STAR_DISABLE_AGY_QUOTA",
] as const;

/**
 * Copies defined entries from `baseEnv`, strips host vendor keys, inherited
 * harness settings (`OPENCODE_*`, `MINIMAX_*`, `MCODE_*`, `MAVIS_*`, `AGY_*`,
 * `ANTIGRAVITY_*`), `STAR_MANAGED`, `STAR_HUB_URL`, `STAR_FAKE_ACP_CONFIG`,
 * `STAR_WORKTREES_DIR`, `STAR_STATE_DIR`, and `STAR_SOCKET_PATH`,
 * defaults isolated `agy` subdir/quota flags, then applies explicit test `overrides`.
 */
export function sanitizeIsolatedBaseEnv(
  baseEnv: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>,
  overrides?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_AGY_APP_DATA_DIR: "agy-app",
    STAR_AGY_GEMINI_DIR: ".agy-gem",
  };
  const blocked = new Set<string>([
    ...SENSITIVE_VENDOR_ENV_KEYS,
    "STAR_MANAGED",
    "STAR_HUB_URL",
    "STAR_FAKE_ACP_CONFIG",
    "STAR_WORKTREES_DIR",
    "STAR_STATE_DIR",
    "STAR_SOCKET_PATH",
  ]);
  const blockedPrefixes = [
    "OPENCODE_",
    "MINIMAX_",
    "MAVIS_",
    "MCODE_",
    "AGY_",
    "ANTIGRAVITY_",
    "GOOGLE_",
    "STAR_AGY_",
    "STAR_MCODE_",
  ];
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) {
      continue;
    }
    if (
      blocked.has(k) ||
      blockedPrefixes.some((prefix) => k.startsWith(prefix))
    ) {
      continue;
    }
    out[k] = v;
  }
  if (overrides !== undefined) {
    for (const [k, v] of Object.entries(overrides)) {
      if (v === undefined) {
        delete out[k];
      } else {
        out[k] = v;
      }
    }
  }
  return out;
}

function encodeBase64UrlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/**
 * Writes an unsigned synthetic ChatGPT `auth.json` inside an isolated test `CODEX_HOME`
 * so `codex app-server` hits the configured local mock `chatgpt_base_url` for
 * `account/rateLimits/read` without using any real account credentials.
 */
export function writeSyntheticCodexAuthFile(
  codexHome: string,
  planType = "plus",
): void {
  const fakeJwt = `${encodeBase64UrlJson({ alg: "none", typ: "JWT" })}.${encodeBase64UrlJson(
    {
      exp: 2_000_000_000,
      "https://api.openai.com/auth": {
        chatgpt_plan_type: planType,
        chatgpt_user_id: "user-fake-test",
        chatgpt_account_id: "acct-fake-test",
      },
    },
  )}.sig`;

  mkdirSync(codexHome, { recursive: true });
  writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify(
      {
        OPENAI_API_KEY: null,
        tokens: {
          id_token: fakeJwt,
          access_token: fakeJwt,
          refresh_token: "synthetic-refresh-token",
          account_id: "acct-fake-test",
        },
        last_refresh: new Date().toISOString(),
      },
      null,
      2,
    ),
    "utf8",
  );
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

export type IsolatedCodexTestEnv = {
  readonly rootDir: string;
  readonly codexHome: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly socketPath: string;
  readonly codexExecutable: string;
  readonly codexVersion: string;
  readonly env: Record<string, string>;
  getDaemonClient(): Promise<DaemonClient>;
  readDiagnostics(): Promise<DaemonDiagnostics | undefined>;
  stopDaemonGracefully(): Promise<void>;
};

function directoryContainsAnyCommand(
  dir: string,
  commands: ReadonlySet<string>,
): boolean {
  const exts =
    process.platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];
  for (const cmd of commands) {
    for (const ext of exts) {
      if (existsSync(path.join(dir, `${cmd}${ext}`))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Mirrors only PATH entries that contain `agy` or `mcode`, stripping those
 * executables so Codex harness tests (which retain host `$HOME` for `fnm`) never
 * probe or create state under host `~/.agy-gem` or `~/.minimax`.
 */
export function buildIsolatedPathWithoutHarnesses(
  rawPath: string | undefined,
  excludedCommands: ReadonlySet<string>,
  scratchRoot: string,
): string {
  if (rawPath === undefined || rawPath.trim().length === 0) {
    return "";
  }
  const entries = rawPath.split(path.delimiter).filter((d) => d.length > 0);
  const mirrorBase = path.join(scratchRoot, "isolated-bin");
  const outDirs: string[] = [];

  for (let idx = 0; idx < entries.length; idx += 1) {
    const dir = entries[idx]!;
    if (!directoryContainsAnyCommand(dir, excludedCommands)) {
      outDirs.push(dir);
      continue;
    }
    const mirrorDir = path.join(mirrorBase, String(idx));
    mkdirSync(mirrorDir, { recursive: true });
    for (const name of readdirSync(dir)) {
      const base =
        process.platform === "win32"
          ? name.replace(/\.(?:exe|cmd|bat|com)$/iu, "").toLowerCase()
          : name;
      if (excludedCommands.has(base)) {
        continue;
      }
      symlinkSync(path.join(dir, name), path.join(mirrorDir, name));
    }
    outDirs.push(mirrorDir);
  }
  return outDirs.join(path.delimiter);
}

/**
 * Provisions an empty isolated `CODEX_HOME` inside `packages/star/test-results/`
 * (outside `/tmp`), retains the host `$HOME`, isolates `MINIMAX_DATA_DIR`, excludes
 * `agy`/`mcode`/`opencode` from `PATH`, initializes an isolated git repo, and ensures all
 * daemon-managed `codex` worker processes exit cleanly on teardown.
 */
export async function withIsolatedCodexTestEnv(
  t: TestContext,
  options: {
    readonly configOverrides?: readonly string[];
    readonly extraEnv?: Readonly<Record<string, string>>;
    readonly assertCleanManagedProcesses?: boolean;
  },
  fn: (ctx: IsolatedCodexTestEnv) => Promise<void>,
): Promise<void> {
  const binary = assertPinnedCodexBinary();
  const base = ensurePackageTestResultsDir();
  const rootDir = mkdtempSync(path.join(base, "codex-home-"));
  const codexHome = path.join(rootDir, "codex-home");
  const minimaxDataDir = path.join(rootDir, "minimax-data");
  const opencodeXdg = path.join(rootDir, "opencode-xdg");
  const repoDir = path.join(rootDir, "repo");
  const stateDir = path.join(rootDir, "state");
  const sockDir = mkdtempSync(path.join(tmpdir(), "cx-"));
  const socketPath = path.join(sockDir, "d.sock");

  mkdirSync(codexHome, { recursive: true });
  mkdirSync(minimaxDataDir, { recursive: true });
  for (const sub of ["data", "config", "state", "cache"]) {
    mkdirSync(path.join(opencodeXdg, sub), { recursive: true });
  }
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });

  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "codex-harness@star.local"], {
    cwd: repoDir,
  });
  execFileSync("git", ["config", "user.name", "Star Codex Harness"], {
    cwd: repoDir,
  });
  writeFileSync(
    path.join(repoDir, "README.md"),
    "# codex harness repo\n",
    "utf8",
  );
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: repoDir });

  const isolatedPath = buildIsolatedPathWithoutHarnesses(
    options.extraEnv?.PATH ?? process.env.PATH,
    new Set(["agy", "mcode", "opencode"]),
    rootDir,
  );

  const env = sanitizeIsolatedBaseEnv(process.env, {
    CODEX_HOME: codexHome,
    MINIMAX_DATA_DIR: minimaxDataDir,
    XDG_DATA_HOME: path.join(opencodeXdg, "data"),
    XDG_CONFIG_HOME: path.join(opencodeXdg, "config"),
    XDG_STATE_HOME: path.join(opencodeXdg, "state"),
    XDG_CACHE_HOME: path.join(opencodeXdg, "cache"),
    OPENCODE_DB: ":memory:",
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_CONFIG_CONTENT: JSON.stringify({}),
    STAR_STATE_DIR: stateDir,
    STAR_SOCKET_PATH: socketPath,
    STAR_NODE_NAME: "codex-harness-node",
    STAR_CODEX_DISABLE_FEATURES: JSON.stringify(codexIsolationDisableFlags),
    ...(options.configOverrides !== undefined
      ? {
          STAR_CODEX_CONFIG_OVERRIDES: JSON.stringify(options.configOverrides),
        }
      : {}),
    ...options.extraEnv,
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

  const ctx: IsolatedCodexTestEnv = {
    rootDir,
    codexHome,
    repoDir,
    stateDir,
    socketPath,
    codexExecutable: binary.executable,
    codexVersion: binary.version,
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
          "Expected zero managed codex processes after test completion",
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
            codexVersion: binary.version,
            codexExecutable: binary.executable,
            codexHome,
            diagnostics: diag,
          },
          null,
          2,
        ),
        "utf8",
      );
      t.diagnostic(`Preserved failed Codex harness artifacts at ${rootDir}`);
    }
    await stopDaemonGracefully();
    rmSync(sockDir, { recursive: true, force: true });
    if (passed) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
}
