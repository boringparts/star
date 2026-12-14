import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  computeSha256,
  computeSha512Sri,
  getNpmCandidatesManifestPath,
  NPM_CANDIDATES_SCHEMA_VERSION,
  resolveReleaseBatchDir,
  type NpmCandidatePackage,
  type NpmCandidatesManifest,
} from "@star/tooling-config/npm-candidates";

import {
  resolveProductReleasePlan,
  type ProductReleasePlan,
} from "./release-plan.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_WORKSPACE_ROOT = path.resolve(import.meta.dirname, "../..");
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

export type CommandResult = {
  readonly stdout: string;
  readonly stderr: string;
};

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
) => Promise<CommandResult>;

export type PrepareNpmTarballsOptions = {
  readonly workspaceRoot?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly commandRunner?: CommandRunner | undefined;
};

export type PrepareNpmTarballsResult = {
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly publishPlanPath: string;
  readonly manifest: NpmCandidatesManifest;
};

type JsonObject = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function defaultCommandRunner(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<CommandResult> {
  return await execFileAsync(command, [...args], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
}

async function resolveGitCommitSha(
  workspaceRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  commandRunner: CommandRunner,
): Promise<string> {
  const cleanEnv: Record<string, string | undefined> = { ...env };
  delete cleanEnv.GIT_DIR;
  delete cleanEnv.GIT_WORK_TREE;
  delete cleanEnv.GIT_INDEX_FILE;
  delete cleanEnv.GIT_COMMON_DIR;

  const result = await commandRunner("git", ["rev-parse", "HEAD"], {
    cwd: workspaceRoot,
    env: cleanEnv,
  });
  const sha = result.stdout.trim();
  if (!GIT_SHA_PATTERN.test(sha)) {
    throw new Error(
      `Expected 40-character commit SHA from 'git rev-parse HEAD' in ${workspaceRoot}, got ${JSON.stringify(sha)}.`,
    );
  }
  return sha;
}

function expectedTarballFilename(name: string, version: string): string {
  return `${name.replace(/^@/u, "").replace("/", "-")}-${version}.tgz`;
}

function validatePackedManifest(
  target: ProductReleasePlan["npmTargets"][number],
  manifestRaw: string,
  tarballPath: string,
): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw) as unknown;
  } catch (error) {
    throw new Error(
      `Invalid JSON in packed package/package.json inside ${tarballPath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!isRecord(parsed)) {
    throw new Error(
      `Expected JSON object for package/package.json inside ${tarballPath}.`,
    );
  }

  if (parsed.name !== target.name) {
    throw new Error(
      `Packed manifest name mismatch in ${tarballPath}: expected ${target.name}, got ${String(parsed.name)}.`,
    );
  }
  if (parsed.version !== target.version) {
    throw new Error(
      `Packed manifest version mismatch in ${tarballPath}: expected ${target.version}, got ${String(parsed.version)}.`,
    );
  }
  if (parsed.private !== undefined) {
    throw new Error(
      `Packed manifest in ${tarballPath} must not declare private=${JSON.stringify(parsed.private)}.`,
    );
  }
  if (parsed.license !== "MIT") {
    throw new Error(
      `Packed manifest in ${tarballPath} must declare license "MIT", got ${JSON.stringify(parsed.license)}.`,
    );
  }
  const nodeEngine = isRecord(parsed.engines) ? parsed.engines.node : undefined;
  if (nodeEngine !== ">=24.0.0") {
    throw new Error(
      `Packed manifest in ${tarballPath} must declare engines.node ">=24.0.0", got ${JSON.stringify(nodeEngine)}.`,
    );
  }
  const publishAccess = isRecord(parsed.publishConfig)
    ? parsed.publishConfig.access
    : undefined;
  if (publishAccess !== "public") {
    throw new Error(
      `Packed manifest in ${tarballPath} must declare publishConfig.access "public", got ${JSON.stringify(publishAccess)}.`,
    );
  }
  const binRecord = isRecord(parsed.bin) ? parsed.bin : undefined;
  if (
    binRecord === undefined ||
    binRecord[target.expectedBin] !== "./dist/cli.js" ||
    Object.keys(binRecord).length !== 1
  ) {
    throw new Error(
      `Packed manifest in ${tarballPath} must declare sole bin.${target.expectedBin} = "./dist/cli.js", got ${JSON.stringify(parsed.bin)}.`,
    );
  }

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    const section = parsed[field];
    if (section === undefined) {
      continue;
    }
    if (!isRecord(section)) {
      throw new Error(
        `Packed manifest in ${tarballPath} has non-object ${field}.`,
      );
    }
    for (const [depName, specifier] of Object.entries(section)) {
      if (
        depName.startsWith("@star/") ||
        depName === "star" ||
        depName === "star-hub" ||
        depName === "@boringparts/star" ||
        depName === "@boringparts/star-hub"
      ) {
        throw new Error(
          `Packed ${target.name} ${field} must not depend on ${depName}.`,
        );
      }
      if (typeof specifier !== "string" || specifier.startsWith("workspace:")) {
        throw new Error(
          `Packed ${target.name} ${field}.${depName} must not contain workspace protocol (${String(specifier)}).`,
        );
      }
    }
  }

  if (target.name === "@boringparts/star") {
    if (parsed.types !== "./dist/client/index.d.ts") {
      throw new Error(
        `Packed @boringparts/star must declare types "./dist/client/index.d.ts", got ${JSON.stringify(parsed.types)}.`,
      );
    }
    if (!isRecord(parsed.exports)) {
      throw new Error("Packed @boringparts/star must declare exports object.");
    }
    for (const subpath of [".", "./client"] as const) {
      const targetExport = parsed.exports[subpath];
      if (!isRecord(targetExport)) {
        throw new Error(
          `Packed @boringparts/star is missing exports["${subpath}"].`,
        );
      }
      if (targetExport.source !== undefined) {
        throw new Error(
          `Packed @boringparts/star exports["${subpath}"] must strip dev-only "source" condition.`,
        );
      }
      if (
        targetExport.types !== "./dist/client/index.d.ts" ||
        targetExport.default !== "./dist/client/index.js"
      ) {
        throw new Error(
          `Packed @boringparts/star exports["${subpath}"] has unexpected targets: ${JSON.stringify(targetExport)}.`,
        );
      }
    }
  } else {
    if (parsed.exports !== undefined || parsed.types !== undefined) {
      throw new Error(
        `Packed @boringparts/star-hub must not expose exports or types.`,
      );
    }
  }
}

async function inspectAndHashTarball(options: {
  readonly batchDir: string;
  readonly target: ProductReleasePlan["npmTargets"][number];
  readonly filename: string;
  readonly relativePath: string;
  readonly tarballPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly commandRunner: CommandRunner;
}): Promise<NpmCandidatePackage> {
  const {
    batchDir,
    target,
    filename,
    relativePath,
    tarballPath,
    env,
    commandRunner,
  } = options;
  const tarballBytes = await readFile(tarballPath);
  if (tarballBytes.byteLength === 0) {
    throw new Error(`Packed tarball ${tarballPath} is empty.`);
  }

  const listResult = await commandRunner("tar", ["-tzf", tarballPath], {
    cwd: batchDir,
    env,
  });
  const entries = listResult.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (
    !entries.includes("package/dist/cli.js") ||
    !entries.includes("package/package.json")
  ) {
    throw new Error(
      `Packed tarball ${tarballPath} is missing package/dist/cli.js or package/package.json.`,
    );
  }

  for (const entry of entries) {
    if (
      entry.startsWith("package/src/") ||
      entry.startsWith("package/test/") ||
      entry.includes("node_modules/")
    ) {
      throw new Error(
        `Packed tarball ${tarballPath} contains forbidden entry ${entry}.`,
      );
    }
  }

  if (target.name === "@boringparts/star") {
    for (const requiredEntry of [
      "package/dist/main.js",
      "package/dist/client/index.js",
      "package/dist/client/index.d.ts",
    ]) {
      if (!entries.includes(requiredEntry)) {
        throw new Error(
          `Packed @boringparts/star tarball ${tarballPath} is missing ${requiredEntry}.`,
        );
      }
    }
  } else {
    const leakedDts = entries.find(
      (entry) => entry.endsWith(".d.ts") || entry.endsWith(".d.ts.map"),
    );
    if (leakedDts !== undefined) {
      throw new Error(
        `Packed @boringparts/star-hub tarball ${tarballPath} must not contain declaration files, found ${leakedDts}.`,
      );
    }
  }

  const manifestResult = await commandRunner(
    "tar",
    ["-xOzf", tarballPath, "package/package.json"],
    { cwd: batchDir, env },
  );
  validatePackedManifest(target, manifestResult.stdout, tarballPath);

  return {
    name: target.name,
    version: target.version,
    filename,
    relativePath,
    integrity: computeSha512Sri(tarballBytes),
    sha256: computeSha256(tarballBytes),
    byteLength: tarballBytes.byteLength,
  };
}

/**
 * Offline-prepares the single verified pair of candidate npm tarballs using
 * `changeset pack --from-publish-plan` and atomically writes `npm-candidates.json`.
 */
export async function prepareNpmTarballs(
  options?: PrepareNpmTarballsOptions,
): Promise<PrepareNpmTarballsResult> {
  const env = options?.env ?? process.env;
  const commandRunner = options?.commandRunner ?? defaultCommandRunner;
  const workspaceRoot = path.resolve(
    options?.workspaceRoot ?? DEFAULT_WORKSPACE_ROOT,
  );
  const batchDir =
    options?.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir({ cwd: workspaceRoot, env });

  const [plan, gitCommitSha] = await Promise.all([
    resolveProductReleasePlan({ workspaceRoot, mode: "candidate" }),
    resolveGitCommitSha(workspaceRoot, env, commandRunner),
  ]);

  const manifestPath = getNpmCandidatesManifestPath(batchDir);
  const npmDir = path.join(batchDir, "npm");
  const packagesDir = path.join(npmDir, "packages");
  const publishPlanPath = path.join(npmDir, "publish-plan.json");

  await mkdir(batchDir, { recursive: true });
  // Remove any prior manifest before rebuilding npm/ so failed runs never leave stale records.
  await rm(manifestPath, { force: true });
  await rm(npmDir, { recursive: true, force: true });
  await mkdir(npmDir, { recursive: true });

  await writeFile(
    publishPlanPath,
    `${JSON.stringify(plan.changesetsPublishPlan, null, 2)}\n`,
    "utf8",
  );

  const packEnv: Record<string, string | undefined> = {
    ...env,
    PNPM_CONFIG_OFFLINE: env.PNPM_CONFIG_OFFLINE ?? "true",
    npm_config_offline: env.npm_config_offline ?? "true",
  };
  await commandRunner(
    "pnpm",
    [
      "exec",
      "changeset",
      "pack",
      "--from-publish-plan",
      publishPlanPath,
      "--out-dir",
      npmDir,
    ],
    { cwd: workspaceRoot, env: packEnv },
  );

  const expectedFilenames = plan.npmTargets.map((target) =>
    expectedTarballFilename(target.name, target.version),
  );
  const actualTarballs = (await readdir(packagesDir))
    .filter((entry) => entry.endsWith(".tgz"))
    .toSorted();
  const sortedExpected = [...expectedFilenames].toSorted();
  if (
    actualTarballs.length !== sortedExpected.length ||
    actualTarballs.some((entry, idx) => entry !== sortedExpected[idx])
  ) {
    throw new Error(
      `Expected packed tarballs [${sortedExpected.join(", ")}] in ${packagesDir}, found [${actualTarballs.join(", ")}].`,
    );
  }

  const verifiedPackages: NpmCandidatePackage[] = [];
  for (const target of plan.npmTargets) {
    const filename = expectedTarballFilename(target.name, target.version);
    const relativePath = path.posix.join("npm", "packages", filename);
    const tarballPath = path.join(packagesDir, filename);
    const verified = await inspectAndHashTarball({
      batchDir,
      target,
      filename,
      relativePath,
      tarballPath,
      env,
      commandRunner,
    });
    verifiedPackages.push(verified);
  }

  const manifest: NpmCandidatesManifest = {
    schemaVersion: NPM_CANDIDATES_SCHEMA_VERSION,
    gitCommitSha,
    productVersion: plan.productVersion,
    packages: verifiedPackages,
  };

  const tempManifestPath = path.join(
    batchDir,
    `.npm-candidates.json.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`,
  );
  await writeFile(
    tempManifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  await rename(tempManifestPath, manifestPath);

  return {
    batchDir,
    manifestPath,
    publishPlanPath,
    manifest,
  };
}

function parseCliArgs(argv: readonly string[]):
  | {
      readonly ok: true;
      readonly batchDir?: string | undefined;
      readonly workspaceRoot?: string | undefined;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string } {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let batchDir: string | undefined;
  let workspaceRoot: string | undefined;
  let json = false;

  for (let index = 0; index < effectiveArgv.length; index += 1) {
    const arg = effectiveArgv[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--batch-dir" || arg === "--workspace-root") {
      const value = effectiveArgv[index + 1];
      if (value === undefined || value.startsWith("-")) {
        return { ok: false, message: `Missing value for ${arg}.` };
      }
      index += 1;
      if (arg === "--batch-dir") {
        batchDir = value;
      } else {
        workspaceRoot = value;
      }
      continue;
    }
    return { ok: false, message: `Unknown argument: ${arg}` };
  }

  return { ok: true, batchDir, workspaceRoot, json };
}

/**
 * CLI entry point for `prepare:npm-tarballs`. Writes structured output to the
 * provided streams and returns the exit code without calling `process.exit`
 * (only the module entrypoint sets `process.exitCode`).
 */
export async function runPrepareNpmTarballsCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const parsed = parseCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/prepare-npm-tarballs.ts [--workspace-root <dir>] [--batch-dir <dir>] [--json]\n`,
    );
    return 2;
  }

  try {
    const result = await prepareNpmTarballs({
      workspaceRoot: parsed.workspaceRoot,
      batchDir: parsed.batchDir,
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const lines = [
        `Prepared npm candidate tarballs in ${result.batchDir} (version ${result.manifest.productVersion}, commit ${result.manifest.gitCommitSha})`,
        ...result.manifest.packages.map(
          (pkg) =>
            `- ${pkg.name}@${pkg.version}: ${pkg.relativePath} (${String(pkg.byteLength)} bytes, integrity=${pkg.integrity}, sha256=${pkg.sha256})`,
        ),
        `Manifest: ${result.manifestPath}`,
      ];
      streams.stdout.write(`${lines.join("\n")}\n`);
    }
    return 0;
  } catch (error) {
    streams.stderr.write(
      `prepare:npm-tarballs failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runPrepareNpmTarballsCli().then((code) => {
    process.exitCode = code;
  });
}
