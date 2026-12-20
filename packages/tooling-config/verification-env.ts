import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

import { pinnedHarnessVersions } from "./harness-versions.ts";

export const VERIFICATION_HARNESS_DIR_ENV = "STAR_VERIFICATION_HARNESS_DIR";

export type VerificationHarnessName = keyof typeof pinnedHarnessVersions;

export const ALL_VERIFICATION_HARNESSES: readonly VerificationHarnessName[] = [
  "codex",
  "opencode",
  "mcode",
  "agy",
];

export type VerifiedIsolatedHarness = {
  readonly harness: VerificationHarnessName;
  readonly executable: string;
  readonly version: string;
  readonly binDir: string;
  readonly rawVersionOutput: string;
};

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const VERSION_PROBE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LOCALAPPDATA",
  "USERPROFILE",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

type EnvMap = NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;

function getOverrideDir(env: EnvMap): string | undefined {
  const raw = env[VERIFICATION_HARNESS_DIR_ENV]?.trim();
  if (raw === undefined || raw.length === 0) {
    return undefined;
  }
  return path.resolve(raw);
}

/**
 * Resolves the isolated verification harness installation root.
 * Intentionally ignores `NPM_CONFIG_PREFIX` and `XDG_CACHE_HOME` so setup and
 * verification never mutate daily global installs or diverge across tests.
 */
export function resolveVerificationHarnessDir(
  env: EnvMap = process.env,
): string {
  const override = getOverrideDir(env);
  if (override !== undefined) {
    return override;
  }
  if (process.platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    const base =
      localAppData !== undefined && localAppData.length > 0
        ? localAppData
        : path.join(homedir(), "AppData", "Local");
    return path.join(base, "star", "verification-harnesses");
  }
  return path.join(homedir(), ".cache", "star", "verification-harnesses");
}

/**
 * Formats the actionable command hint for preparing isolated pinned harnesses.
 */
export function formatVerificationEnvSetupHint(
  env: EnvMap = process.env,
): string {
  const override = getOverrideDir(env);
  if (override !== undefined) {
    return `Run \`${VERIFICATION_HARNESS_DIR_ENV}=${override} pnpm run setup:verification-env\` to prepare pinned harnesses.`;
  }
  return `Run \`pnpm run setup:verification-env\` to prepare pinned harnesses in '${resolveVerificationHarnessDir(env)}'.`;
}

function candidateExtensions(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];
}

function isExecutableFile(
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (platform === "win32") {
      return true;
    }
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function locateHarnessInBinDir(
  harness: VerificationHarnessName,
  binDir: string,
  platform: NodeJS.Platform = process.platform,
): { readonly executable?: string; readonly nonExecutablePath?: string } {
  let nonExecutablePath: string | undefined;
  for (const ext of candidateExtensions(platform)) {
    const candidate = path.join(binDir, `${harness}${ext}`);
    if (isExecutableFile(candidate, platform)) {
      return { executable: candidate };
    }
    if (nonExecutablePath === undefined && existsSync(candidate)) {
      nonExecutablePath = candidate;
    }
  }
  return nonExecutablePath !== undefined ? { nonExecutablePath } : {};
}

function parseHarnessVersionOutput(
  harness: VerificationHarnessName,
  rawFirstLine: string,
): string | undefined {
  const pattern =
    harness === "codex"
      ? /^codex-cli\s+(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/u
      : harness === "opencode"
        ? /^(?:opencode\s+)?v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/iu
        : harness === "mcode"
          ? /^(?:mcode\s+)?v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/iu
          : /^(?:agy\s+)?v?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)$/iu;
  return pattern.exec(rawFirstLine)?.[1];
}

function buildVersionProbeEnv(env: EnvMap): Record<string, string> {
  const probeEnv: Record<string, string> = {};
  for (const key of VERSION_PROBE_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) {
      probeEnv[key] = value;
    }
  }
  return probeEnv;
}

function formatSpawnFailureReason(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const stderr =
      "stderr" in error && typeof error.stderr === "string"
        ? error.stderr.trim()
        : "stderr" in error && Buffer.isBuffer(error.stderr)
          ? error.stderr.toString("utf8").trim()
          : "";
    if (stderr.length > 0) {
      return stderr;
    }
    const stdout =
      "stdout" in error && typeof error.stdout === "string"
        ? error.stdout.trim()
        : "stdout" in error && Buffer.isBuffer(error.stdout)
          ? error.stdout.toString("utf8").trim()
          : "";
    if (stdout.length > 0) {
      return stdout;
    }
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Verifies a pinned harness directly inside the isolated verification directory
 * (never searches `env.PATH`). Throws with harness name, expected version,
 * isolated path, failure reason, and setup command hint.
 */
export function verifyIsolatedPinnedHarness(
  harness: VerificationHarnessName,
  env: EnvMap = process.env,
  options?: { readonly binDirOverride?: string },
): VerifiedIsolatedHarness {
  const expectedVersion = pinnedHarnessVersions[harness].version;
  const binDir =
    options?.binDirOverride !== undefined
      ? path.resolve(options.binDirOverride)
      : path.join(resolveVerificationHarnessDir(env), "bin");
  const setupHint = formatVerificationEnvSetupHint(env);
  const located = locateHarnessInBinDir(harness, binDir);

  if (located.executable === undefined) {
    const missingPath = located.nonExecutablePath ?? path.join(binDir, harness);
    const detail =
      located.nonExecutablePath !== undefined
        ? "missing execute permission"
        : "is missing";
    throw new Error(
      `Isolated verification harness '${harness}' (expected ${expectedVersion}) ${detail} at '${missingPath}'. ${setupHint}`,
    );
  }

  let rawOutput = "";
  try {
    rawOutput = execFileSync(located.executable, ["--version"], {
      encoding: "utf8",
      env: buildVersionProbeEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: VERSION_PROBE_TIMEOUT_MS,
    }).trim();
  } catch (error) {
    const reason = formatSpawnFailureReason(error);
    throw new Error(
      `Isolated verification harness '${harness}' (expected ${expectedVersion}) at '${located.executable}' failed to start (${reason}). ${setupHint}`,
      { cause: error },
    );
  }

  const firstLine = rawOutput.split(/\r?\n/u)[0]?.trim() ?? "";
  const actualVersion = parseHarnessVersionOutput(harness, firstLine);
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `Isolated verification harness '${harness}' version mismatch at '${located.executable}': expected '${expectedVersion}' from packages/tooling-config/harness-versions.ts, got '${firstLine}'. ${setupHint}`,
    );
  }

  return {
    harness,
    executable: located.executable,
    version: expectedVersion,
    binDir,
    rawVersionOutput: rawOutput,
  };
}

/**
 * Verifies all four pinned harnesses inside the isolated verification directory.
 */
export function verifyAllIsolatedPinnedHarnesses(
  env: EnvMap = process.env,
): Record<VerificationHarnessName, VerifiedIsolatedHarness> {
  return {
    codex: verifyIsolatedPinnedHarness("codex", env),
    opencode: verifyIsolatedPinnedHarness("opencode", env),
    mcode: verifyIsolatedPinnedHarness("mcode", env),
    agy: verifyIsolatedPinnedHarness("agy", env),
  };
}

function directoryContainsAnyCommand(
  dir: string,
  commands: ReadonlySet<string>,
): boolean {
  const exts = candidateExtensions(process.platform);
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
 * Mirrors only PATH entries that contain any command in `excludedCommands`,
 * stripping those executables while preserving unrelated system tools (`node`,
 * `git`, `sh`, etc.).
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
  rmSync(mirrorBase, { recursive: true, force: true });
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
      symlinkSync(path.resolve(dir, name), path.join(mirrorDir, name));
    }
    outDirs.push(mirrorDir);
  }
  return outDirs.join(path.delimiter);
}

/**
 * Builds a `PATH` that strips all four harnesses from `options.env.PATH` and
 * prepends only the allowed harnesses from the isolated verification directory.
 * Never falls back to host `PATH` installations.
 */
export function buildIsolatedVerificationPath(options: {
  readonly env?: EnvMap;
  readonly allowedHarnesses: ReadonlySet<VerificationHarnessName>;
  readonly scratchRoot: string;
}): string {
  const env = options.env ?? process.env;
  const sanitizedPath = buildIsolatedPathWithoutHarnesses(
    env.PATH,
    new Set<string>(ALL_VERIFICATION_HARNESSES),
    options.scratchRoot,
  );
  if (options.allowedHarnesses.size === 0) {
    return sanitizedPath;
  }

  const binDir = path.join(resolveVerificationHarnessDir(env), "bin");
  const setupHint = formatVerificationEnvSetupHint(env);
  const locatedByHarness = new Map<VerificationHarnessName, string>();
  for (const harness of options.allowedHarnesses) {
    const located = locateHarnessInBinDir(harness, binDir);
    if (located.executable === undefined) {
      const missingPath =
        located.nonExecutablePath ?? path.join(binDir, harness);
      throw new Error(
        `Isolated verification harness '${harness}' (expected ${pinnedHarnessVersions[harness].version}) is missing at '${missingPath}'. ${setupHint}`,
      );
    }
    locatedByHarness.set(harness, located.executable);
  }

  const allowsAll = ALL_VERIFICATION_HARNESSES.every((harness) =>
    options.allowedHarnesses.has(harness),
  );
  let leadingDir = binDir;
  if (!allowsAll) {
    const pinnedMirrorDir = path.join(
      options.scratchRoot,
      "pinned-harness-bin",
    );
    rmSync(pinnedMirrorDir, { recursive: true, force: true });
    mkdirSync(pinnedMirrorDir, { recursive: true });
    for (const executable of locatedByHarness.values()) {
      symlinkSync(
        executable,
        path.join(pinnedMirrorDir, path.basename(executable)),
      );
    }
    leadingDir = pinnedMirrorDir;
  }

  return [
    leadingDir,
    ...(sanitizedPath.length > 0 ? [sanitizedPath] : []),
  ].join(path.delimiter);
}
