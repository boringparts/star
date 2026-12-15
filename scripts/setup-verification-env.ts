import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  resolveVerifyPlatformMode,
  type HubPlatform,
  type HubVerifyPlatformMode,
} from "@star/tooling-config/hub-candidates";

import {
  assertDualPlatformBuildxBuilder,
  defaultCommandRunner,
  detectDockerHostPlatform,
  type BuildxBuilderInspection,
  type CommandResult,
  type CommandRunner,
} from "./release/oci-archive.ts";

export type HarnessName = "codex" | "opencode" | "mcode" | "agy";

export type SetupVerificationErrorCode =
  | "HARNESS_MISSING"
  | "HARNESS_VERSION_MISMATCH"
  | "HARNESS_INSTALL_FAILED"
  | "HARNESS_CHECKSUM_MISMATCH"
  | "DOCKER_UNAVAILABLE"
  | "DOCKER_COMPOSE_UNAVAILABLE"
  | "DOCKER_DAEMON_UNAVAILABLE"
  | "DUAL_PLATFORM_BUILDER_UNAVAILABLE"
  | "PLATFORM_RUNTIME_UNAVAILABLE";

export type VerifiedHarnessResult = {
  readonly harness: HarnessName;
  readonly expectedVersion: string;
  readonly expectedOutput: string;
  readonly observedOutput: string;
  readonly skippedInstall: boolean;
};

export type SetupVerificationResult = {
  readonly platformMode: HubVerifyPlatformMode;
  readonly hostPlatform: HubPlatform;
  readonly harnesses: Record<HarnessName, VerifiedHarnessResult>;
  readonly docker: {
    readonly dockerVersion: string;
    readonly composeVersion: string;
  };
  readonly dualPlatform?: {
    readonly buildxDriver: string;
    readonly buildxPlatforms: readonly string[];
    readonly foreignPlatform: HubPlatform;
    readonly binfmtEntryPath: string;
  };
};

export type SetupVerificationEnvOptions = {
  readonly verifyPlatforms?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly cwd?: string | undefined;
  readonly npmPrefix?: string | undefined;
  readonly nodeExecPath?: string | undefined;
  readonly installMissing?: boolean | undefined;
  readonly runCommand?: CommandRunner | undefined;
  readonly downloadBytes?: ((url: string) => Promise<Uint8Array>) | undefined;
  readonly readTextFile?: ((filePath: string) => Promise<string>) | undefined;
  readonly stdout?: { write(chunk: string): boolean | void } | undefined;
};

/**
 * Structured error thrown when pinned coding harnesses, Docker/Compose,
 * or dual-platform container prerequisites are missing or mismatched.
 */
export class SetupVerificationError extends Error {
  readonly code: SetupVerificationErrorCode;

  constructor(
    code: SetupVerificationErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`[${code}] ${message}`, options);
    this.name = "SetupVerificationError";
    this.code = code;
  }
}

type HarnessSpec = {
  readonly harness: HarnessName;
  readonly expectedVersion: string;
  readonly expectedOutput: string;
  readonly npmPackageSpec?: string;
};

type ProbeOutcome =
  | { readonly status: "ok"; readonly observedOutput: string }
  | { readonly status: "missing"; readonly detail: string }
  | { readonly status: "mismatch"; readonly observedOutput: string };

function getPinnedHarnessSpecs(): readonly HarnessSpec[] {
  return [
    {
      harness: "codex",
      expectedVersion: pinnedHarnessVersions.codex.version,
      expectedOutput: `codex-cli ${pinnedHarnessVersions.codex.version}`,
      npmPackageSpec: `${pinnedHarnessVersions.codex.npmPackage}@${pinnedHarnessVersions.codex.version}`,
    },
    {
      harness: "opencode",
      expectedVersion: pinnedHarnessVersions.opencode.version,
      expectedOutput: `opencode v${pinnedHarnessVersions.opencode.version}`,
      npmPackageSpec: `${pinnedHarnessVersions.opencode.npmPackage}@${pinnedHarnessVersions.opencode.version}`,
    },
    {
      harness: "mcode",
      expectedVersion: pinnedHarnessVersions.mcode.version,
      expectedOutput: pinnedHarnessVersions.mcode.version,
      npmPackageSpec: `${pinnedHarnessVersions.mcode.npmPackage}@${pinnedHarnessVersions.mcode.version}`,
    },
    {
      harness: "agy",
      expectedVersion: pinnedHarnessVersions.agy.version,
      expectedOutput: pinnedHarnessVersions.agy.version,
    },
  ];
}

function prependPathDir(currentPath: string | undefined, dir: string): string {
  const entries = (currentPath ?? "")
    .split(path.delimiter)
    .filter((entry) => entry.length > 0 && entry !== dir);
  return [dir, ...entries].join(path.delimiter);
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function resolvePinnedNodeExecPath(
  explicitPath: string | undefined,
): Promise<string> {
  if (explicitPath !== undefined) {
    return path.resolve(explicitPath);
  }
  const resolved = await realpath(process.execPath).catch(() =>
    path.resolve(process.execPath),
  );
  return path.basename(resolved) === "node"
    ? resolved
    : path.resolve(process.execPath);
}

/**
 * Replaces an npm-installed `mcode` symlink with a POSIX shell wrapper that
 * pins the exact Node binary whose ABI built `better-sqlite3.node` during
 * `npm install -g`, preventing ABI mismatches under subpackage Node runtimes.
 */
async function pinInstalledMcodeWrapper(options: {
  readonly mcodeBinPath: string;
  readonly nodeExecPath: string;
}): Promise<void> {
  let stats;
  try {
    stats = await lstat(options.mcodeBinPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }

  // Only replace npm-created symlinks so existing standalone or already-pinned binaries stay untouched.
  if (!stats.isSymbolicLink()) {
    return;
  }

  let targetScriptPath: string;
  try {
    targetScriptPath = await realpath(options.mcodeBinPath);
  } catch (error) {
    throw new SetupVerificationError(
      "HARNESS_INSTALL_FAILED",
      `Failed to resolve installed 'mcode' entrypoint at '${options.mcodeBinPath}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const wrapperContent = [
    "#!/bin/sh",
    `exec ${quotePosixShellArg(options.nodeExecPath)} ${quotePosixShellArg(targetScriptPath)} "$@"`,
    "",
  ].join("\n");

  await unlink(options.mcodeBinPath);
  await writeFile(options.mcodeBinPath, wrapperContent, {
    encoding: "utf8",
    mode: 0o755,
  });
  await chmod(options.mcodeBinPath, 0o755);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

async function defaultDownloadBytes(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    throw new Error(
      `HTTP ${String(response.status)} ${response.statusText} downloading '${url}'.`,
    );
  }
  return new Uint8Array(await response.arrayBuffer());
}

async function probeHarnessVersion(
  spec: HarnessSpec,
  options: {
    readonly runCommand: CommandRunner;
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<ProbeOutcome> {
  let result: CommandResult;
  try {
    result = await options.runCommand(spec.harness, ["--version"], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 15_000,
    });
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return {
        status: "missing",
        detail: `executable '${spec.harness}' not found on PATH`,
      };
    }
    return {
      status: "missing",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  if (result.exitCode !== 0) {
    const detail =
      result.stderr.trim() ||
      result.stdout.trim() ||
      `exit code ${String(result.exitCode)}`;
    return {
      status: "missing",
      detail,
    };
  }

  const observedOutput = result.stdout.trim();
  if (observedOutput === spec.expectedOutput) {
    return { status: "ok", observedOutput };
  }
  return { status: "mismatch", observedOutput };
}

function assertProbeSatisfied(spec: HarnessSpec, probe: ProbeOutcome): string {
  if (probe.status === "ok") {
    return probe.observedOutput;
  }
  if (probe.status === "missing") {
    const hint =
      spec.npmPackageSpec !== undefined
        ? `Install ${spec.npmPackageSpec}.`
        : `Install from ${pinnedHarnessVersions.agy.linuxAmd64ArchiveUrl}.`;
    throw new SetupVerificationError(
      "HARNESS_MISSING",
      `Pinned harness '${spec.harness}' (expected '${spec.expectedOutput}') is missing: ${probe.detail}. ${hint}`,
    );
  }
  throw new SetupVerificationError(
    "HARNESS_VERSION_MISMATCH",
    `Pinned harness '${spec.harness}' version mismatch: expected '${spec.expectedOutput}', observed '${probe.observedOutput}'.`,
  );
}

async function installPinnedAgyBinary(options: {
  readonly targetBinDir: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runCommand: CommandRunner;
  readonly downloadBytes: (url: string) => Promise<Uint8Array>;
}): Promise<void> {
  const { linuxAmd64ArchiveUrl, linuxAmd64Sha512, archiveBinaryName } =
    pinnedHarnessVersions.agy;

  let archiveBytes: Uint8Array;
  try {
    archiveBytes = await options.downloadBytes(linuxAmd64ArchiveUrl);
  } catch (error) {
    throw new SetupVerificationError(
      "HARNESS_INSTALL_FAILED",
      `Failed to download pinned 'agy' archive from '${linuxAmd64ArchiveUrl}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const actualSha512 = createHash("sha512")
    .update(archiveBytes)
    .digest("hex")
    .toLowerCase();
  if (actualSha512 !== linuxAmd64Sha512.toLowerCase()) {
    throw new SetupVerificationError(
      "HARNESS_CHECKSUM_MISMATCH",
      `SHA-512 checksum mismatch for 'agy' archive from '${linuxAmd64ArchiveUrl}': expected '${linuxAmd64Sha512}', observed '${actualSha512}'.`,
    );
  }

  const stagingDir = await mkdtemp(path.join(os.tmpdir(), "star-agy-install-"));
  try {
    const archivePath = path.join(stagingDir, "agy.tar.gz");
    await writeFile(archivePath, archiveBytes);
    const extractResult = await options.runCommand(
      "tar",
      ["-xzf", archivePath, "-C", stagingDir, archiveBinaryName],
      {
        cwd: options.cwd,
        env: options.env,
        timeoutMs: 60_000,
      },
    );
    if (extractResult.exitCode !== 0) {
      throw new SetupVerificationError(
        "HARNESS_INSTALL_FAILED",
        `Failed to extract '${archiveBinaryName}' from 'agy' archive (exit ${String(extractResult.exitCode)}): ${extractResult.stderr.trim() || extractResult.stdout.trim()}`,
      );
    }

    await mkdir(options.targetBinDir, { recursive: true });
    const destinationPath = path.join(options.targetBinDir, "agy");
    await copyFile(path.join(stagingDir, archiveBinaryName), destinationPath);
    await chmod(destinationPath, 0o755);
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(
      () => undefined,
    );
  }
}

async function verifyDockerTooling(options: {
  readonly runCommand: CommandRunner;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly dockerVersion: string;
  readonly composeVersion: string;
  readonly hostPlatform: HubPlatform;
}> {
  let dockerRes: CommandResult;
  try {
    dockerRes = await options.runCommand("docker", ["--version"], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 15_000,
    });
  } catch (error) {
    throw new SetupVerificationError(
      "DOCKER_UNAVAILABLE",
      `Docker CLI is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (dockerRes.exitCode !== 0 || dockerRes.stdout.trim().length === 0) {
    throw new SetupVerificationError(
      "DOCKER_UNAVAILABLE",
      `Docker CLI check ('docker --version') failed (exit ${String(dockerRes.exitCode)}): ${dockerRes.stderr.trim() || dockerRes.stdout.trim()}`,
    );
  }

  let composeRes: CommandResult;
  try {
    composeRes = await options.runCommand("docker", ["compose", "version"], {
      cwd: options.cwd,
      env: options.env,
      timeoutMs: 15_000,
    });
  } catch (error) {
    throw new SetupVerificationError(
      "DOCKER_COMPOSE_UNAVAILABLE",
      `Docker Compose CLI is unavailable: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (composeRes.exitCode !== 0 || composeRes.stdout.trim().length === 0) {
    throw new SetupVerificationError(
      "DOCKER_COMPOSE_UNAVAILABLE",
      `Docker Compose check ('docker compose version') failed (exit ${String(composeRes.exitCode)}): ${composeRes.stderr.trim() || composeRes.stdout.trim()}`,
    );
  }

  let hostPlatform: HubPlatform;
  try {
    hostPlatform = await detectDockerHostPlatform({
      runCommand: options.runCommand,
      cwd: options.cwd,
      env: options.env,
    });
  } catch (error) {
    throw new SetupVerificationError(
      "DOCKER_DAEMON_UNAVAILABLE",
      `Docker daemon check ('docker info') failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  return {
    dockerVersion: dockerRes.stdout.trim(),
    composeVersion: composeRes.stdout.trim(),
    hostPlatform,
  };
}

async function verifyDualPlatformRuntimePrerequisites(options: {
  readonly hostPlatform: HubPlatform;
  readonly runCommand: CommandRunner;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readTextFile: (filePath: string) => Promise<string>;
}): Promise<{
  readonly buildxDriver: string;
  readonly buildxPlatforms: readonly string[];
  readonly foreignPlatform: HubPlatform;
  readonly binfmtEntryPath: string;
}> {
  let builderInspection: BuildxBuilderInspection;
  try {
    builderInspection = await assertDualPlatformBuildxBuilder({
      runCommand: options.runCommand,
      cwd: options.cwd,
      env: options.env,
    });
  } catch (error) {
    throw new SetupVerificationError(
      "DUAL_PLATFORM_BUILDER_UNAVAILABLE",
      error instanceof Error ? error.message : String(error),
      { cause: error },
    );
  }

  const foreignPlatform: HubPlatform =
    options.hostPlatform === "linux/amd64" ? "linux/arm64" : "linux/amd64";
  const binfmtEntryPath =
    foreignPlatform === "linux/arm64"
      ? "/proc/sys/fs/binfmt_misc/qemu-aarch64"
      : "/proc/sys/fs/binfmt_misc/qemu-x86_64";

  let binfmtContent: string;
  try {
    binfmtContent = await options.readTextFile(binfmtEntryPath);
  } catch (error) {
    throw new SetupVerificationError(
      "PLATFORM_RUNTIME_UNAVAILABLE",
      `QEMU binfmt_misc registration for target architecture '${foreignPlatform}' is missing or unreadable at '${binfmtEntryPath}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const firstLine =
    binfmtContent.split(/\r?\n/u)[0]?.trim().toLowerCase() ?? "";
  if (firstLine !== "enabled") {
    throw new SetupVerificationError(
      "PLATFORM_RUNTIME_UNAVAILABLE",
      `QEMU binfmt_misc handler for target architecture '${foreignPlatform}' at '${binfmtEntryPath}' is not enabled (status='${firstLine || "<empty>"}').`,
    );
  }

  return {
    buildxDriver: builderInspection.driver,
    buildxPlatforms: builderInspection.platforms,
    foreignPlatform,
    binfmtEntryPath,
  };
}

/**
 * Installs (unless `installMissing: false`) and strictly verifies the four pinned
 * coding harnesses, Docker + Compose daemon readiness, and—when `STAR_VERIFY_PLATFORMS`
 * is `'dual'`—the active Buildx multi-platform builder and QEMU `binfmt_misc` handler.
 */
export async function setupVerificationEnv(
  options?: SetupVerificationEnvOptions,
): Promise<SetupVerificationResult> {
  const baseEnv = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();
  const runCommand = options?.runCommand ?? defaultCommandRunner;
  const downloadBytes = options?.downloadBytes ?? defaultDownloadBytes;
  const readTextFile =
    options?.readTextFile ?? ((filePath: string) => readFile(filePath, "utf8"));
  const installMissing = options?.installMissing ?? true;
  const platformMode = resolveVerifyPlatformMode(
    options?.verifyPlatforms ?? baseEnv.STAR_VERIFY_PLATFORMS,
  );

  const npmPrefixRaw = options?.npmPrefix ?? baseEnv.NPM_CONFIG_PREFIX;
  const npmPrefix =
    npmPrefixRaw !== undefined && npmPrefixRaw.trim().length > 0
      ? path.resolve(npmPrefixRaw.trim())
      : undefined;
  const npmBinDir =
    npmPrefix !== undefined ? path.join(npmPrefix, "bin") : undefined;

  let effectiveEnv: Record<string, string | undefined> = {
    ...baseEnv,
    ...(npmPrefix !== undefined ? { NPM_CONFIG_PREFIX: npmPrefix } : {}),
    ...(npmBinDir !== undefined
      ? { PATH: prependPathDir(baseEnv.PATH, npmBinDir) }
      : {}),
  };

  const specs = getPinnedHarnessSpecs();
  const initialProbes = new Map<HarnessName, ProbeOutcome>();
  for (const spec of specs) {
    initialProbes.set(
      spec.harness,
      await probeHarnessVersion(spec, { runCommand, cwd, env: effectiveEnv }),
    );
  }

  if (installMissing) {
    const npmSpecsToInstall = specs.filter(
      (spec) =>
        spec.npmPackageSpec !== undefined &&
        initialProbes.get(spec.harness)?.status !== "ok",
    );

    if (npmSpecsToInstall.length > 0) {
      const pinnedNodeExecPath = await resolvePinnedNodeExecPath(
        options?.nodeExecPath,
      );
      const npmInstallEnv: Record<string, string | undefined> = {
        ...effectiveEnv,
        PATH: prependPathDir(
          effectiveEnv.PATH,
          path.dirname(pinnedNodeExecPath),
        ),
      };
      const packages = npmSpecsToInstall.map((spec) => spec.npmPackageSpec!);
      const installResult = await runCommand(
        "npm",
        ["install", "-g", "--ignore-scripts=false", ...packages],
        {
          cwd,
          env: npmInstallEnv,
          timeoutMs: 300_000,
        },
      );
      if (installResult.exitCode !== 0) {
        throw new SetupVerificationError(
          "HARNESS_INSTALL_FAILED",
          `Failed to install pinned npm harnesses (${packages.join(", ")}) (exit ${String(installResult.exitCode)}): ${installResult.stderr.trim() || installResult.stdout.trim()}`,
        );
      }

      if (npmSpecsToInstall.some((spec) => spec.harness === "mcode")) {
        let targetBinDir = npmBinDir;
        if (targetBinDir === undefined && options?.runCommand === undefined) {
          const prefixResult = await runCommand("npm", ["prefix", "-g"], {
            cwd,
            env: npmInstallEnv,
            timeoutMs: 15_000,
          }).catch(() => undefined);
          const resolvedPrefix =
            prefixResult?.exitCode === 0 ? prefixResult.stdout.trim() : "";
          if (resolvedPrefix.length > 0) {
            targetBinDir = path.join(resolvedPrefix, "bin");
          }
        }
        if (targetBinDir !== undefined) {
          await pinInstalledMcodeWrapper({
            mcodeBinPath: path.join(targetBinDir, "mcode"),
            nodeExecPath: pinnedNodeExecPath,
          });
        }
      }
    }

    if (initialProbes.get("agy")?.status !== "ok") {
      const targetAgyBinDir =
        npmBinDir ?? path.join(os.homedir(), ".local", "bin");
      await installPinnedAgyBinary({
        targetBinDir: targetAgyBinDir,
        cwd,
        env: effectiveEnv,
        runCommand,
        downloadBytes,
      });
      effectiveEnv = {
        ...effectiveEnv,
        PATH: prependPathDir(effectiveEnv.PATH, targetAgyBinDir),
      };
    }
  }

  const verifiedResults = new Map<HarnessName, VerifiedHarnessResult>();

  for (const spec of specs) {
    const initial = initialProbes.get(spec.harness)!;
    if (initial.status === "ok") {
      verifiedResults.set(spec.harness, {
        harness: spec.harness,
        expectedVersion: spec.expectedVersion,
        expectedOutput: spec.expectedOutput,
        observedOutput: initial.observedOutput,
        skippedInstall: true,
      });
      continue;
    }

    if (!installMissing) {
      assertProbeSatisfied(spec, initial);
    }

    const finalProbe = await probeHarnessVersion(spec, {
      runCommand,
      cwd,
      env: effectiveEnv,
    });
    const observedOutput = assertProbeSatisfied(spec, finalProbe);
    verifiedResults.set(spec.harness, {
      harness: spec.harness,
      expectedVersion: spec.expectedVersion,
      expectedOutput: spec.expectedOutput,
      observedOutput,
      skippedInstall: false,
    });
  }

  const harnesses: Record<HarnessName, VerifiedHarnessResult> = {
    codex: verifiedResults.get("codex")!,
    opencode: verifiedResults.get("opencode")!,
    mcode: verifiedResults.get("mcode")!,
    agy: verifiedResults.get("agy")!,
  };
  const docker = await verifyDockerTooling({
    runCommand,
    cwd,
    env: effectiveEnv,
  });

  const dualPlatform =
    platformMode === "dual"
      ? await verifyDualPlatformRuntimePrerequisites({
          hostPlatform: docker.hostPlatform,
          runCommand,
          cwd,
          env: effectiveEnv,
          readTextFile,
        })
      : undefined;

  options?.stdout?.write(
    [
      `Verified Star verification environment (platformMode=${platformMode}, hostPlatform=${docker.hostPlatform})`,
      ...specs.map((spec) => {
        const entry = harnesses[spec.harness];
        return `  ${spec.harness}: ${entry.observedOutput} (${entry.skippedInstall ? "existing" : "installed"})`;
      }),
      `  docker: ${docker.dockerVersion} | ${docker.composeVersion}`,
      ...(dualPlatform !== undefined
        ? [
            `  dualPlatform: driver=${dualPlatform.buildxDriver} platforms=[${dualPlatform.buildxPlatforms.join(", ")}] binfmt=${dualPlatform.binfmtEntryPath}`,
          ]
        : []),
    ].join("\n") + "\n",
  );

  return {
    platformMode,
    hostPlatform: docker.hostPlatform,
    harnesses,
    docker,
    ...(dualPlatform !== undefined ? { dualPlatform } : {}),
  };
}

function parseCliArgs(argv: readonly string[]): {
  readonly installMissing: boolean;
  readonly verifyPlatforms?: string | undefined;
  readonly npmPrefix?: string | undefined;
} {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let installMissing = true;
  let verifyPlatforms: string | undefined;
  let npmPrefix: string | undefined;

  for (let index = 0; index < effectiveArgv.length; index += 1) {
    const arg = effectiveArgv[index];
    if (arg === "--verify-only") {
      installMissing = false;
    } else if (arg === "--platform-mode") {
      const next = effectiveArgv[++index];
      if (next === undefined || next.trim().length === 0) {
        throw new Error("--platform-mode requires 'native' or 'dual'.");
      }
      verifyPlatforms = next;
    } else if (arg === "--npm-prefix") {
      const next = effectiveArgv[++index];
      if (next === undefined || next.trim().length === 0) {
        throw new Error("--npm-prefix requires a directory path.");
      }
      npmPrefix = next;
    } else {
      throw new Error(`Unknown argument '${arg}'.`);
    }
  }

  return { installMissing, verifyPlatforms, npmPrefix };
}

async function main(): Promise<void> {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    await setupVerificationEnv({
      installMissing: parsed.installMissing,
      ...(parsed.verifyPlatforms !== undefined
        ? { verifyPlatforms: parsed.verifyPlatforms }
        : {}),
      ...(parsed.npmPrefix !== undefined
        ? { npmPrefix: parsed.npmPrefix }
        : {}),
      stdout: process.stdout,
    });
  } catch (error) {
    process.stderr.write(
      `setup-verification-env failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void main();
}
