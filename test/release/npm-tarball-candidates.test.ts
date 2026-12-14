import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
  NpmCandidateError,
  readNpmCandidatesManifest,
  readVerifiedNpmCandidate,
  resolveReleaseBatchDir,
  type NpmCandidateErrorCode,
  type NpmCandidatesManifest,
} from "@star/tooling-config/npm-candidates";

import { prepareNpmTarballs } from "../../scripts/release/prepare-npm-tarballs.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
  });
  return stdout.trim();
}

async function expectNpmCandidateError(
  action: () => Promise<unknown>,
  expectedCode: NpmCandidateErrorCode,
): Promise<NpmCandidateError> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof NpmCandidateError,
    `Expected NpmCandidateError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(caught.code, expectedCode);
  return caught;
}

async function readPackageVersion(manifestPath: string): Promise<string> {
  const parsed: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.ok(
    typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "version" in parsed &&
      typeof parsed.version === "string",
    `Expected string version in ${manifestPath}`,
  );
  return parsed.version;
}

async function copyPreparedBatchInto(targetBatchDir: string): Promise<{
  readonly manifest: NpmCandidatesManifest;
  readonly manifestPath: string;
}> {
  const sourceBatchDir = resolveReleaseBatchDir({ cwd: REPO_ROOT });
  const manifest = await readNpmCandidatesManifest(sourceBatchDir);
  await mkdir(path.join(targetBatchDir, "npm", "packages"), {
    recursive: true,
  });
  for (const pkg of manifest.packages) {
    await cp(
      path.join(sourceBatchDir, pkg.relativePath),
      path.join(targetBatchDir, pkg.relativePath),
    );
  }
  const manifestPath = path.join(targetBatchDir, "npm-candidates.json");
  await writeFile(
    manifestPath,
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  return { manifest, manifestPath };
}

void describe("npm tarball candidate preparation and verification", () => {
  void it("resolves deterministic worktree-isolated batch directories across subpackages and honors STAR_RELEASE_BATCH_DIR", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "star-batch-dir-"));
    try {
      const explicitDir = path.join(tempRoot, "explicit-batch");
      assert.equal(
        resolveReleaseBatchDir({
          cwd: REPO_ROOT,
          env: { STAR_RELEASE_BATCH_DIR: explicitDir },
          tmpDir: tempRoot,
        }),
        explicitDir,
      );

      const cleanEnv: Record<string, string | undefined> = {
        ...process.env,
        STAR_RELEASE_BATCH_DIR: "   ",
      };
      const rootResolved = resolveReleaseBatchDir({
        cwd: REPO_ROOT,
        env: cleanEnv,
        tmpDir: tempRoot,
      });
      for (const subpkgDir of [
        "packages/star",
        "packages/star-hub",
        "packages/e2e",
        "packages/tooling-config",
      ]) {
        assert.equal(
          resolveReleaseBatchDir({
            cwd: path.join(REPO_ROOT, subpkgDir),
            env: cleanEnv,
            tmpDir: tempRoot,
          }),
          rootResolved,
          `Expected identical batch dir from ${subpkgDir}`,
        );
      }

      const worktreeA = path.join(tempRoot, "wt-a");
      const worktreeB = path.join(tempRoot, "wt-b");
      await Promise.all([
        mkdir(worktreeA, { recursive: true }),
        mkdir(worktreeB, { recursive: true }),
      ]);
      await Promise.all([
        runGit(worktreeA, ["init", "-q"]),
        runGit(worktreeB, ["init", "-q"]),
      ]);
      const batchA = resolveReleaseBatchDir({
        cwd: worktreeA,
        env: {},
        tmpDir: tempRoot,
      });
      const batchB = resolveReleaseBatchDir({
        cwd: worktreeB,
        env: {},
        tmpDir: tempRoot,
      });
      assert.notEqual(batchA, batchB);
      assert.match(path.basename(batchA), /^star-release-batch-[0-9a-f]{16}$/u);
      assert.match(path.basename(batchB), /^star-release-batch-[0-9a-f]{16}$/u);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("matches prepared npm-candidates.json byte-for-byte with both tarballs produced by prepare:npm-tarballs", async () => {
    const batchDir = resolveReleaseBatchDir({ cwd: REPO_ROOT });
    const manifest = await readNpmCandidatesManifest(batchDir);
    const expectedSha = await runGit(REPO_ROOT, ["rev-parse", "HEAD"]);
    const [starVersion, starHubVersion, apiVersion] = await Promise.all([
      readPackageVersion(path.join(REPO_ROOT, "packages/star/package.json")),
      readPackageVersion(
        path.join(REPO_ROOT, "packages/star-hub/package.json"),
      ),
      readPackageVersion(path.join(REPO_ROOT, "apps/api/package.json")),
    ]);

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.gitCommitSha, expectedSha);
    assert.equal(manifest.productVersion, starVersion);
    assert.equal(manifest.productVersion, starHubVersion);
    assert.equal(manifest.productVersion, apiVersion);
    assert.deepStrictEqual(
      manifest.packages.map((pkg) => pkg.name).toSorted(),
      ["@boringparts/star", "@boringparts/star-hub"],
    );

    for (const pkgName of [
      "@boringparts/star",
      "@boringparts/star-hub",
    ] as const) {
      const verified = await readVerifiedNpmCandidate(
        batchDir,
        pkgName,
        manifest.productVersion,
      );
      const rawBytes = await readFile(verified.tarballPath);
      const expectedIntegrity = `sha512-${createHash("sha512").update(rawBytes).digest("base64")}`;
      const expectedSha256 = `sha256:${createHash("sha256").update(rawBytes).digest("hex")}`;

      assert.equal(verified.package.integrity, expectedIntegrity);
      assert.equal(verified.package.sha256, expectedSha256);
      assert.equal(verified.package.byteLength, rawBytes.byteLength);
      assert.equal(
        verified.tarballPath,
        path.resolve(batchDir, verified.package.relativePath),
      );
    }
  });

  void it("fails with explicit diagnostic codes and never falls back or re-packs on missing, mismatched, or tampered candidates", async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "star-npm-neg-"));
    try {
      const emptyBatchDir = path.join(tempRoot, "empty-batch");
      await mkdir(emptyBatchDir, { recursive: true });
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(emptyBatchDir, "@boringparts/star"),
        "CANDIDATE_MANIFEST_MISSING",
      );
      assert.deepStrictEqual(await readdir(emptyBatchDir), []);

      // 1. Missing package entry in manifest.
      const missingPkgDir = path.join(tempRoot, "missing-pkg-entry");
      const { manifest: copiedManifest } =
        await copyPreparedBatchInto(missingPkgDir);
      const onlyStarManifest: NpmCandidatesManifest = {
        ...copiedManifest,
        packages: copiedManifest.packages.filter(
          (pkg) => pkg.name === "@boringparts/star",
        ),
      };
      await writeFile(
        path.join(missingPkgDir, "npm-candidates.json"),
        `${JSON.stringify(onlyStarManifest, null, 2)}\n`,
        "utf8",
      );
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(missingPkgDir, "@boringparts/star-hub"),
        "CANDIDATE_TARBALL_MISSING",
      );

      // 2. Missing .tgz file on disk (must not re-pack).
      const missingTarballDir = path.join(tempRoot, "missing-tarball-file");
      const { manifest: missingTgzManifest } =
        await copyPreparedBatchInto(missingTarballDir);
      const starPkgEntry = missingTgzManifest.packages.find(
        (pkg) => pkg.name === "@boringparts/star",
      )!;
      const missingTgzPath = path.join(
        missingTarballDir,
        starPkgEntry.relativePath,
      );
      await rm(missingTgzPath);
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(missingTarballDir, "@boringparts/star"),
        "CANDIDATE_TARBALL_MISSING",
      );
      assert.equal(existsSync(missingTgzPath), false);

      // 3. One-byte tamper inside .tgz preserving exact byteLength.
      const tamperedTarballDir = path.join(tempRoot, "tampered-tarball");
      const { manifest: tamperedManifest } =
        await copyPreparedBatchInto(tamperedTarballDir);
      const tamperedEntry = tamperedManifest.packages.find(
        (pkg) => pkg.name === "@boringparts/star",
      )!;
      const tamperedPath = path.join(
        tamperedTarballDir,
        tamperedEntry.relativePath,
      );
      const originalBytes = await readFile(tamperedPath);
      const mutatedBytes = Buffer.from(originalBytes);
      const tamperIndex = Math.min(16, mutatedBytes.byteLength - 1);
      const originalByte = mutatedBytes.at(tamperIndex);
      assert.ok(originalByte !== undefined);
      mutatedBytes[tamperIndex] = originalByte ^ 0x01;
      await writeFile(tamperedPath, mutatedBytes);
      assert.equal(mutatedBytes.byteLength, tamperedEntry.byteLength);
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(tamperedTarballDir, "@boringparts/star"),
        "CANDIDATE_INTEGRITY_MISMATCH",
      );

      // 4. Digest mismatch in manifest with intact tarball bytes.
      const tamperedShaDir = path.join(tempRoot, "tampered-sha");
      const { manifest: shaManifest } =
        await copyPreparedBatchInto(tamperedShaDir);
      await writeFile(
        path.join(tamperedShaDir, "npm-candidates.json"),
        `${JSON.stringify(
          {
            ...shaManifest,
            packages: shaManifest.packages.map((pkg) =>
              pkg.name === "@boringparts/star-hub"
                ? {
                    ...pkg,
                    sha256: `sha256:${"0".repeat(64)}`,
                  }
                : pkg,
            ),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(tamperedShaDir, "@boringparts/star-hub"),
        "CANDIDATE_INTEGRITY_MISMATCH",
      );

      // 5. Expected version mismatch and manifest internal version mismatch.
      const versionMismatchDir = path.join(tempRoot, "version-mismatch");
      const { manifest: versionManifest } =
        await copyPreparedBatchInto(versionMismatchDir);
      const mismatchedVersion =
        versionManifest.productVersion === "9.9.9" ? "8.8.8" : "9.9.9";
      await expectNpmCandidateError(
        () =>
          readVerifiedNpmCandidate(
            versionMismatchDir,
            "@boringparts/star",
            mismatchedVersion,
          ),
        "CANDIDATE_VERSION_MISMATCH",
      );
      await writeFile(
        path.join(versionMismatchDir, "npm-candidates.json"),
        `${JSON.stringify(
          {
            ...versionManifest,
            packages: versionManifest.packages.map((pkg) =>
              pkg.name === "@boringparts/star"
                ? { ...pkg, version: mismatchedVersion }
                : pkg,
            ),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(versionMismatchDir, "@boringparts/star"),
        "CANDIDATE_VERSION_MISMATCH",
      );

      // 6. Path traversal rejection in relativePath.
      const traversalDir = path.join(tempRoot, "traversal");
      const { manifest: traversalManifest } =
        await copyPreparedBatchInto(traversalDir);
      await writeFile(
        path.join(traversalDir, "npm-candidates.json"),
        `${JSON.stringify(
          {
            ...traversalManifest,
            packages: traversalManifest.packages.map((pkg) =>
              pkg.name === "@boringparts/star"
                ? { ...pkg, relativePath: "../outside.tgz" }
                : pkg,
            ),
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      await expectNpmCandidateError(
        () => readVerifiedNpmCandidate(traversalDir, "@boringparts/star"),
        "CANDIDATE_MANIFEST_INVALID",
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  void it("prepares complete candidate tarballs offline without querying remote registries even if the same version exists upstream", async (t) => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), "star-npm-offline-"));
    let registryRequests = 0;
    const fakeRegistry = http.createServer((req, res) => {
      registryRequests += 1;
      const pkgName = decodeURIComponent((req.url ?? "/").replace(/^\//u, ""));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkgName,
          "dist-tags": { latest: "0.0.0" },
          versions: {
            "0.0.0": {
              name: pkgName,
              version: "0.0.0",
              dist: {
                integrity:
                  "sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
              },
            },
          },
        }),
      );
    });
    await new Promise<void>((resolve) =>
      fakeRegistry.listen(0, "127.0.0.1", resolve),
    );
    t.after(async () => {
      await new Promise<void>((resolve) => fakeRegistry.close(() => resolve()));
    });

    const address = fakeRegistry.address();
    assert.ok(address !== null && typeof address !== "string");
    const fakeRegistryUrl = `http://127.0.0.1:${String(address.port)}`;

    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      fetchCalls += 1;
      return Promise.reject(
        new Error("prepareNpmTarballs must not call global fetch"),
      );
    };
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    try {
      // 1. Blocked/unreachable network + proxy + offline flags.
      const blockedBatchDir = path.join(tempRoot, "blocked-batch");
      const blockedResult = await prepareNpmTarballs({
        workspaceRoot: REPO_ROOT,
        batchDir: blockedBatchDir,
        env: {
          ...process.env,
          PNPM_CONFIG_REGISTRY: "http://127.0.0.1:9",
          npm_config_registry: "http://127.0.0.1:9",
          HTTP_PROXY: "http://127.0.0.1:9",
          HTTPS_PROXY: "http://127.0.0.1:9",
          PNPM_CONFIG_OFFLINE: "true",
          npm_config_offline: "true",
        },
      });
      assert.equal(fetchCalls, 0);
      assert.equal(blockedResult.manifest.packages.length, 2);
      for (const pkgName of [
        "@boringparts/star",
        "@boringparts/star-hub",
      ] as const) {
        const verified = await readVerifiedNpmCandidate(
          blockedBatchDir,
          pkgName,
          blockedResult.manifest.productVersion,
        );
        assert.equal(verified.package.name, pkgName);
      }

      // 2. Simulated registry where 0.0.0 is already published, with offline flags disabled:
      // prepareNpmTarballs must never query the registry to skip packing.
      const onlineTrapBatchDir = path.join(tempRoot, "online-trap-batch");
      const trapResult = await prepareNpmTarballs({
        workspaceRoot: REPO_ROOT,
        batchDir: onlineTrapBatchDir,
        env: {
          ...process.env,
          PNPM_CONFIG_REGISTRY: fakeRegistryUrl,
          npm_config_registry: fakeRegistryUrl,
          PNPM_CONFIG_OFFLINE: "false",
          npm_config_offline: "false",
        },
      });
      assert.equal(registryRequests, 0);
      assert.equal(fetchCalls, 0);
      assert.equal(trapResult.manifest.packages.length, 2);
      for (const pkgName of [
        "@boringparts/star",
        "@boringparts/star-hub",
      ] as const) {
        const verified = await readVerifiedNpmCandidate(
          onlineTrapBatchDir,
          pkgName,
          trapResult.manifest.productVersion,
        );
        assert.equal(verified.package.name, pkgName);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
