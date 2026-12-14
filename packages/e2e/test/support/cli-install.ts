import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  readNpmCandidatesManifest,
  readVerifiedNpmCandidate,
  resolveReleaseBatchDir,
  type NpmCandidatesManifest,
  type VerifiedNpmCandidate,
} from "@star/tooling-config/npm-candidates";

export type CliPackageName = "@boringparts/star" | "@boringparts/star-hub";

const EXPECTED_REPOSITORY_DIRECTORIES: Readonly<
  Record<CliPackageName, string>
> = {
  "@boringparts/star": "packages/star",
  "@boringparts/star-hub": "packages/star-hub",
};

const EXPECTED_BIN_NAMES: Readonly<
  Record<CliPackageName, "star" | "star-hub">
> = {
  "@boringparts/star": "star",
  "@boringparts/star-hub": "star-hub",
};

export type PackedCliArtifact = {
  readonly packageName: CliPackageName;
  readonly filename: string;
  readonly tarballPath: string;
  readonly version: string;
  readonly integrity: string;
  readonly sha256: string;
  readonly byteLength: number;
  readonly entriesCount: number;
};

export type InstalledCliPackage = {
  readonly artifact: PackedCliArtifact;
  readonly installDir: string;
  readonly binPath: string;
};

export type InstalledClis = {
  readonly rootTempDir: string;
  readonly batchDir: string;
  readonly manifestPath: string;
  readonly manifest: NpmCandidatesManifest;
  readonly star: InstalledCliPackage;
  readonly starHub: InstalledCliPackage;
  readonly cleanup: () => Promise<void>;
};

export type InstallCliPackagesOptions = {
  readonly prefix?: string | undefined;
  readonly batchDir?: string | undefined;
  readonly expectedVersion?: string | undefined;
};

type ExecResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function runCommandCapture(
  command: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ExecResult> {
  return await new Promise<ExecResult>((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

async function collectFileHashes(
  rootDir: string,
): Promise<ReadonlyMap<string, string>> {
  const hashes = new Map<string, string>();
  const walk = async (currentDir: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const stats = await lstat(fullPath);
      assert.equal(
        stats.isSymbolicLink(),
        false,
        `Installed package must not contain symbolic links: ${fullPath}`,
      );
      if (stats.isDirectory()) {
        await walk(fullPath);
      } else if (stats.isFile()) {
        const bytes = await readFile(fullPath);
        const relPath = path
          .relative(rootDir, fullPath)
          .split(path.sep)
          .join("/");
        hashes.set(relPath, createHash("sha256").update(bytes).digest("hex"));
      }
    }
  };
  await walk(rootDir);
  return hashes;
}

function assertNoWorkspaceOrInternalDeps(
  packageName: CliPackageName,
  manifest: Record<string, unknown>,
): string {
  assert.equal(
    manifest.name,
    packageName,
    `Expected packed manifest name ${packageName}, got ${String(manifest.name)}`,
  );
  const rawVersion = manifest.version;
  assert.ok(
    typeof rawVersion === "string" && rawVersion.length > 0,
    `Expected non-empty version in ${packageName} manifest`,
  );

  assert.equal(
    manifest.private,
    undefined,
    `${packageName} packed manifest must not declare private: true`,
  );
  assert.equal(
    manifest.license,
    "MIT",
    `${packageName} packed manifest must declare MIT license`,
  );
  assert.deepStrictEqual(manifest.repository, {
    type: "git",
    url: "git+https://github.com/boringparts/star.git",
    directory: EXPECTED_REPOSITORY_DIRECTORIES[packageName],
  });
  assert.ok(
    isRecord(manifest.publishConfig) &&
      manifest.publishConfig.access === "public",
    `${packageName} packed manifest must set publishConfig.access to "public"`,
  );
  assert.deepStrictEqual(manifest.engines, { node: ">=24.0.0" });
  assert.deepStrictEqual(manifest.bin, {
    [EXPECTED_BIN_NAMES[packageName]]: "./dist/cli.js",
  });

  const siblingShortName =
    packageName === "@boringparts/star" ? "star-hub" : "star";
  const siblingPackage = `@boringparts/${siblingShortName}`;

  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    const section = manifest[field];
    if (section === undefined) {
      continue;
    }
    assert.ok(isRecord(section), `Expected object for ${packageName}.${field}`);
    for (const [depName, specifier] of Object.entries(section)) {
      assert.ok(
        !depName.startsWith("@star/"),
        `${packageName}.${field} must not depend on internal workspace package ${depName}`,
      );
      assert.ok(
        depName !== "star" &&
          depName !== "star-hub" &&
          depName !== siblingPackage,
        `${packageName}.${field} must not depend on ${depName}`,
      );
      assert.ok(
        typeof specifier === "string" && !specifier.startsWith("workspace:"),
        `${packageName}.${field}.${depName} must not contain workspace protocol (${String(specifier)})`,
      );
    }
  }

  if (packageName === "@boringparts/star-hub") {
    assert.equal(
      manifest.exports,
      undefined,
      `${packageName} must remain a pure CLI package without exports`,
    );
    assert.equal(
      manifest.types,
      undefined,
      `${packageName} must remain a pure CLI package without types`,
    );
  } else {
    assert.equal(
      manifest.types,
      "./dist/client/index.d.ts",
      `${packageName} packed manifest must point types to ./dist/client/index.d.ts`,
    );
    const packedExports: unknown = manifest.exports;
    assert.ok(
      isRecord(packedExports),
      `Expected exports object in ${packageName} manifest`,
    );
    for (const exportSubpath of [".", "./client"] as const) {
      const target: unknown = packedExports[exportSubpath];
      assert.ok(
        isRecord(target),
        `Expected ${packageName} exports["${exportSubpath}"] object`,
      );
      assert.equal(
        target.source,
        undefined,
        `${packageName} exports["${exportSubpath}"] must not expose dev-only "source" condition`,
      );
      assert.equal(
        target.types,
        "./dist/client/index.d.ts",
        `${packageName} exports["${exportSubpath}"].types must target ./dist/client/index.d.ts`,
      );
      assert.equal(
        target.default,
        "./dist/client/index.js",
        `${packageName} exports["${exportSubpath}"].default must target ./dist/client/index.js`,
      );
    }
  }

  return rawVersion;
}

async function verifyCandidateTarballContents(
  packageName: CliPackageName,
  candidate: VerifiedNpmCandidate,
): Promise<PackedCliArtifact> {
  const { tarballPath } = candidate;
  const tarballDir = path.dirname(tarballPath);

  const listResult = await runCommandCapture(
    "tar",
    ["-tzf", tarballPath],
    tarballDir,
  );
  assert.equal(
    listResult.exitCode,
    0,
    `Failed to list tarball entries for ${tarballPath}: ${listResult.stderr}`,
  );
  const entries = listResult.stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  assert.ok(
    entries.includes("package/dist/cli.js") &&
      entries.includes("package/package.json"),
    `${packageName} tarball must ship package/dist/cli.js and package/package.json`,
  );
  for (const forbiddenPrefix of [
    "package/src/",
    "package/test/",
    "package/node_modules/",
  ]) {
    assert.ok(
      !entries.some((entry) => entry.startsWith(forbiddenPrefix)),
      `${packageName} tarball must not ship ${forbiddenPrefix}`,
    );
  }
  if (packageName === "@boringparts/star-hub") {
    assert.ok(
      !entries.some(
        (entry) => entry.endsWith(".d.ts") || entry.endsWith(".d.ts.map"),
      ),
      `${packageName} tarball must not leak TypeScript declaration files`,
    );
  } else {
    assert.ok(
      entries.includes("package/dist/client/index.js") &&
        entries.includes("package/dist/client/index.d.ts"),
      `${packageName} tarball must ship built client SDK entry and declaration files`,
    );
  }

  const manifestResult = await runCommandCapture(
    "tar",
    ["-xOzf", tarballPath, "package/package.json"],
    tarballDir,
  );
  assert.equal(
    manifestResult.exitCode,
    0,
    `Failed to read package/package.json from ${tarballPath}: ${manifestResult.stderr}`,
  );
  const rawManifest: unknown = JSON.parse(manifestResult.stdout);
  assert.ok(
    isRecord(rawManifest),
    `Expected package.json object in ${tarballPath}`,
  );
  const packedVersion = assertNoWorkspaceOrInternalDeps(
    packageName,
    rawManifest,
  );
  assert.equal(
    packedVersion,
    candidate.package.version,
    `Packed manifest version ${packedVersion} does not match candidate manifest version ${candidate.package.version}`,
  );

  return {
    packageName,
    filename: candidate.package.filename,
    tarballPath,
    version: candidate.package.version,
    integrity: candidate.package.integrity,
    sha256: candidate.package.sha256,
    byteLength: candidate.package.byteLength,
    entriesCount: entries.length,
  };
}

async function installTarballStandalone(options: {
  readonly artifact: PackedCliArtifact;
  readonly binName: "star" | "star-hub";
  readonly installDir: string;
  readonly consumerHome: string;
  readonly npmCacheDir: string;
  readonly unpackVerifyDir: string;
}): Promise<InstalledCliPackage> {
  const {
    artifact,
    binName,
    installDir,
    consumerHome,
    npmCacheDir,
    unpackVerifyDir,
  } = options;
  await Promise.all([
    mkdir(installDir, { recursive: true }),
    mkdir(consumerHome, { recursive: true }),
    mkdir(npmCacheDir, { recursive: true }),
    mkdir(unpackVerifyDir, { recursive: true }),
  ]);
  await writeFile(
    path.join(installDir, "package.json"),
    `${JSON.stringify(
      {
        name: `isolated-${binName}-consumer`,
        version: "0.0.0",
        private: true,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );

  // Install only the single verified candidate tarball with isolated HOME and npm cache.
  const installResult = await runCommandCapture(
    "npm",
    [
      "install",
      "--no-save",
      "--no-package-lock",
      "--ignore-scripts=false",
      "--no-audit",
      "--no-fund",
      "--prefer-offline",
      artifact.tarballPath,
    ],
    installDir,
    {
      ...process.env,
      HOME: consumerHome,
      npm_config_cache: npmCacheDir,
    },
  );
  assert.equal(
    installResult.exitCode,
    0,
    `Standalone npm install failed for ${artifact.packageName}: ${installResult.stderr || installResult.stdout}`,
  );

  const binPath = path.join(installDir, "node_modules", ".bin", binName);
  const pkgInstallDir = path.join(
    installDir,
    "node_modules",
    ...artifact.packageName.split("/"),
  );
  const pkgStats = await lstat(pkgInstallDir);
  assert.ok(
    !pkgStats.isSymbolicLink(),
    `${artifact.packageName} must be installed from tarball rather than symlinked to workspace`,
  );
  const resolvedBin = await realpath(binPath);
  const resolvedPkgInstallDir = await realpath(pkgInstallDir);
  const resolvedExpectedCli = await realpath(
    path.join(pkgInstallDir, "dist", "cli.js"),
  );
  const resolvedConsumer = await realpath(installDir);
  assert.ok(
    resolvedBin.startsWith(`${resolvedConsumer}${path.sep}`),
    `Expected ${binName} binary (${resolvedBin}) inside isolated consumer dir ${resolvedConsumer}`,
  );
  assert.equal(
    resolvedBin,
    resolvedExpectedCli,
    `Expected ${binName} binary (${resolvedBin}) to resolve to ${resolvedExpectedCli}`,
  );

  const unpackRes = await runCommandCapture(
    "tar",
    ["-xzf", artifact.tarballPath, "-C", unpackVerifyDir],
    unpackVerifyDir,
  );
  assert.equal(
    unpackRes.exitCode,
    0,
    `Failed to extract candidate tarball ${artifact.tarballPath} for installed-file verification: ${unpackRes.stderr}`,
  );
  const [expectedFileHashes, installedFileHashes] = await Promise.all([
    collectFileHashes(path.join(unpackVerifyDir, "package")),
    collectFileHashes(resolvedPkgInstallDir),
  ]);
  assert.deepStrictEqual(
    [...installedFileHashes.entries()].toSorted((a, b) =>
      a[0].localeCompare(b[0]),
    ),
    [...expectedFileHashes.entries()].toSorted((a, b) =>
      a[0].localeCompare(b[0]),
    ),
    `Installed files for ${artifact.packageName} diverged from verified candidate tarball ${artifact.tarballPath}`,
  );

  const [scope, shortName] = artifact.packageName.split("/");
  assert.equal(scope, "@boringparts");
  assert.ok(shortName === "star" || shortName === "star-hub");

  assert.equal(
    existsSync(path.join(installDir, "node_modules", "@star")),
    false,
    `${artifact.packageName} standalone install must not contain node_modules/@star`,
  );
  assert.equal(
    existsSync(path.join(installDir, "node_modules", "star")),
    false,
    `${artifact.packageName} standalone install must not contain node_modules/star`,
  );
  assert.equal(
    existsSync(path.join(installDir, "node_modules", "star-hub")),
    false,
    `${artifact.packageName} standalone install must not contain node_modules/star-hub`,
  );

  const topLevelBoringPartsEntries = (
    await readdir(path.join(installDir, "node_modules", "@boringparts"))
  ).toSorted();
  assert.ok(
    topLevelBoringPartsEntries.includes(shortName),
    `Expected ${artifact.packageName} under node_modules/@boringparts, got: ${topLevelBoringPartsEntries.join(", ")}`,
  );
  const siblingShortName = shortName === "star" ? "star-hub" : "star";
  assert.equal(
    topLevelBoringPartsEntries.includes(siblingShortName),
    false,
    `${artifact.packageName} standalone install must not pull @boringparts/${siblingShortName}`,
  );
  for (const entry of topLevelBoringPartsEntries) {
    assert.ok(
      entry === shortName || entry === "cli-contract",
      `Unexpected package @boringparts/${entry} under node_modules/@boringparts for ${artifact.packageName}`,
    );
  }

  return {
    artifact,
    installDir,
    binPath,
  };
}

/**
 * Loads and cryptographically verifies the prepared `@boringparts/star` and
 * `@boringparts/star-hub` candidate tarballs from the active release batch
 * without re-packing, then installs each into an isolated empty directory.
 */
export async function installCliPackages(
  prefixOrOptions: string | InstallCliPackagesOptions = "star-clis-",
): Promise<InstalledClis> {
  const options: InstallCliPackagesOptions =
    typeof prefixOrOptions === "string"
      ? { prefix: prefixOrOptions }
      : prefixOrOptions;
  const prefix = options.prefix ?? "star-clis-";
  const batchDir =
    options.batchDir !== undefined
      ? path.resolve(options.batchDir)
      : resolveReleaseBatchDir();

  const rootTempDir = await mkdtemp(path.join(tmpdir(), prefix));
  const starInstallDir = path.join(rootTempDir, "consumer-star");
  const hubInstallDir = path.join(rootTempDir, "consumer-star-hub");

  try {
    const manifest = await readNpmCandidatesManifest(batchDir);
    const [starCandidate, starHubCandidate] = await Promise.all([
      readVerifiedNpmCandidate(
        batchDir,
        "@boringparts/star",
        options.expectedVersion,
      ),
      readVerifiedNpmCandidate(
        batchDir,
        "@boringparts/star-hub",
        options.expectedVersion,
      ),
    ]);
    assert.equal(
      starCandidate.package.version,
      starHubCandidate.package.version,
      "Candidate tarball versions for @boringparts/star and @boringparts/star-hub must match",
    );

    const [starArtifact, starHubArtifact] = await Promise.all([
      verifyCandidateTarballContents("@boringparts/star", starCandidate),
      verifyCandidateTarballContents("@boringparts/star-hub", starHubCandidate),
    ]);
    const [star, starHub] = await Promise.all([
      installTarballStandalone({
        artifact: starArtifact,
        binName: "star",
        installDir: starInstallDir,
        consumerHome: path.join(rootTempDir, "home-star"),
        npmCacheDir: path.join(rootTempDir, "npm-cache-star"),
        unpackVerifyDir: path.join(rootTempDir, "unpack-star"),
      }),
      installTarballStandalone({
        artifact: starHubArtifact,
        binName: "star-hub",
        installDir: hubInstallDir,
        consumerHome: path.join(rootTempDir, "home-star-hub"),
        npmCacheDir: path.join(rootTempDir, "npm-cache-star-hub"),
        unpackVerifyDir: path.join(rootTempDir, "unpack-star-hub"),
      }),
    ]);

    return {
      rootTempDir,
      batchDir: starCandidate.batchDir,
      manifestPath: starCandidate.manifestPath,
      manifest,
      star,
      starHub,
      cleanup: async () => {
        await rm(rootTempDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(rootTempDir, { recursive: true, force: true });
    throw error;
  }
}
