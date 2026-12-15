import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";

import {
  buildMultiArchOciIndex,
  HUB_COMPOSE_RELATIVE_PATH,
  HUB_RUNTIME_EVIDENCE_FILENAME,
  sha256Digest,
  writeJsonAtomic,
  type HubCandidatesManifest,
  type HubPlatform,
  type HubPlatformCandidate,
  type HubRuntimeEvidence,
  type VerifiedPublicAcceptanceInput,
} from "@star/tooling-config/hub-candidates";
import {
  computeFileDigests,
  NPM_CANDIDATES_MANIFEST_FILENAME,
  type NpmCandidatesManifest,
} from "@star/tooling-config/npm-candidates";
import {
  getReleaseBatchManifestPath,
  readReleaseBatchManifest,
  resolveReleaseBatchDir,
  verifyDownloadedReleaseBatch,
  type ReleaseBatchManifest,
  type VerifiedReleaseBatch,
} from "@star/tooling-config/release-batch";

import {
  deterministicGzip,
  normalizeOciArchive,
} from "../../scripts/release/oci-archive.ts";
import {
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
} from "../../scripts/release/oci-registry-client.ts";
import { EXPECTED_HUB_OCI_LABELS } from "../../scripts/release/prepare-hub-images.ts";
import {
  buildAcceptanceSubprocessEnv,
  buildZeroCredentialEnv,
  defaultDockerPullRunner,
  defaultPublicAcceptanceRunner,
  PublicVerificationError,
  runVerifyPublicCli,
  verifyPublicRelease,
  type DockerPullPlatformInput,
  type PublicAcceptanceRunner,
  type PublicVerificationErrorCode,
} from "../../scripts/release/verify-public.ts";
import { ControlledNpmRegistryServer } from "./support/controlled-npm-registry.ts";
import { ControlledOciRegistryServer } from "./support/controlled-oci-registry.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const VALID_COMMIT_SHA = "7e3cca4add260590242c922c8ec01f851c25d087";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function startStaticComposeServer(body: Buffer | string): Promise<{
  readonly url: string;
  close(): Promise<void>;
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/yaml" });
    res.end(body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr === "object");
  return {
    url: `http://127.0.0.1:${String(addr.port)}/compose.yaml`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function expectPublicError(
  action: () => Promise<unknown>,
  expectedCode: PublicVerificationErrorCode,
): Promise<PublicVerificationError> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof PublicVerificationError,
    `Expected PublicVerificationError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(
    caught.code,
    expectedCode,
    `Expected code '${expectedCode}', got '${caught.code}': ${caught.message}`,
  );
  return caught;
}

function readPackageJsonFromTarball(tgzBytes: Buffer): Record<string, unknown> {
  const tar = gunzipSync(tgzBytes);
  let offset = 0;
  while (offset + 512 <= tar.byteLength) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      break;
    }
    const rawName = header
      .subarray(0, 100)
      .toString("utf8")
      .replace(/\0.*$/u, "");
    const rawPrefix = header
      .subarray(345, 500)
      .toString("utf8")
      .replace(/\0.*$/u, "");
    const fullName = (
      rawPrefix.length > 0 ? `${rawPrefix}/${rawName}` : rawName
    ).replace(/^\.\//u, "");
    const rawSize = header
      .subarray(124, 136)
      .toString("utf8")
      .replace(/\0.*$/u, "")
      .trim();
    const size = rawSize.length > 0 ? Number.parseInt(rawSize, 8) : 0;
    const safeSize = Number.isFinite(size) && size >= 0 ? size : 0;
    const dataStart = offset + 512;
    const dataEnd = Math.min(tar.byteLength, dataStart + safeSize);

    if (fullName === "package/package.json") {
      const parsed: unknown = JSON.parse(
        tar.subarray(dataStart, dataEnd).toString("utf8"),
      );
      if (isRecord(parsed)) {
        return parsed;
      }
      return {};
    }
    offset = dataStart + Math.ceil(safeSize / 512) * 512;
  }
  throw new Error("Tarball did not contain package/package.json");
}

async function seedDirectWorkspaceDependencies(options: {
  readonly npmServer: ControlledNpmRegistryServer;
  readonly tarballPaths: readonly string[];
}): Promise<void> {
  // Include pnpm virtual-store peer roots alongside root node_modules so nested deps resolve.
  const pnpmDir = path.join(REPO_ROOT, "node_modules", ".pnpm");
  const extraRoots: string[] = [REPO_ROOT];
  if (existsSync(pnpmDir)) {
    for (const entry of await readdir(pnpmDir)) {
      extraRoots.push(path.join(pnpmDir, entry));
    }
  }

  const workDir = await mkdtemp(
    path.join(os.tmpdir(), "star-verify-pub-deps-direct-"),
  );
  const visited = new Set<string>();
  const queue: string[] = [];

  try {
    for (const tarballPath of options.tarballPaths) {
      const pkgJson = readPackageJsonFromTarball(await readFile(tarballPath));
      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ] as const) {
        const deps = pkgJson[field];
        if (!isRecord(deps)) {
          continue;
        }
        for (const depName of Object.keys(deps)) {
          queue.push(depName);
        }
      }
    }

    while (queue.length > 0) {
      const depName = queue.shift()!;
      let depRealDir: string | undefined;
      for (const rootCandidate of extraRoots) {
        const candidate = path.join(rootCandidate, "node_modules", depName);
        if (existsSync(path.join(candidate, "package.json"))) {
          depRealDir = realpathSync(candidate);
          break;
        }
      }
      assert.ok(
        depRealDir !== undefined,
        `Missing workspace runtime dependency '${depName}' for controlled offline npm drill`,
      );

      const rawDepPkgJson: unknown = JSON.parse(
        await readFile(path.join(depRealDir, "package.json"), "utf8"),
      );
      assert.ok(
        isRecord(rawDepPkgJson) &&
          typeof rawDepPkgJson.name === "string" &&
          typeof rawDepPkgJson.version === "string",
        `Malformed package.json in '${depRealDir}'`,
      );
      const depNameValue = rawDepPkgJson.name;
      const depVersionValue = rawDepPkgJson.version;
      const key = `${depNameValue}@${depVersionValue}`;
      if (visited.has(key)) {
        continue;
      }
      visited.add(key);

      const stageRoot = path.join(workDir, `pkg-${String(visited.size)}`);
      await cp(depRealDir, path.join(stageRoot, "package"), {
        recursive: true,
        dereference: true,
        filter: (src) => path.basename(src) !== "node_modules",
      });
      const outTgz = path.join(workDir, `pkg-${String(visited.size)}.tgz`);
      await execFileAsync("tar", ["-czf", outTgz, "-C", stageRoot, "package"]);

      await options.npmServer.seedPackageVersion({
        name: depNameValue,
        version: depVersionValue,
        tarballPath: outTgz,
        distTags: { latest: depVersionValue },
      });

      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ] as const) {
        const subDeps = rawDepPkgJson[field];
        if (!isRecord(subDeps)) {
          continue;
        }
        for (const subDep of Object.keys(subDeps)) {
          queue.push(subDep);
        }
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function packSyntheticNpmPackage(options: {
  readonly workDir: string;
  readonly name: "@boringparts/star" | "@boringparts/star-hub";
  readonly version: string;
  readonly cliPrintedVersion?: string | undefined;
  readonly breakTypes?: boolean | undefined;
}): Promise<{
  readonly tarballPath: string;
  readonly byteLength: number;
  readonly sha512Integrity: string;
  readonly sha256: string;
}> {
  const slug = `${options.name.replace("@", "").replace("/", "-")}-${options.version}`;
  const stageDir = path.join(options.workDir, `stage-${slug}`);
  const pkgRoot = path.join(stageDir, "package");
  const distDir = path.join(pkgRoot, "dist");
  const binName = options.name === "@boringparts/star" ? "star" : "star-hub";
  const versionOutput = options.cliPrintedVersion ?? options.version;

  await mkdir(distDir, { recursive: true });

  const cliJs = `#!/usr/bin/env node
process.stdout.write(${JSON.stringify(`${binName} ${versionOutput}\n`)});
`;
  await writeFile(path.join(distDir, "cli.js"), cliJs, "utf8");
  await chmod(path.join(distDir, "cli.js"), 0o755);

  if (options.name === "@boringparts/star") {
    const clientDir = path.join(distDir, "client");
    await mkdir(clientDir, { recursive: true });
    await writeFile(
      path.join(clientDir, "index.js"),
      `export class StarClientError extends Error {
  constructor(message, code = "INTERNAL") {
    super(message);
    this.code = code;
  }
}
export function isStarClientError(error) {
  return error instanceof StarClientError;
}
export function createStarClient(options = {}) {
  return {
    cwd: options.cwd ?? process.cwd(),
    async getDaemonStatus() {
      return { running: false, config: { archiveMode: "local_only" } };
    },
    async configureNode() {
      return { action: "configured", effectiveSource: "manual" };
    },
    async createSession() {
      return { session: { sessionId: "ses_1", summaryStatus: "created" } };
    },
    async getSessionStatus() {
      return { session: { sessionId: "ses_1", summaryStatus: "created" } };
    },
    async exportSession() {
      return { exported: true };
    },
    async getStatus() {
      return { kind: "session" };
    },
  };
}
`,
      "utf8",
    );

    const dtsContent = options.breakTypes
      ? `export declare class StarClientError extends Error {
  readonly code: NodeJS.Process;
}
`
      : `export declare class StarClientError extends Error {
  readonly code: string;
}
export declare function isStarClientError(error: unknown): error is StarClientError;
export type DaemonStatusResult = {
  readonly running: boolean;
  readonly config: { readonly archiveMode: string };
};
export type NodeSetupInput = {
  readonly hubUrl: string;
  readonly ingestToken?: string;
};
export type CreateSessionResult = {
  readonly session: { readonly sessionId: string; readonly summaryStatus: string };
};
export type SessionStatusResponse = {
  readonly session: { readonly sessionId: string; readonly summaryStatus: string };
};
export type ExportSessionInput = {
  readonly sessionId: string;
  readonly outputDir: string;
  readonly strict?: boolean;
};
export type StarClient = {
  getDaemonStatus(): Promise<DaemonStatusResult>;
  configureNode(input: NodeSetupInput): Promise<unknown>;
  createSession(input: {
    readonly harness: string;
    readonly model: string;
    readonly workspace: "inherit" | "worktree";
  }): Promise<CreateSessionResult>;
  getSessionStatus(input: { readonly sessionId: string }): Promise<SessionStatusResponse>;
  exportSession(input: ExportSessionInput): Promise<unknown>;
  getStatus(input: { readonly id: string }): Promise<unknown>;
};
export declare function createStarClient(options?: {
  readonly cwd?: string;
}): StarClient;
`;
    await writeFile(path.join(clientDir, "index.d.ts"), dtsContent, "utf8");
    await writeFile(
      path.join(pkgRoot, "package.json"),
      JSON.stringify(
        {
          name: options.name,
          version: options.version,
          type: "module",
          bin: { star: "./dist/cli.js" },
          types: "./dist/client/index.d.ts",
          exports: {
            ".": {
              types: "./dist/client/index.d.ts",
              default: "./dist/client/index.js",
            },
            "./client": {
              types: "./dist/client/index.d.ts",
              default: "./dist/client/index.js",
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );
  } else {
    await writeFile(
      path.join(pkgRoot, "package.json"),
      JSON.stringify(
        {
          name: options.name,
          version: options.version,
          type: "module",
          bin: { "star-hub": "./dist/cli.js" },
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  const outTgz = path.join(options.workDir, `${slug}.tgz`);
  await mkdir(path.dirname(outTgz), { recursive: true });
  await execFileAsync("tar", ["-czf", outTgz, "-C", stageDir, "package"]);
  const digests = await computeFileDigests(outTgz);
  return {
    tarballPath: outTgz,
    byteLength: digests.byteLength,
    sha512Integrity: digests.integrity,
    sha256: digests.sha256,
  };
}

function makeFakeHubPlatformCandidate(options: {
  readonly platform: HubPlatform;
  readonly localTag: string;
  readonly imageId: string;
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
  readonly relativeArchivePath: string;
  readonly archiveByteLength: number;
  readonly archiveSha256: string;
}): HubPlatformCandidate {
  const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
  const expectedNodeArch = options.platform === "linux/arm64" ? "arm64" : "x64";
  return {
    platform: options.platform,
    os: "linux",
    architecture,
    expectedNodeArch,
    relativeArchivePath: options.relativeArchivePath,
    archiveByteLength: options.archiveByteLength,
    archiveSha256: options.archiveSha256,
    localTag: options.localTag,
    imageId: options.imageId,
    platformManifestDigest: options.platformManifestDigest,
    platformManifestByteLength: options.platformManifestByteLength,
  };
}

function seedSyntheticPlatformOciManifest(options: {
  readonly ociServer: ControlledOciRegistryServer;
  readonly repository: string;
  readonly platform: HubPlatform;
  readonly versionLabel: string;
  readonly tagReference?: string | undefined;
}): {
  readonly platform: HubPlatform;
  readonly expectedNodeArch: "x64" | "arm64";
  readonly platformManifestDigest: string;
  readonly platformManifestByteLength: number;
  readonly imageId: string;
  readonly layerDigest: string;
} {
  const [osName, archName] = options.platform.split("/") as [
    "linux",
    "amd64" | "arm64",
  ];
  const expectedNodeArch = archName === "arm64" ? "arm64" : "x64";

  const configBytes = Buffer.from(
    JSON.stringify({
      architecture: archName,
      os: osName,
      config: {
        Labels: {
          "org.opencontainers.image.version": options.versionLabel,
        },
      },
      rootfs: { type: "layers", diff_ids: [] },
    }),
    "utf8",
  );
  const imageId = options.ociServer.putBlobBytes(
    options.repository,
    configBytes,
  );

  const layerBytes = Buffer.from(
    `synthetic-layer-${options.platform}-${options.versionLabel}`,
    "utf8",
  );
  const layerDigest = options.ociServer.putBlobBytes(
    options.repository,
    layerBytes,
  );

  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: imageId,
        size: configBytes.byteLength,
      },
      layers: [
        {
          mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
          digest: layerDigest,
          size: layerBytes.byteLength,
        },
      ],
    }),
    "utf8",
  );
  const platformManifestDigest = options.ociServer.putManifestBytes({
    repository: options.repository,
    reference: options.tagReference ?? sha256Digest(manifestBytes),
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    bytes: manifestBytes,
  });

  return {
    platform: options.platform,
    expectedNodeArch,
    platformManifestDigest,
    platformManifestByteLength: manifestBytes.byteLength,
    imageId,
    layerDigest,
  };
}

type SyntheticDualBatchFixture = {
  readonly rootDir: string;
  readonly batchDir: string;
  readonly manifest: ReleaseBatchManifest;
  readonly npmServer: ControlledNpmRegistryServer;
  readonly ociServer: ControlledOciRegistryServer;
  readonly composeUrl: string;
  readonly composeServer: { close(): Promise<void> };
  readonly amd64: ReturnType<typeof seedSyntheticPlatformOciManifest>;
  readonly arm64: ReturnType<typeof seedSyntheticPlatformOciManifest>;
  readonly indexDigest: string;
  readonly composePath: string;
  readonly pullCalls: DockerPullPlatformInput[];
  readonly cleanup: () => Promise<void>;
};

async function buildNormalizedSyntheticOciArchive(options: {
  readonly workDir: string;
  readonly batchDir: string;
  readonly platform: HubPlatform;
  readonly productVersion: string;
}): Promise<{
  readonly candidate: HubPlatformCandidate;
  readonly layerDigest: string;
}> {
  const architecture = options.platform === "linux/arm64" ? "arm64" : "amd64";
  const expectedNodeArch = options.platform === "linux/arm64" ? "arm64" : "x64";
  const stage = path.join(options.workDir, `raw-oci-${architecture}`);
  const blobsDir = path.join(stage, "blobs", "sha256");
  await mkdir(blobsDir, { recursive: true });

  const rawLayer = Buffer.from(
    `layer-${architecture}-${options.productVersion}`,
  );
  const compressedLayer = deterministicGzip(rawLayer);
  const layerDigest = sha256Digest(compressedLayer);
  await writeFile(
    path.join(blobsDir, layerDigest.slice("sha256:".length)),
    compressedLayer,
  );

  const configBytes = Buffer.from(
    JSON.stringify({
      architecture,
      os: "linux",
      config: { Labels: EXPECTED_HUB_OCI_LABELS },
      rootfs: { type: "layers", diff_ids: [sha256Digest(rawLayer)] },
    }),
    "utf8",
  );
  const configDigest = sha256Digest(configBytes);
  await writeFile(
    path.join(blobsDir, configDigest.slice("sha256:".length)),
    configBytes,
  );

  const manifestBytes = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_MANIFEST_MEDIA_TYPE,
      config: {
        mediaType: "application/vnd.oci.image.config.v1+json",
        digest: configDigest,
        size: configBytes.byteLength,
      },
      layers: [
        {
          mediaType: "application/vnd.oci.image.layer.v1.tar+gzip",
          digest: layerDigest,
          size: compressedLayer.byteLength,
        },
      ],
    }),
    "utf8",
  );
  const manifestDigest = sha256Digest(manifestBytes);
  await writeFile(
    path.join(blobsDir, manifestDigest.slice("sha256:".length)),
    manifestBytes,
  );
  await writeFile(
    path.join(stage, "oci-layout"),
    JSON.stringify({ imageLayoutVersion: "1.0.0" }),
    "utf8",
  );
  await writeFile(
    path.join(stage, "index.json"),
    JSON.stringify({
      schemaVersion: 2,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      manifests: [
        {
          mediaType: OCI_MANIFEST_MEDIA_TYPE,
          digest: manifestDigest,
          size: manifestBytes.byteLength,
          platform: { os: "linux", architecture },
        },
      ],
    }),
    "utf8",
  );

  const rawTarPath = path.join(stage, "raw.tar");
  await execFileAsync("tar", [
    "--sort=name",
    "--mtime=@0",
    "--owner=0",
    "--group=0",
    "--numeric-owner",
    "-cf",
    rawTarPath,
    "-C",
    stage,
    "oci-layout",
    "index.json",
    "blobs",
  ]);

  const relativeArchivePath = `oci/star-hub-linux-${architecture}.oci.tar`;
  const localTag = `star-hub-candidate:seed-test-${architecture}-${options.productVersion}`;
  const normalized = await normalizeOciArchive({
    rawTarPath,
    outputArchivePath: path.join(options.batchDir, relativeArchivePath),
    platform: options.platform,
    localTag,
    expectedOciLabels: EXPECTED_HUB_OCI_LABELS,
  });
  return {
    candidate: {
      platform: options.platform,
      os: "linux",
      architecture,
      expectedNodeArch,
      relativeArchivePath,
      archiveByteLength: normalized.archiveByteLength,
      archiveSha256: normalized.archiveSha256,
      localTag,
      imageId: normalized.imageId,
      platformManifestDigest: normalized.platformManifestDigest,
      platformManifestByteLength: normalized.platformManifestByteLength,
    },
    layerDigest,
  };
}

async function createSyntheticDualBatchFixture(options?: {
  readonly productVersion?: string | undefined;
  readonly omitArm64FromIndex?: boolean | undefined;
  readonly cliPrintedVersionOverride?: string | undefined;
  readonly breakStarTypes?: boolean | undefined;
  readonly useNormalizedOciArchives?: boolean | undefined;
}): Promise<SyntheticDualBatchFixture> {
  const productVersion = options?.productVersion ?? "0.1.0";
  const rootDir = await mkdtemp(
    path.join(os.tmpdir(), "star-verify-pub-dual-fixture-"),
  );
  const batchDir = path.join(rootDir, "batch");
  const npmDir = path.join(batchDir, "npm", "packages");
  const composeDir = path.join(batchDir, "compose");
  const ociDir = path.join(batchDir, "oci");
  await Promise.all([
    mkdir(npmDir, { recursive: true }),
    mkdir(composeDir, { recursive: true }),
    mkdir(ociDir, { recursive: true }),
  ]);

  const composeSourceBytes = await readFile(
    path.join(REPO_ROOT, "compose.yaml"),
  );
  const composePath = path.join(batchDir, HUB_COMPOSE_RELATIVE_PATH);
  await writeFile(composePath, composeSourceBytes);
  const composeSha256 = sha256Digest(composeSourceBytes);

  const starPkg = await packSyntheticNpmPackage({
    workDir: rootDir,
    name: "@boringparts/star",
    version: productVersion,
    cliPrintedVersion: options?.cliPrintedVersionOverride,
    breakTypes: options?.breakStarTypes,
  });
  const starHubPkg = await packSyntheticNpmPackage({
    workDir: rootDir,
    name: "@boringparts/star-hub",
    version: productVersion,
  });
  const starRelPath = `npm/packages/boringparts-star-${productVersion}.tgz`;
  const starHubRelPath = `npm/packages/boringparts-star-hub-${productVersion}.tgz`;
  await cp(starPkg.tarballPath, path.join(batchDir, starRelPath));
  await cp(starHubPkg.tarballPath, path.join(batchDir, starHubRelPath));

  const npmManifest: NpmCandidatesManifest = {
    schemaVersion: 1,
    gitCommitSha: VALID_COMMIT_SHA,
    productVersion,
    packages: [
      {
        name: "@boringparts/star",
        version: productVersion,
        filename: path.basename(starRelPath),
        relativePath: starRelPath,
        byteLength: starPkg.byteLength,
        integrity: starPkg.sha512Integrity,
        sha256: starPkg.sha256,
      },
      {
        name: "@boringparts/star-hub",
        version: productVersion,
        filename: path.basename(starHubRelPath),
        relativePath: starHubRelPath,
        byteLength: starHubPkg.byteLength,
        integrity: starHubPkg.sha512Integrity,
        sha256: starHubPkg.sha256,
      },
    ],
  };
  await writeJsonAtomic(
    path.join(batchDir, NPM_CANDIDATES_MANIFEST_FILENAME),
    npmManifest,
  );

  const ociServer = await ControlledOciRegistryServer.start({
    defaultVisibility: "public",
  });

  let amd64: ReturnType<typeof seedSyntheticPlatformOciManifest>;
  let arm64: ReturnType<typeof seedSyntheticPlatformOciManifest>;
  let platformSpecs: readonly HubPlatformCandidate[];

  if (options?.useNormalizedOciArchives === true) {
    const builtAmd64 = await buildNormalizedSyntheticOciArchive({
      workDir: rootDir,
      batchDir,
      platform: "linux/amd64",
      productVersion,
    });
    const builtArm64 = await buildNormalizedSyntheticOciArchive({
      workDir: rootDir,
      batchDir,
      platform: "linux/arm64",
      productVersion,
    });
    platformSpecs = [builtAmd64.candidate, builtArm64.candidate];
    amd64 = {
      platform: "linux/amd64",
      expectedNodeArch: "x64",
      platformManifestDigest: builtAmd64.candidate.platformManifestDigest,
      platformManifestByteLength:
        builtAmd64.candidate.platformManifestByteLength,
      imageId: builtAmd64.candidate.imageId,
      layerDigest: builtAmd64.layerDigest,
    };
    arm64 = {
      platform: "linux/arm64",
      expectedNodeArch: "arm64",
      platformManifestDigest: builtArm64.candidate.platformManifestDigest,
      platformManifestByteLength:
        builtArm64.candidate.platformManifestByteLength,
      imageId: builtArm64.candidate.imageId,
      layerDigest: builtArm64.layerDigest,
    };
  } else {
    amd64 = seedSyntheticPlatformOciManifest({
      ociServer,
      repository: "boringparts/star-hub",
      platform: "linux/amd64",
      versionLabel: productVersion,
    });
    arm64 = seedSyntheticPlatformOciManifest({
      ociServer,
      repository: "boringparts/star-hub",
      platform: "linux/arm64",
      versionLabel: productVersion,
    });

    const batchAmd64Archive = path.join(ociDir, "star-hub-linux-amd64.oci.tar");
    const batchArm64Archive = path.join(ociDir, "star-hub-linux-arm64.oci.tar");
    const fakeAmd64ArchiveBytes = Buffer.from(
      `fake-amd64-archive-${productVersion}`,
    );
    const fakeArm64ArchiveBytes = Buffer.from(
      `fake-arm64-archive-${productVersion}`,
    );
    await writeFile(batchAmd64Archive, fakeAmd64ArchiveBytes);
    await writeFile(batchArm64Archive, fakeArm64ArchiveBytes);

    platformSpecs = [
      makeFakeHubPlatformCandidate({
        platform: "linux/amd64",
        localTag: `star-hub-candidate:test-amd64-${productVersion}`,
        imageId: amd64.imageId,
        platformManifestDigest: amd64.platformManifestDigest,
        platformManifestByteLength: amd64.platformManifestByteLength,
        relativeArchivePath: "oci/star-hub-linux-amd64.oci.tar",
        archiveByteLength: fakeAmd64ArchiveBytes.byteLength,
        archiveSha256: sha256Digest(fakeAmd64ArchiveBytes),
      }),
      makeFakeHubPlatformCandidate({
        platform: "linux/arm64",
        localTag: `star-hub-candidate:test-arm64-${productVersion}`,
        imageId: arm64.imageId,
        platformManifestDigest: arm64.platformManifestDigest,
        platformManifestByteLength: arm64.platformManifestByteLength,
        relativeArchivePath: "oci/star-hub-linux-arm64.oci.tar",
        archiveByteLength: fakeArm64ArchiveBytes.byteLength,
        archiveSha256: sha256Digest(fakeArm64ArchiveBytes),
      }),
    ];
  }
  const fullIndex = buildMultiArchOciIndex(platformSpecs);
  let indexDigest: string;
  if (options?.useNormalizedOciArchives !== true) {
    const publishedIndexBytes = options?.omitArm64FromIndex
      ? Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: OCI_INDEX_MEDIA_TYPE,
            manifests: [
              {
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: amd64.platformManifestDigest,
                size: amd64.platformManifestByteLength,
                platform: { os: "linux", architecture: "amd64" },
              },
            ],
          }),
          "utf8",
        )
      : Buffer.from(fullIndex.bytes);

    indexDigest = ociServer.putManifestBytes({
      repository: "boringparts/star-hub",
      reference: productVersion,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      bytes: publishedIndexBytes,
    });
    ociServer.putManifestBytes({
      repository: "boringparts/star-hub",
      reference: "latest",
      mediaType: OCI_INDEX_MEDIA_TYPE,
      bytes: publishedIndexBytes,
    });
  } else {
    indexDigest = fullIndex.digest;
  }

  const hubManifest: HubCandidatesManifest = {
    schemaVersion: 1,
    createdAt: "2026-12-14T12:00:00.000Z",
    gitCommitSha: VALID_COMMIT_SHA,
    productVersion,
    imageRepository: "ghcr.io/boringparts/star-hub",
    servicePackageName: "@star/api",
    platformMode: "dual",
    multiArchIndexDigest: fullIndex.digest,
    multiArchIndexByteLength: fullIndex.byteLength,
    compose: {
      relativePath: HUB_COMPOSE_RELATIVE_PATH,
      sha256: composeSha256,
    },
    platforms: platformSpecs,
  };
  await writeJsonAtomic(
    path.join(batchDir, "hub-candidates.json"),
    hubManifest,
  );

  const hubEvidence: HubRuntimeEvidence = {
    schemaVersion: 1,
    generatedAt: "2026-12-14T12:05:00.000Z",
    productVersion,
    platformMode: "dual",
    composeSha256,
    multiArchIndexDigest: fullIndex.digest,
    multiArchIndexByteLength: fullIndex.byteLength,
    hubRuntimeInstances: [
      {
        instance: "hubA",
        platform: "linux/amd64",
        expectedNodeArch: "x64",
        observedPlatform: "linux",
        observedNodeArch: "x64",
        observedServiceName: "@star/api",
        observedServiceVersion: productVersion,
        expectedImageId: amd64.imageId,
        observedImageId: amd64.imageId,
        platformManifestDigest: amd64.platformManifestDigest,
        localTag: platformSpecs[0]!.localTag,
        verifiedAtStartup: true,
        verifiedAfterRestart: true,
        ingestRestartQueryExportPassed: true,
      },
      {
        instance: "hubB",
        platform: "linux/arm64",
        expectedNodeArch: "arm64",
        observedPlatform: "linux",
        observedNodeArch: "arm64",
        observedServiceName: "@star/api",
        observedServiceVersion: productVersion,
        expectedImageId: arm64.imageId,
        observedImageId: arm64.imageId,
        platformManifestDigest: arm64.platformManifestDigest,
        localTag: platformSpecs[1]!.localTag,
        verifiedAtStartup: true,
        verifiedAfterRestart: true,
        ingestRestartQueryExportPassed: true,
      },
    ],
  };
  await writeJsonAtomic(
    path.join(batchDir, HUB_RUNTIME_EVIDENCE_FILENAME),
    hubEvidence,
  );

  const batchManifest: ReleaseBatchManifest = {
    schemaVersion: 1,
    batchId: `batch-${VALID_COMMIT_SHA.slice(0, 12)}-${productVersion}-1797260000000-01020304`,
    createdAt: "2026-12-14T12:00:00.000Z",
    gitCommitSha: VALID_COMMIT_SHA,
    productVersion,
    workflow: {
      runId: "12345",
      artifactName: "release-batch-7e3cca4add26",
    },
    compose: hubManifest.compose,
    npmPackages: [
      {
        name: "@boringparts/star",
        version: productVersion,
        expectedBin: "star",
        relativePath: starRelPath,
        byteLength: starPkg.byteLength,
        sha512Integrity: starPkg.sha512Integrity,
        sha256: starPkg.sha256,
      },
      {
        name: "@boringparts/star-hub",
        version: productVersion,
        expectedBin: "star-hub",
        relativePath: starHubRelPath,
        byteLength: starHubPkg.byteLength,
        sha512Integrity: starHubPkg.sha512Integrity,
        sha256: starHubPkg.sha256,
      },
    ],
    hub: {
      imageRepository: "ghcr.io/boringparts/star-hub",
      servicePackageName: "@star/api",
      version: productVersion,
      multiArchIndexDigest: fullIndex.digest,
      multiArchIndexByteLength: fullIndex.byteLength,
      platforms: platformSpecs,
    },
    verification: {
      platformMode: "dual",
      gate: "check:full",
      status: "passed",
      conditionalLiveHarnessesExecuted: false,
      verifiedAt: hubEvidence.generatedAt,
      hubRuntimeInstances: hubEvidence.hubRuntimeInstances,
    },
  };
  await writeJsonAtomic(getReleaseBatchManifestPath(batchDir), batchManifest);

  const npmServer = await ControlledNpmRegistryServer.start();
  await npmServer.seedPackageVersion({
    name: "@boringparts/star",
    version: productVersion,
    tarballPath: path.join(batchDir, starRelPath),
    distTags: { latest: productVersion },
  });
  await npmServer.seedPackageVersion({
    name: "@boringparts/star-hub",
    version: productVersion,
    tarballPath: path.join(batchDir, starHubRelPath),
    distTags: { latest: productVersion },
  });

  const composeServer = await startStaticComposeServer(composeSourceBytes);
  const composeUrl = composeServer.url;

  const pullCalls: DockerPullPlatformInput[] = [];

  return {
    rootDir,
    batchDir,
    manifest: batchManifest,
    npmServer,
    ociServer,
    composeUrl,
    composeServer,
    amd64,
    arm64,
    indexDigest,
    composePath,
    pullCalls,
    async cleanup() {
      await Promise.all([
        npmServer.close(),
        ociServer.close(),
        composeServer.close(),
      ]);
      await rm(rootDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    },
  };
}

async function seedControlledOciFromBatch(options: {
  readonly ociServer: ControlledOciRegistryServer;
  readonly repository: string;
  readonly preparedBatch: VerifiedReleaseBatch;
  readonly hostPlatform: HubPlatform;
}): Promise<{ readonly expectedIndexDigest: string }> {
  const { ociServer, repository, preparedBatch, hostPlatform } = options;
  const platformMode = preparedBatch.manifest.verification.platformMode;

  if (platformMode === "dual") {
    for (const candidate of preparedBatch.hubPlatforms) {
      const seededOci = await ociServer.seedFromOciArchive({
        repository,
        archivePath: candidate.archivePath,
      });
      assert.equal(
        seededOci.platformManifestDigest,
        candidate.platformManifestDigest,
      );
      assert.equal(seededOci.configDigest, candidate.imageId);
    }

    const builtIndex = buildMultiArchOciIndex(preparedBatch.hubPlatforms);
    assert.equal(
      builtIndex.digest,
      preparedBatch.manifest.hub.multiArchIndexDigest,
    );
    const versionIndexDigest = ociServer.putManifestBytes({
      repository,
      reference: preparedBatch.manifest.productVersion,
      mediaType: OCI_INDEX_MEDIA_TYPE,
      bytes: builtIndex.bytes,
    });
    const latestIndexDigest = ociServer.putManifestBytes({
      repository,
      reference: "latest",
      mediaType: OCI_INDEX_MEDIA_TYPE,
      bytes: builtIndex.bytes,
    });
    assert.equal(versionIndexDigest, builtIndex.digest);
    assert.equal(latestIndexDigest, builtIndex.digest);
    return { expectedIndexDigest: builtIndex.digest };
  }

  const hostCandidate =
    preparedBatch.hubPlatforms.find(
      (entry) => entry.platform === hostPlatform,
    ) ?? preparedBatch.hubPlatforms[0]!;
  const seededOci = await ociServer.seedFromOciArchive({
    repository,
    archivePath: hostCandidate.archivePath,
    tagReference: preparedBatch.manifest.productVersion,
  });
  await ociServer.seedFromOciArchive({
    repository,
    archivePath: hostCandidate.archivePath,
    tagReference: "latest",
  });
  assert.equal(
    seededOci.platformManifestDigest,
    hostCandidate.platformManifestDigest,
  );
  assert.equal(seededOci.configDigest, hostCandidate.imageId);
  return { expectedIndexDigest: hostCandidate.platformManifestDigest };
}

function makeFakePullRunner(
  pullCalls: DockerPullPlatformInput[],
  imageIdOverrides?: Partial<Record<HubPlatform, string>>,
) {
  return async (input: DockerPullPlatformInput) => {
    pullCalls.push(input);
    const [osName, archName] = input.platform.split("/") as [
      "linux",
      "amd64" | "arm64",
    ];
    return {
      imageRef: `${input.registryHost}/${input.repository}@${input.platformManifestDigest}`,
      pulledImageId:
        imageIdOverrides?.[input.platform] ?? input.expectedImageId,
      os: osName,
      architecture: archName,
    };
  };
}

const makeFastAcceptanceRunner = (): PublicAcceptanceRunner => {
  return async (source) => {
    const composeSha256 = sha256Digest(await readFile(source.composePath));
    const makeCheck = (
      instance: "hubA" | "hubB",
      spec: typeof source.hubA,
    ) => ({
      instance,
      containerId: `fake-container-${instance}`,
      expectedImageId: spec.imageId,
      observedImageId: spec.imageId,
      expectedPlatform: spec.platform,
      expectedNodeArch: spec.expectedNodeArch,
      observedPlatform: "linux",
      observedNodeArch: spec.expectedNodeArch,
      expectedServiceName: "@star/api" as const,
      observedServiceName: "@star/api",
      expectedServiceVersion: source.productVersion,
      observedServiceVersion: source.productVersion,
      platformManifestDigest: spec.platformManifestDigest,
      localTag: spec.imageRef,
      verifiedAt: "2026-12-14T12:09:30.000Z",
    });

    const makeEvidenceRow = (
      instance: "hubA" | "hubB",
      spec: typeof source.hubA,
    ) => ({
      instance,
      platform: spec.platform,
      expectedNodeArch: spec.expectedNodeArch,
      observedPlatform: "linux",
      observedNodeArch: spec.expectedNodeArch,
      observedServiceName: "@star/api",
      observedServiceVersion: source.productVersion,
      expectedImageId: spec.imageId,
      observedImageId: spec.imageId,
      platformManifestDigest: spec.platformManifestDigest,
      localTag: spec.imageRef,
      verifiedAtStartup: true,
      verifiedAfterRestart: true,
      ingestRestartQueryExportPassed: true,
    });

    return {
      sourceKind: "verified-public",
      productVersion: source.productVersion,
      platformMode: source.platformMode,
      composeSha256,
      runtimeEvidence: {
        schemaVersion: 1,
        generatedAt: "2026-12-14T12:10:00.000Z",
        productVersion: source.productVersion,
        platformMode: source.platformMode,
        composeSha256,
        ...(source.multiArchIndexDigest !== undefined
          ? { multiArchIndexDigest: source.multiArchIndexDigest }
          : {}),
        ...(source.multiArchIndexByteLength !== undefined
          ? { multiArchIndexByteLength: source.multiArchIndexByteLength }
          : {}),
        hubRuntimeInstances: [
          makeEvidenceRow("hubA", source.hubA),
          makeEvidenceRow("hubB", source.hubB),
        ],
      },
      hubA: {
        startup: makeCheck("hubA", source.hubA),
        afterRestart: makeCheck("hubA", source.hubA),
        queryExportPassed: true,
      },
      hubB: {
        startup: makeCheck("hubB", source.hubB),
        afterRestart: makeCheck("hubB", source.hubB),
        queryExportPassed: true,
      },
    };
  };
};

void describe("Public consumer release verification (controlled offline drills)", () => {
  void it("isolates child env from maintainer credentials and auth configs", async () => {
    const isolated = await buildZeroCredentialEnv({
      ...process.env,
      NPM_TOKEN: "npm_secret_should_be_stripped",
      NODE_AUTH_TOKEN: "node_auth_should_be_stripped",
      GITHUB_TOKEN: "ghp_should_be_stripped",
      GH_TOKEN: "ghp_cli_should_be_stripped",
      DOCKER_AUTH_CONFIG: '{"auths":{}}',
      npm_config_registry: "https://private.registry.invalid/",
      NPM_CONFIG__AUTH: "dGVzdDp0ZXN0",
      NODE_OPTIONS: "--conditions=source",
    });
    try {
      assert.equal(isolated.env.NPM_TOKEN, undefined);
      assert.equal(isolated.env.NODE_AUTH_TOKEN, undefined);
      assert.equal(isolated.env.GITHUB_TOKEN, undefined);
      assert.equal(isolated.env.GH_TOKEN, undefined);
      assert.equal(isolated.env.DOCKER_AUTH_CONFIG, undefined);
      assert.equal(isolated.env.npm_config_registry, undefined);
      assert.equal(isolated.env.NPM_CONFIG__AUTH, undefined);
      assert.equal(isolated.env.NODE_OPTIONS, undefined);
      assert.notEqual(isolated.npmUserConfigPath, isolated.npmGlobalConfigPath);
      assert.equal(
        isolated.env.NPM_CONFIG_USERCONFIG,
        isolated.npmUserConfigPath,
      );
      assert.equal(
        isolated.env.NPM_CONFIG_GLOBALCONFIG,
        isolated.npmGlobalConfigPath,
      );
      assert.equal(isolated.env.NPM_CONFIG_CACHE, isolated.npmCacheDir);
      assert.equal(isolated.env.DOCKER_CONFIG, isolated.dockerConfigDir);
      assert.equal(isolated.env.HOME, isolated.homeDir);
    } finally {
      await isolated.cleanup();
    }
  });

  void it("isolates acceptance subprocess env and executes @star/e2e#release:joint-acceptance via os.tmpdir() JSON IPC without leaking tokens", async () => {
    const fakeSecret = "super_secret_maintainer_token_98765";
    const isolated = await buildZeroCredentialEnv({
      ...process.env,
      HOME: "/tmp/maintainer-home",
      DOCKER_CONFIG: "/tmp/maintainer-docker-config",
      DOCKER_HOST: "unix:///var/run/docker-custom.sock",
      STAR_TEST_HUB_BIND_HOST: "192.168.65.2",
      NPM_TOKEN: fakeSecret,
      NODE_AUTH_TOKEN: fakeSecret,
      GITHUB_TOKEN: fakeSecret,
      GH_TOKEN: fakeSecret,
      DOCKER_AUTH_CONFIG: '{"auths":{"ghcr.io":{"auth":"dGVzdDp0ZXN0"}}}',
    });

    try {
      const childEnv = buildAcceptanceSubprocessEnv(isolated.env, {
        ...process.env,
        HOME: "/tmp/maintainer-home",
        DOCKER_CONFIG: "/tmp/maintainer-docker-config",
        DOCKER_HOST: "unix:///var/run/docker-custom.sock",
        STAR_TEST_HUB_BIND_HOST: "192.168.65.2",
        NPM_TOKEN: fakeSecret,
        NODE_AUTH_TOKEN: fakeSecret,
        GITHUB_TOKEN: fakeSecret,
        GH_TOKEN: fakeSecret,
        DOCKER_AUTH_CONFIG: '{"auths":{"ghcr.io":{"auth":"dGVzdDp0ZXN0"}}}',
      });

      assert.equal(childEnv.NPM_TOKEN, undefined);
      assert.equal(childEnv.NODE_AUTH_TOKEN, undefined);
      assert.equal(childEnv.GITHUB_TOKEN, undefined);
      assert.equal(childEnv.GH_TOKEN, undefined);
      assert.equal(childEnv.DOCKER_AUTH_CONFIG, undefined);
      assert.equal(childEnv.HOME, isolated.homeDir);
      assert.equal(childEnv.DOCKER_CONFIG, isolated.dockerConfigDir);
      assert.equal(childEnv.DOCKER_HOST, "unix:///var/run/docker-custom.sock");
      assert.equal(childEnv.STAR_TEST_HUB_BIND_HOST, "192.168.65.2");

      const sampleInput: VerifiedPublicAcceptanceInput = {
        productVersion: "0.1.0",
        platformMode: "dual",
        composePath: path.join(REPO_ROOT, "compose.yaml"),
        star: {
          binPath: "/tmp/star/node_modules/.bin/star",
          installDir: "/tmp/star",
          version: "0.1.0",
          sha512Integrity: "sha512-abc=",
        },
        starHub: {
          binPath: "/tmp/star-hub/node_modules/.bin/star-hub",
          installDir: "/tmp/star-hub",
          version: "0.1.0",
          sha512Integrity: "sha512-def=",
        },
        hubA: {
          imageRef: `ghcr.io/boringparts/star-hub@sha256:${"a".repeat(64)}`,
          platform: "linux/amd64",
          expectedNodeArch: "x64",
          imageId: `sha256:${"1".repeat(64)}`,
          platformManifestDigest: `sha256:${"2".repeat(64)}`,
          ingestToken: "ingest-a",
          readToken: "read-a",
        },
        hubB: {
          imageRef: "ghcr.io/boringparts/star-hub:0.1.0",
          platform: "linux/arm64",
          expectedNodeArch: "arm64",
          imageId: `sha256:${"3".repeat(64)}`,
          platformManifestDigest: `sha256:${"4".repeat(64)}`,
          ingestToken: "ingest-b",
          readToken: "read-b",
        },
        multiArchIndexDigest: `sha256:${"5".repeat(64)}`,
        multiArchIndexByteLength: 420,
      };

      const expectedResult = await makeFastAcceptanceRunner()(sampleInput);
      let recordedCommand = "";
      let recordedArgs: readonly string[] = [];
      let recordedCwd = "";
      let recordedEnv: Readonly<Record<string, string>> = {};
      let capturedInputPath = "";
      let capturedOutputPath = "";
      let readBackInput: unknown;
      const diagnostics: string[] = [];

      const actualResult = await defaultPublicAcceptanceRunner(sampleInput, {
        env: childEnv,
        onDiagnostic: (msg) => {
          diagnostics.push(msg);
        },
        execCommand: async (command, args, opts) => {
          recordedCommand = command;
          recordedArgs = args;
          recordedCwd = opts.cwd;
          recordedEnv = opts.env;
          const inIdx = args.indexOf("--input");
          const outIdx = args.indexOf("--output");
          assert.ok(inIdx >= 0 && outIdx >= 0);
          capturedInputPath = args[inIdx + 1]!;
          capturedOutputPath = args[outIdx + 1]!;
          assert.ok(
            capturedInputPath.startsWith(os.tmpdir()),
            `Expected input JSON path in os.tmpdir(), got ${capturedInputPath}`,
          );
          assert.ok(
            capturedOutputPath.startsWith(os.tmpdir()),
            `Expected output JSON path in os.tmpdir(), got ${capturedOutputPath}`,
          );
          readBackInput = JSON.parse(
            await readFile(capturedInputPath, "utf8"),
          ) as unknown;
          await writeJsonAtomic(capturedOutputPath, expectedResult);
          return {
            exitCode: 0,
            stdout: "=== HUB PUBLIC RUNTIME VERIFICATION (dual) ===\n",
            stderr: "",
          };
        },
      });

      assert.equal(recordedCommand, "pnpm");
      assert.deepStrictEqual(recordedArgs.slice(0, 6), [
        "--filter",
        "@star/e2e",
        "--silent",
        "run",
        "release:joint-acceptance",
        "--",
      ]);
      assert.equal(recordedCwd, REPO_ROOT);
      assert.equal(recordedEnv.NPM_TOKEN, undefined);
      assert.equal(recordedEnv.GITHUB_TOKEN, undefined);
      assert.equal(recordedEnv.DOCKER_CONFIG, isolated.dockerConfigDir);
      assert.equal(recordedEnv.HOME, isolated.homeDir);
      assert.deepStrictEqual(readBackInput, sampleInput);
      assert.deepStrictEqual(actualResult, expectedResult);
      assert.ok(
        diagnostics.some((line) =>
          line.includes("HUB PUBLIC RUNTIME VERIFICATION"),
        ),
      );
      assert.equal(existsSync(path.dirname(capturedInputPath)), false);

      let failedInputDir = "";
      await expectPublicError(
        () =>
          defaultPublicAcceptanceRunner(sampleInput, {
            env: childEnv,
            execCommand: async (_command, args) => {
              const inIdx = args.indexOf("--input");
              failedInputDir = path.dirname(args[inIdx + 1]!);
              return {
                exitCode: 1,
                stdout: "",
                stderr: "simulated acceptance subprocess failure",
              };
            },
          }),
        "PUBLIC_ACCEPTANCE_FAILED",
      );
      assert.ok(failedInputDir.length > 0);
      assert.equal(existsSync(failedInputDir), false);
    } finally {
      await isolated.cleanup();
    }
  });

  void it("defaultDockerPullRunner verifies --platform tag Id before digest pin, checks host pulls, and classifies pull failures", async () => {
    const isolatedEnv = {
      HOME: "/tmp/iso-home",
      DOCKER_CONFIG: "/tmp/iso-docker-config",
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };
    const amd64ImageId = `sha256:${"1".repeat(64)}`;
    const amd64ManifestDigest = `sha256:${"2".repeat(64)}`;
    const arm64ImageId = `sha256:${"3".repeat(64)}`;
    const arm64ManifestDigest = `sha256:${"4".repeat(64)}`;

    // 1. usePlatformFlag=true executes exact sequence:
    //    pull --platform <p> <tagRef> -> inspect <tagRef> -> pull --platform <p> <digestRef> -> inspect <digestRef>
    {
      const calls: Array<{
        readonly command: string;
        readonly args: readonly string[];
        readonly env: Readonly<Record<string, string>>;
      }> = [];
      const output = await defaultDockerPullRunner(
        {
          registryHost: "ghcr.io",
          repository: "boringparts/star-hub",
          tag: "0.1.0",
          platform: "linux/arm64",
          platformManifestDigest: arm64ManifestDigest,
          expectedImageId: arm64ImageId,
          usePlatformFlag: true,
          isolatedEnv,
        },
        async (command, args, opts) => {
          calls.push({ command, args, env: opts.env });
          if (args[0] === "image" && args[1] === "inspect") {
            return {
              exitCode: 0,
              stdout: `${arm64ImageId}|linux|arm64\n`,
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "Pulled\n", stderr: "" };
        },
      );

      assert.deepStrictEqual(
        calls.map((c) => `${c.command} ${c.args.join(" ")}`),
        [
          "docker pull --platform linux/arm64 ghcr.io/boringparts/star-hub:0.1.0",
          "docker image inspect --format {{.Id}}|{{.Os}}|{{.Architecture}} ghcr.io/boringparts/star-hub:0.1.0",
          `docker pull --platform linux/arm64 ghcr.io/boringparts/star-hub@${arm64ManifestDigest}`,
          `docker image inspect --format {{.Id}}|{{.Os}}|{{.Architecture}} ghcr.io/boringparts/star-hub@${arm64ManifestDigest}`,
        ],
      );
      for (const call of calls) {
        assert.equal(call.env.DOCKER_CONFIG, isolatedEnv.DOCKER_CONFIG);
      }
      assert.deepStrictEqual(output, {
        imageRef: `ghcr.io/boringparts/star-hub@${arm64ManifestDigest}`,
        pulledImageId: arm64ImageId,
        os: "linux",
        architecture: "arm64",
      });
    }

    // 2. Host default pull (usePlatformFlag=false) executes: pull <tagRef> -> inspect <tagRef>
    {
      const calls: string[] = [];
      const output = await defaultDockerPullRunner(
        {
          registryHost: "ghcr.io",
          repository: "boringparts/star-hub",
          tag: "0.1.0",
          platform: "linux/amd64",
          platformManifestDigest: amd64ManifestDigest,
          expectedImageId: amd64ImageId,
          usePlatformFlag: false,
          isolatedEnv,
        },
        async (command, args) => {
          calls.push(`${command} ${args.join(" ")}`);
          if (args[0] === "image" && args[1] === "inspect") {
            return {
              exitCode: 0,
              stdout: `${amd64ImageId}|linux|amd64\n`,
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      );
      assert.deepStrictEqual(calls, [
        "docker pull ghcr.io/boringparts/star-hub:0.1.0",
        "docker image inspect --format {{.Id}}|{{.Os}}|{{.Architecture}} ghcr.io/boringparts/star-hub:0.1.0",
      ]);
      assert.deepStrictEqual(output, {
        imageRef: "ghcr.io/boringparts/star-hub:0.1.0",
        pulledImageId: amd64ImageId,
        os: "linux",
        architecture: "amd64",
      });
    }

    // 3. tagRef Id drift under usePlatformFlag=true aborts before digestRef pull with PUBLIC_GHCR_DIGEST_MISMATCH.
    {
      const calls: string[] = [];
      const driftedId = `sha256:${"e".repeat(64)}`;
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/arm64",
              platformManifestDigest: arm64ManifestDigest,
              expectedImageId: arm64ImageId,
              usePlatformFlag: true,
              isolatedEnv,
            },
            async (command, args) => {
              calls.push(`${command} ${args.join(" ")}`);
              if (args[0] === "image" && args[1] === "inspect") {
                return {
                  exitCode: 0,
                  stdout: `${driftedId}|linux|arm64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );
      assert.equal(calls.length, 2);
    }

    // 4. digestRef Id drift under usePlatformFlag=true throws PUBLIC_GHCR_DIGEST_MISMATCH.
    {
      let inspectCount = 0;
      const driftedDigestId = `sha256:${"f".repeat(64)}`;
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/arm64",
              platformManifestDigest: arm64ManifestDigest,
              expectedImageId: arm64ImageId,
              usePlatformFlag: true,
              isolatedEnv,
            },
            async (_command, args) => {
              if (args[0] === "image" && args[1] === "inspect") {
                inspectCount += 1;
                return {
                  exitCode: 0,
                  stdout:
                    inspectCount === 1
                      ? `${arm64ImageId}|linux|arm64\n`
                      : `${driftedDigestId}|linux|arm64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );
      assert.equal(inspectCount, 2);

      // 4b. tagRef Os/Architecture mismatch aborts with PUBLIC_GHCR_DIGEST_MISMATCH before digestRef pull.
      const wrongArchCalls: string[] = [];
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/arm64",
              platformManifestDigest: arm64ManifestDigest,
              expectedImageId: arm64ImageId,
              usePlatformFlag: true,
              isolatedEnv,
            },
            async (command, args) => {
              wrongArchCalls.push(`${command} ${args.join(" ")}`);
              if (args[0] === "image" && args[1] === "inspect") {
                return {
                  exitCode: 0,
                  stdout: `${arm64ImageId}|linux|amd64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );
      assert.equal(wrongArchCalls.length, 2);
    }

    // 5. stderr error mapping: unauthorized/denied -> PUBLIC_GHCR_UNAUTHORIZED,
    //    manifest unknown/not found -> PUBLIC_GHCR_MISSING, others -> PUBLIC_GHCR_QUERY_FAILED.
    for (const [stderrMsg, expectedCode] of [
      [
        "Error response from daemon: unauthorized: authentication required",
        "PUBLIC_GHCR_UNAUTHORIZED",
      ],
      [
        "Error response from daemon: denied: requested access to the resource is denied",
        "PUBLIC_GHCR_UNAUTHORIZED",
      ],
      [
        "Error response from daemon: manifest for ghcr.io/boringparts/star-hub:0.1.0 not found: manifest unknown",
        "PUBLIC_GHCR_MISSING",
      ],
      [
        'Error response from daemon: Get "https://ghcr.io/v2/": dial tcp: connection refused',
        "PUBLIC_GHCR_QUERY_FAILED",
      ],
    ] as const) {
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/amd64",
              platformManifestDigest: amd64ManifestDigest,
              expectedImageId: amd64ImageId,
              usePlatformFlag: false,
              isolatedEnv,
            },
            async () => ({
              exitCode: 1,
              stdout: "",
              stderr: stderrMsg,
            }),
          ),
        expectedCode,
      );
    }

    // 6. Docker 29 containerd image store compatibility:
    //    - usePlatformFlag=true accepts multiArchIndexDigest (with empty or matching OS/arch) on tagRef
    //      followed by platformManifestDigest on digestRef, returning canonical expectedImageId.
    //    - usePlatformFlag=false accepts multiArchIndexDigest on tagRef (with matching or empty OS/arch),
    //      returning canonical expectedImageId.
    //    - Rejects multiArchIndexDigest on digestRef and rejects drifted digests or mismatched arch.
    const multiArchIndexDigest = `sha256:${"5".repeat(64)}`;
    {
      let inspectCount = 0;
      const nonHostOutput = await defaultDockerPullRunner(
        {
          registryHost: "ghcr.io",
          repository: "boringparts/star-hub",
          tag: "0.1.0",
          platform: "linux/arm64",
          platformManifestDigest: arm64ManifestDigest,
          expectedImageId: arm64ImageId,
          expectedMultiArchIndexDigest: multiArchIndexDigest,
          usePlatformFlag: true,
          isolatedEnv,
        },
        async (_command, args) => {
          if (args[0] === "image" && args[1] === "inspect") {
            inspectCount += 1;
            return {
              exitCode: 0,
              stdout:
                inspectCount === 1
                  ? `${multiArchIndexDigest}||\n`
                  : `${arm64ManifestDigest}|linux|arm64\n`,
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      );
      assert.equal(inspectCount, 2);
      assert.deepStrictEqual(nonHostOutput, {
        imageRef: `ghcr.io/boringparts/star-hub@${arm64ManifestDigest}`,
        pulledImageId: arm64ImageId,
        os: "linux",
        architecture: "arm64",
      });

      const hostOutput = await defaultDockerPullRunner(
        {
          registryHost: "ghcr.io",
          repository: "boringparts/star-hub",
          tag: "0.1.0",
          platform: "linux/amd64",
          platformManifestDigest: amd64ManifestDigest,
          expectedImageId: amd64ImageId,
          expectedMultiArchIndexDigest: multiArchIndexDigest,
          usePlatformFlag: false,
          isolatedEnv,
        },
        async (_command, args) => {
          if (args[0] === "image" && args[1] === "inspect") {
            return {
              exitCode: 0,
              stdout: `${multiArchIndexDigest}|linux|amd64\n`,
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      );
      assert.deepStrictEqual(hostOutput, {
        imageRef: "ghcr.io/boringparts/star-hub:0.1.0",
        pulledImageId: amd64ImageId,
        os: "linux",
        architecture: "amd64",
      });

      // Reject multiArchIndexDigest when inspecting pinned digestRef.
      let digestInspectCount = 0;
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/arm64",
              platformManifestDigest: arm64ManifestDigest,
              expectedImageId: arm64ImageId,
              expectedMultiArchIndexDigest: multiArchIndexDigest,
              usePlatformFlag: true,
              isolatedEnv,
            },
            async (_command, args) => {
              if (args[0] === "image" && args[1] === "inspect") {
                digestInspectCount += 1;
                return {
                  exitCode: 0,
                  stdout:
                    digestInspectCount === 1
                      ? `${multiArchIndexDigest}|linux|arm64\n`
                      : `${multiArchIndexDigest}|linux|arm64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );
      assert.equal(digestInspectCount, 2);

      // Reject drifted digest on containerd host pull.
      const driftedContainerdDigest = `sha256:${"d".repeat(64)}`;
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/amd64",
              platformManifestDigest: amd64ManifestDigest,
              expectedImageId: amd64ImageId,
              expectedMultiArchIndexDigest: multiArchIndexDigest,
              usePlatformFlag: false,
              isolatedEnv,
            },
            async (_command, args) => {
              if (args[0] === "image" && args[1] === "inspect") {
                return {
                  exitCode: 0,
                  stdout: `${driftedContainerdDigest}|linux|amd64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );

      // Reject mismatched non-empty arch on multi-arch index tagRef.
      await expectPublicError(
        () =>
          defaultDockerPullRunner(
            {
              registryHost: "ghcr.io",
              repository: "boringparts/star-hub",
              tag: "0.1.0",
              platform: "linux/arm64",
              platformManifestDigest: arm64ManifestDigest,
              expectedImageId: arm64ImageId,
              expectedMultiArchIndexDigest: multiArchIndexDigest,
              usePlatformFlag: true,
              isolatedEnv,
            },
            async (_command, args) => {
              if (args[0] === "image" && args[1] === "inspect") {
                return {
                  exitCode: 0,
                  stdout: `${multiArchIndexDigest}|linux|amd64\n`,
                  stderr: "",
                };
              }
              return { exitCode: 0, stdout: "", stderr: "" };
            },
          ),
        "PUBLIC_GHCR_DIGEST_MISMATCH",
      );
    }
  });

  void it("Positive full E2E drill: real packed tarballs + real runtime deps + real dual-Hub Compose containers under zero-credential isolation", async (t) => {
    const preparedDir = resolveReleaseBatchDir();
    const isolatedBatchRoot = await mkdtemp(
      path.join(os.tmpdir(), "star-verify-pub-e2e-batch-"),
    );
    const copiedBatchDir = path.join(isolatedBatchRoot, "batch");
    await mkdir(copiedBatchDir, { recursive: true });
    // Copy only the immutable prepared artifacts to avoid racing with concurrent
    // @star/e2e writes to hub-runtime-evidence.json.tmp-* inside preparedDir.
    for (const entryName of [
      "release-batch.json",
      "npm-candidates.json",
      "hub-candidates.json",
      "compose",
      "npm",
      "oci",
    ] as const) {
      await cp(
        path.join(preparedDir, entryName),
        path.join(copiedBatchDir, entryName),
        { recursive: true },
      );
    }

    // Upgrade copied batch status to "passed" with runtime evidence so public verification accepts it.
    const copiedManifest = await readReleaseBatchManifest(copiedBatchDir);
    const batchPlatformMode = copiedManifest.verification.platformMode;
    const hostPlatform: HubPlatform =
      process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
    const hostCandidateMeta =
      copiedManifest.hub.platforms.find(
        (entry) => entry.platform === hostPlatform,
      ) ?? copiedManifest.hub.platforms[0]!;
    const secondaryCandidateMeta =
      copiedManifest.hub.platforms.find(
        (entry) => entry.platform !== hostCandidateMeta.platform,
      ) ?? hostCandidateMeta;
    const verifiedAt = new Date().toISOString();
    const makeEvidenceFor = (
      instance: "hubA" | "hubB",
      candidate: HubPlatformCandidate,
    ) => ({
      instance,
      platform: candidate.platform,
      expectedNodeArch: candidate.expectedNodeArch,
      observedPlatform: "linux",
      observedNodeArch: candidate.expectedNodeArch,
      observedServiceName: "@star/api",
      observedServiceVersion: copiedManifest.productVersion,
      expectedImageId: candidate.imageId,
      observedImageId: candidate.imageId,
      platformManifestDigest: candidate.platformManifestDigest,
      localTag: candidate.localTag,
      verifiedAtStartup: true,
      verifiedAfterRestart: true,
      ingestRestartQueryExportPassed: true,
    });
    let hubRuntimeInstances;
    if (batchPlatformMode === "dual") {
      const amd64Meta = copiedManifest.hub.platforms.find(
        (entry) => entry.platform === "linux/amd64",
      );
      const arm64Meta = copiedManifest.hub.platforms.find(
        (entry) => entry.platform === "linux/arm64",
      );
      assert.ok(
        amd64Meta !== undefined && arm64Meta !== undefined,
        "Dual-platform batch must include both linux/amd64 and linux/arm64 platforms",
      );
      hubRuntimeInstances = [
        makeEvidenceFor("hubA", amd64Meta),
        makeEvidenceFor("hubB", arm64Meta),
      ];
    } else {
      hubRuntimeInstances = [
        makeEvidenceFor("hubA", hostCandidateMeta),
        makeEvidenceFor("hubB", secondaryCandidateMeta),
      ];
    }
    await writeJsonAtomic(
      path.join(copiedBatchDir, HUB_RUNTIME_EVIDENCE_FILENAME),
      {
        schemaVersion: 1,
        generatedAt: verifiedAt,
        platformMode: batchPlatformMode,
        productVersion: copiedManifest.productVersion,
        composeSha256: copiedManifest.compose.sha256,
        ...(copiedManifest.hub.multiArchIndexDigest !== undefined
          ? { multiArchIndexDigest: copiedManifest.hub.multiArchIndexDigest }
          : {}),
        ...(copiedManifest.hub.multiArchIndexByteLength !== undefined
          ? {
              multiArchIndexByteLength:
                copiedManifest.hub.multiArchIndexByteLength,
            }
          : {}),
        hubRuntimeInstances,
      } satisfies HubRuntimeEvidence,
    );
    const passedManifest: ReleaseBatchManifest = {
      ...copiedManifest,
      verification: {
        ...copiedManifest.verification,
        status: "passed",
        verifiedAt,
        hubRuntimeInstances,
      },
    };
    await writeJsonAtomic(
      getReleaseBatchManifestPath(copiedBatchDir),
      passedManifest,
    );

    const preparedBatch = await verifyDownloadedReleaseBatch({
      batchDir: copiedBatchDir,
      expectedPlatformMode: batchPlatformMode,
      allowZeroVersion: true,
      inspectOciArchiveContents: async () => undefined,
    });
    const hostCandidate =
      preparedBatch.hubPlatforms.find(
        (entry) => entry.platform === hostPlatform,
      ) ?? preparedBatch.hubPlatforms[0]!;

    const npmServer = await ControlledNpmRegistryServer.start();
    const ociServer = await ControlledOciRegistryServer.start({
      defaultVisibility: "public",
    });
    const composeBytes = await readFile(preparedBatch.composePath);
    const composeServer = await startStaticComposeServer(composeBytes);
    const composeUrl = composeServer.url;

    try {
      const tarballPaths = preparedBatch.npmPackages.map((p) => p.tarballPath);
      await seedDirectWorkspaceDependencies({ npmServer, tarballPaths });

      for (const pkg of preparedBatch.npmPackages) {
        await npmServer.seedPackageVersion({
          name: pkg.name,
          version: pkg.version,
          tarballPath: pkg.tarballPath,
          distTags: { latest: pkg.version },
        });
      }

      const { expectedIndexDigest } = await seedControlledOciFromBatch({
        ociServer,
        repository: "boringparts/star-hub",
        preparedBatch,
        hostPlatform,
      });

      const registryHost = new URL(ociServer.url).host;
      const taggedRefsByPlatform = new Map<HubPlatform, string>();

      const fakeSecret = "super_secret_maintainer_token_12345";
      const poisonedHomeDir = path.join(isolatedBatchRoot, "poisoned-home");
      const poisonedDockerConfigDir = path.join(
        isolatedBatchRoot,
        "poisoned-docker-config",
      );
      await Promise.all([
        mkdir(path.join(poisonedHomeDir, ".docker"), { recursive: true }),
        mkdir(poisonedDockerConfigDir, { recursive: true }),
      ]);
      await Promise.all([
        writeFile(
          path.join(poisonedHomeDir, ".npmrc"),
          `//127.0.0.1/:_authToken=${fakeSecret}\n`,
          "utf8",
        ),
        writeFile(
          path.join(poisonedHomeDir, ".docker", "config.json"),
          "{invalid-json",
          "utf8",
        ),
        writeFile(
          path.join(poisonedDockerConfigDir, "config.json"),
          "{invalid-json",
          "utf8",
        ),
      ]);
      const receiptPath = path.join(
        isolatedBatchRoot,
        "public-verification-receipt.json",
      );
      const diagnostics: string[] = [];

      try {
        for (const candidate of preparedBatch.hubPlatforms) {
          const ref =
            batchPlatformMode === "dual"
              ? `${registryHost}/boringparts/star-hub:test-${candidate.architecture}`
              : `${registryHost}/boringparts/star-hub:${preparedBatch.manifest.productVersion}`;
          await execFileAsync("docker", ["tag", candidate.localTag, ref]);
          taggedRefsByPlatform.set(candidate.platform, ref);
        }

        const result = await verifyPublicRelease({
          batchDir: copiedBatchDir,
          receiptPath,
          expectedPlatformMode: batchPlatformMode,
          allowZeroVersion: true,
          npmRegistryUrl: npmServer.url,
          ociRegistryBaseUrl: ociServer.url,
          ociRepository: "boringparts/star-hub",
          composeUrl,
          parentEnv: {
            ...process.env,
            HOME: poisonedHomeDir,
            DOCKER_CONFIG: poisonedDockerConfigDir,
            NPM_TOKEN: fakeSecret,
            NODE_AUTH_TOKEN: fakeSecret,
            GITHUB_TOKEN: fakeSecret,
            GH_TOKEN: fakeSecret,
            DOCKER_AUTH_CONFIG: `{"auths":{"ghcr.io":{"auth":"${fakeSecret}"}}}`,
          },
          dockerPullRunner: async (pullInput) => {
            assert.equal(pullInput.isolatedEnv.NPM_TOKEN, undefined);
            assert.equal(pullInput.isolatedEnv.GITHUB_TOKEN, undefined);
            assert.notEqual(pullInput.isolatedEnv.HOME, poisonedHomeDir);
            assert.notEqual(
              pullInput.isolatedEnv.DOCKER_CONFIG,
              poisonedDockerConfigDir,
            );
            assert.equal(
              pullInput.usePlatformFlag,
              pullInput.platform !== hostPlatform,
            );
            const platformCandidate = preparedBatch.hubPlatforms.find(
              (entry) => entry.platform === pullInput.platform,
            );
            assert.ok(
              platformCandidate !== undefined,
              `Unexpected platform pull request '${pullInput.platform}'`,
            );
            const taggedRefForPlatform = taggedRefsByPlatform.get(
              pullInput.platform,
            );
            assert.ok(
              taggedRefForPlatform !== undefined,
              `Missing temporary Docker tag for '${pullInput.platform}'`,
            );
            return {
              imageRef: taggedRefForPlatform,
              pulledImageId: platformCandidate.imageId,
              os: platformCandidate.os,
              architecture: platformCandidate.architecture,
            };
          },
          onDiagnostic: (msg) => {
            diagnostics.push(msg);
            t.diagnostic(msg);
          },
        });

        assert.equal(result.acceptanceResult.sourceKind, "verified-public");
        assert.equal(result.acceptanceResult.hubA.queryExportPassed, true);
        assert.equal(result.acceptanceResult.hubB.queryExportPassed, true);
        assert.ok(
          diagnostics.some((line) =>
            line.includes("HUB PUBLIC RUNTIME VERIFICATION"),
          ),
          "Expected default @star/e2e subprocess acceptance runner to execute and emit runtime verification banner",
        );

        const rawReceipt = await readFile(receiptPath, "utf8");
        assert.equal(rawReceipt.includes(fakeSecret), false);
        const parsedReceiptRaw: unknown = JSON.parse(rawReceipt);
        assert.deepStrictEqual(parsedReceiptRaw, result.receipt);
        const parsedReceipt = result.receipt;
        assert.equal(parsedReceipt.batchId, passedManifest.batchId);
        assert.equal(
          parsedReceipt.productVersion,
          passedManifest.productVersion,
        );
        assert.equal(parsedReceipt.platformMode, batchPlatformMode);
        assert.equal(parsedReceipt.npmPackages.length, 2);
        assert.equal(
          parsedReceipt.oci.platforms.length,
          preparedBatch.hubPlatforms.length,
        );
        assert.equal(
          parsedReceipt.oci.indexDigest,
          preparedBatch.manifest.hub.multiArchIndexDigest ??
            hostCandidate.platformManifestDigest,
        );
        assert.equal(parsedReceipt.oci.indexDigest, expectedIndexDigest);
        assert.equal(
          parsedReceipt.oci.latestMatchedVersion,
          passedManifest.productVersion,
        );

        // Prove every HTTP request sent to npm/OCI never carried maintainer auth headers.
        assert.ok(npmServer.requests.length > 0);
        for (const req of npmServer.requests) {
          assert.equal(req.authorizationPresent, false);
          assert.equal(JSON.stringify(req.headers).includes(fakeSecret), false);
        }
        assert.ok(ociServer.requests.length > 0);
        for (const req of ociServer.requests) {
          assert.notEqual(req.authScheme, "basic");
          assert.equal(JSON.stringify(req.headers).includes(fakeSecret), false);
        }
      } finally {
        await Promise.all(
          [...taggedRefsByPlatform.values()].map((ref) =>
            execFileAsync("docker", ["rmi", "-f", ref]).catch(() => undefined),
          ),
        );
      }
    } finally {
      await Promise.all([
        npmServer.close(),
        ociServer.close(),
        composeServer.close(),
      ]);
      await rm(isolatedBatchRoot, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  });

  void it("seeds dual-platform .oci.tar archives and multi-arch OCI index deterministically for verifyPublicRelease", async () => {
    const fixture = await createSyntheticDualBatchFixture({
      useNormalizedOciArchives: true,
    });
    try {
      const preparedBatch = await verifyDownloadedReleaseBatch({
        batchDir: fixture.batchDir,
        expectedPlatformMode: "dual",
      });
      const hostPlatform: HubPlatform =
        process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
      const { expectedIndexDigest } = await seedControlledOciFromBatch({
        ociServer: fixture.ociServer,
        repository: "boringparts/star-hub",
        preparedBatch,
        hostPlatform,
      });
      assert.equal(expectedIndexDigest, fixture.indexDigest);

      const result = await verifyPublicRelease({
        batchDir: fixture.batchDir,
        expectedPlatformMode: "dual",
        npmRegistryUrl: fixture.npmServer.url,
        ociRegistryBaseUrl: fixture.ociServer.url,
        dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
        acceptanceRunner: makeFastAcceptanceRunner(),
      });

      assert.equal(result.receipt.platformMode, "dual");
      assert.equal(result.receipt.oci.indexDigest, fixture.indexDigest);
      assert.equal(result.receipt.oci.platforms.length, 2);
      assert.equal(fixture.pullCalls.length, 2);
      const hostPull = fixture.pullCalls.find(
        (call) => call.platform === hostPlatform,
      );
      const foreignPull = fixture.pullCalls.find(
        (call) => call.platform !== hostPlatform,
      );
      assert.equal(hostPull?.usePlatformFlag, false);
      assert.equal(foreignPull?.usePlatformFlag, true);
    } finally {
      await fixture.cleanup();
    }
  });

  void it("allows backport verification (0.1.0) when remote npm dist-tags.latest and GHCR :latest validly point to newer formal release 0.2.0", async () => {
    const fixture = await createSyntheticDualBatchFixture({
      productVersion: "0.1.0",
    });
    try {
      const star020 = await packSyntheticNpmPackage({
        workDir: fixture.rootDir,
        name: "@boringparts/star",
        version: "0.2.0",
      });
      const starHub020 = await packSyntheticNpmPackage({
        workDir: fixture.rootDir,
        name: "@boringparts/star-hub",
        version: "0.2.0",
      });
      await fixture.npmServer.seedPackageVersion({
        name: "@boringparts/star",
        version: "0.2.0",
        tarballPath: star020.tarballPath,
        distTags: { latest: "0.2.0" },
      });
      await fixture.npmServer.seedPackageVersion({
        name: "@boringparts/star-hub",
        version: "0.2.0",
        tarballPath: starHub020.tarballPath,
        distTags: { latest: "0.2.0" },
      });
      fixture.npmServer.setDistTag("@boringparts/star", "release-0.1", "0.1.0");
      fixture.npmServer.setDistTag(
        "@boringparts/star-hub",
        "release-0.1",
        "0.1.0",
      );

      const amd64_020 = seedSyntheticPlatformOciManifest({
        ociServer: fixture.ociServer,
        repository: "boringparts/star-hub",
        platform: "linux/amd64",
        versionLabel: "0.2.0",
      });
      const arm64_020 = seedSyntheticPlatformOciManifest({
        ociServer: fixture.ociServer,
        repository: "boringparts/star-hub",
        platform: "linux/arm64",
        versionLabel: "0.2.0",
      });
      const index020 = buildMultiArchOciIndex([
        makeFakeHubPlatformCandidate({
          platform: "linux/amd64",
          localTag: "star-hub-candidate:0.2.0-amd64",
          imageId: amd64_020.imageId,
          platformManifestDigest: amd64_020.platformManifestDigest,
          platformManifestByteLength: amd64_020.platformManifestByteLength,
          relativeArchivePath: "oci/amd64.tar",
          archiveByteLength: 10,
          archiveSha256: "sha256:" + "a".repeat(64),
        }),
        makeFakeHubPlatformCandidate({
          platform: "linux/arm64",
          localTag: "star-hub-candidate:0.2.0-arm64",
          imageId: arm64_020.imageId,
          platformManifestDigest: arm64_020.platformManifestDigest,
          platformManifestByteLength: arm64_020.platformManifestByteLength,
          relativeArchivePath: "oci/arm64.tar",
          archiveByteLength: 10,
          archiveSha256: "sha256:" + "b".repeat(64),
        }),
      ]);
      const index020Digest = fixture.ociServer.putManifestBytes({
        repository: "boringparts/star-hub",
        reference: "0.2.0",
        mediaType: OCI_INDEX_MEDIA_TYPE,
        bytes: Buffer.from(index020.bytes),
      });
      fixture.ociServer.putManifestBytes({
        repository: "boringparts/star-hub",
        reference: "latest",
        mediaType: OCI_INDEX_MEDIA_TYPE,
        bytes: Buffer.from(index020.bytes),
      });

      const result = await verifyPublicRelease({
        batchDir: fixture.batchDir,
        expectedPlatformMode: "dual",
        npmRegistryUrl: fixture.npmServer.url,
        ociRegistryBaseUrl: fixture.ociServer.url,
        composeUrl: fixture.composeUrl,
        dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
        acceptanceRunner: makeFastAcceptanceRunner(),
      });

      assert.equal(result.receipt.productVersion, "0.1.0");
      assert.equal(result.receipt.oci.latestMatchedVersion, "0.2.0");
      assert.equal(result.receipt.oci.latestDigest, index020Digest);
      for (const pkg of result.receipt.npmPackages) {
        assert.equal(pkg.latestDistTag, "0.2.0");
      }
      // Dual-platform pull pulls non-host platform with --platform first, then host platform without --platform.
      assert.equal(fixture.pullCalls.length, 2);
      const nonHostCall = fixture.pullCalls[0]!;
      const hostCall = fixture.pullCalls[1]!;
      const expectedHostPlatform: HubPlatform =
        process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
      assert.notEqual(nonHostCall.platform, expectedHostPlatform);
      assert.equal(nonHostCall.usePlatformFlag, true);
      assert.equal(
        nonHostCall.expectedMultiArchIndexDigest,
        fixture.indexDigest,
      );
      assert.equal(hostCall.platform, expectedHostPlatform);
      assert.equal(hostCall.usePlatformFlag, false);
      assert.equal(hostCall.expectedMultiArchIndexDigest, fixture.indexDigest);

      // Even if a higher 0.3.0 version also exists, latest pointing to verified 0.2.0 (> 0.1.0) remains valid.
      const star030 = await packSyntheticNpmPackage({
        workDir: fixture.rootDir,
        name: "@boringparts/star",
        version: "0.3.0",
      });
      const starHub030 = await packSyntheticNpmPackage({
        workDir: fixture.rootDir,
        name: "@boringparts/star-hub",
        version: "0.3.0",
      });
      await fixture.npmServer.seedPackageVersion({
        name: "@boringparts/star",
        version: "0.3.0",
        tarballPath: star030.tarballPath,
      });
      await fixture.npmServer.seedPackageVersion({
        name: "@boringparts/star-hub",
        version: "0.3.0",
        tarballPath: starHub030.tarballPath,
      });
      fixture.npmServer.setDistTag("@boringparts/star", "latest", "0.2.0");
      fixture.npmServer.setDistTag("@boringparts/star-hub", "latest", "0.2.0");

      const amd64_030 = seedSyntheticPlatformOciManifest({
        ociServer: fixture.ociServer,
        repository: "boringparts/star-hub",
        platform: "linux/amd64",
        versionLabel: "0.3.0",
      });
      const arm64_030 = seedSyntheticPlatformOciManifest({
        ociServer: fixture.ociServer,
        repository: "boringparts/star-hub",
        platform: "linux/arm64",
        versionLabel: "0.3.0",
      });
      const index030 = buildMultiArchOciIndex([
        makeFakeHubPlatformCandidate({
          platform: "linux/amd64",
          localTag: "star-hub-candidate:0.3.0-amd64",
          imageId: amd64_030.imageId,
          platformManifestDigest: amd64_030.platformManifestDigest,
          platformManifestByteLength: amd64_030.platformManifestByteLength,
          relativeArchivePath: "oci/amd64-030.tar",
          archiveByteLength: 10,
          archiveSha256: "sha256:" + "c".repeat(64),
        }),
        makeFakeHubPlatformCandidate({
          platform: "linux/arm64",
          localTag: "star-hub-candidate:0.3.0-arm64",
          imageId: arm64_030.imageId,
          platformManifestDigest: arm64_030.platformManifestDigest,
          platformManifestByteLength: arm64_030.platformManifestByteLength,
          relativeArchivePath: "oci/arm64-030.tar",
          archiveByteLength: 10,
          archiveSha256: "sha256:" + "d".repeat(64),
        }),
      ]);
      fixture.ociServer.putManifestBytes({
        repository: "boringparts/star-hub",
        reference: "0.3.0",
        mediaType: OCI_INDEX_MEDIA_TYPE,
        bytes: Buffer.from(index030.bytes),
      });

      const backportWithNewerUnpointed = await verifyPublicRelease({
        batchDir: fixture.batchDir,
        expectedPlatformMode: "dual",
        npmRegistryUrl: fixture.npmServer.url,
        ociRegistryBaseUrl: fixture.ociServer.url,
        composeUrl: fixture.composeUrl,
        dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
        acceptanceRunner: makeFastAcceptanceRunner(),
      });
      assert.equal(
        backportWithNewerUnpointed.receipt.oci.latestMatchedVersion,
        "0.2.0",
      );
      assert.equal(
        backportWithNewerUnpointed.receipt.oci.latestDigest,
        index020Digest,
      );
      for (const pkg of backportWithNewerUnpointed.receipt.npmPackages) {
        assert.equal(pkg.latestDistTag, "0.2.0");
      }

      // Regression to productVersion (latest === 0.1.0) while higher 0.2.0/0.3.0 exist MUST fail.
      fixture.npmServer.setDistTag("@boringparts/star", "latest", "0.1.0");
      await expectPublicError(
        () =>
          verifyPublicRelease({
            batchDir: fixture.batchDir,
            expectedPlatformMode: "dual",
            npmRegistryUrl: fixture.npmServer.url,
            ociRegistryBaseUrl: fixture.ociServer.url,
            composeUrl: fixture.composeUrl,
            dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
            acceptanceRunner: makeFastAcceptanceRunner(),
          }),
        "PUBLIC_NPM_LATEST_INVALID",
      );
      fixture.npmServer.setDistTag("@boringparts/star", "latest", "0.2.0");

      // GHCR :latest pointing to backport 0.1.0 while higher 0.2.0/0.3.0 exist MUST fail.
      const index010Resp = fixture.ociServer.getStoredManifest(
        "boringparts/star-hub",
        "0.1.0",
      );
      assert.ok(index010Resp !== undefined);
      fixture.ociServer.putManifestBytes({
        repository: "boringparts/star-hub",
        reference: "latest",
        mediaType: OCI_INDEX_MEDIA_TYPE,
        bytes: Buffer.from(index010Resp.bytes),
      });
      await expectPublicError(
        () =>
          verifyPublicRelease({
            batchDir: fixture.batchDir,
            expectedPlatformMode: "dual",
            npmRegistryUrl: fixture.npmServer.url,
            ociRegistryBaseUrl: fixture.ociServer.url,
            composeUrl: fixture.composeUrl,
            dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
            acceptanceRunner: makeFastAcceptanceRunner(),
          }),
        "PUBLIC_GHCR_LATEST_INVALID",
      );
    } finally {
      await fixture.cleanup();
    }
  });

  void it("supports symmetric recovery when local .tgz and .oci.tar archives are absent while remote digests and compose match", async () => {
    const fixture = await createSyntheticDualBatchFixture({
      productVersion: "0.1.0",
    });
    try {
      await rm(path.join(fixture.batchDir, "npm"), {
        recursive: true,
        force: true,
      });
      await rm(path.join(fixture.batchDir, "oci"), {
        recursive: true,
        force: true,
      });

      const result = await verifyPublicRelease({
        batchDir: fixture.batchDir,
        expectedPlatformMode: "dual",
        npmRegistryUrl: fixture.npmServer.url,
        ociRegistryBaseUrl: fixture.ociServer.url,
        composeUrl: fixture.composeUrl,
        dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
        acceptanceRunner: makeFastAcceptanceRunner(),
      });
      assert.equal(result.receipt.productVersion, "0.1.0");
      assert.equal(result.receipt.npmPackages.length, 2);
      assert.equal(result.receipt.oci.platforms.length, 2);

      // Tampering a local .tgz when present still fails integrity verification before remote checks.
      const firstPkgPath = path.join(
        fixture.batchDir,
        fixture.manifest.npmPackages[0]!.relativePath,
      );
      await mkdir(path.dirname(firstPkgPath), { recursive: true });
      await writeFile(firstPkgPath, "tampered-tgz", "utf8");
      await assert.rejects(
        () =>
          verifyPublicRelease({
            batchDir: fixture.batchDir,
            expectedPlatformMode: "dual",
            npmRegistryUrl: fixture.npmServer.url,
            ociRegistryBaseUrl: fixture.ociServer.url,
            composeUrl: fixture.composeUrl,
            dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
            acceptanceRunner: makeFastAcceptanceRunner(),
          }),
        (err: unknown) =>
          err instanceof Error &&
          err.message.includes("BATCH_ARTIFACT_INTEGRITY_MISMATCH"),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  void it("blocks all negative npm, GHCR, compose, and acceptance anomalies without writing receipt", async () => {
    // 1. npm package 404 (PUBLIC_NPM_MISSING) and leaves no stale receipt.
    {
      const fixture = await createSyntheticDualBatchFixture();
      const receiptPath = path.join(
        fixture.batchDir,
        "public-verification-receipt.json",
      );
      await writeFile(receiptPath, '{"stale":true}\n', "utf8");
      try {
        fixture.npmServer.deletePackage("@boringparts/star-hub");
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              receiptPath,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_MISSING",
        );
        assert.equal(existsSync(receiptPath), false);
      } finally {
        await fixture.cleanup();
      }
    }

    // 2. npm 500 & timeout (PUBLIC_NPM_QUERY_FAILED).
    {
      const fixture = await createSyntheticDualBatchFixture();
      try {
        fixture.npmServer.addFault({
          method: "GET",
          pathExact: `/${encodeURIComponent("@boringparts/star-hub")}`,
          statusCode: 503,
          remainingHits: 1,
        });
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_QUERY_FAILED",
        );

        fixture.npmServer.clearFaults();
        fixture.npmServer.addFault({
          method: "GET",
          pathExact: `/${encodeURIComponent("@boringparts/star")}`,
          delayMs: 300,
          remainingHits: 1,
        });
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              timeoutMs: 60,
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_QUERY_FAILED",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 3. npm tarball integrity tampered (PUBLIC_NPM_INTEGRITY_MISMATCH).
    {
      const fixture = await createSyntheticDualBatchFixture();
      try {
        await fixture.npmServer.seedPackageVersion({
          name: "@boringparts/star",
          version: "0.1.0",
          tarballBytes: Buffer.from("tampered-tarball-content"),
          distTags: { latest: "0.1.0" },
        });
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_INTEGRITY_MISMATCH",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 4. npm dist-tags.latest regression and prerelease (PUBLIC_NPM_LATEST_INVALID).
    {
      const fixture = await createSyntheticDualBatchFixture();
      try {
        const oldPkg = await packSyntheticNpmPackage({
          workDir: fixture.rootDir,
          name: "@boringparts/star",
          version: "0.0.9",
        });
        await fixture.npmServer.seedPackageVersion({
          name: "@boringparts/star",
          version: "0.0.9",
          tarballPath: oldPkg.tarballPath,
        });
        fixture.npmServer.setDistTag("@boringparts/star", "latest", "0.0.9");
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_LATEST_INVALID",
        );

        const rcPkg = await packSyntheticNpmPackage({
          workDir: fixture.rootDir,
          name: "@boringparts/star",
          version: "0.1.0-rc.1",
        });
        await fixture.npmServer.seedPackageVersion({
          name: "@boringparts/star",
          version: "0.1.0-rc.1",
          tarballPath: rcPkg.tarballPath,
        });
        fixture.npmServer.setDistTag(
          "@boringparts/star",
          "latest",
          "0.1.0-rc.1",
        );
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_LATEST_INVALID",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 5. CLI --version mismatch & leaked internal types fail standalone install/tsc (PUBLIC_NPM_INSTALL_FAILED).
    {
      const fixtureWrongVersion = await createSyntheticDualBatchFixture({
        cliPrintedVersionOverride: "9.9.9",
      });
      try {
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixtureWrongVersion.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixtureWrongVersion.npmServer.url,
              ociRegistryBaseUrl: fixtureWrongVersion.ociServer.url,
              dockerPullRunner: makeFakePullRunner(
                fixtureWrongVersion.pullCalls,
              ),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_INSTALL_FAILED",
        );
      } finally {
        await fixtureWrongVersion.cleanup();
      }

      const fixtureBadTypes = await createSyntheticDualBatchFixture({
        breakStarTypes: true,
      });
      try {
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixtureBadTypes.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixtureBadTypes.npmServer.url,
              ociRegistryBaseUrl: fixtureBadTypes.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixtureBadTypes.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_NPM_INSTALL_FAILED",
        );
      } finally {
        await fixtureBadTypes.cleanup();
      }
    }

    // 6. GHCR anonymous 401/403 rejected (PUBLIC_GHCR_UNAUTHORIZED).
    {
      const fixture = await createSyntheticDualBatchFixture();
      try {
        fixture.ociServer.setRepositoryVisibility(
          "boringparts/star-hub",
          "private",
          { privateStatusCode: 401 },
        );
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_UNAUTHORIZED",
        );

        fixture.ociServer.setRepositoryVisibility(
          "boringparts/star-hub",
          "private",
          { privateStatusCode: 403 },
        );
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_UNAUTHORIZED",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 7. GHCR index missing linux/arm64 (PUBLIC_GHCR_PLATFORM_MISSING).
    {
      const fixture = await createSyntheticDualBatchFixture({
        omitArm64FromIndex: true,
      });
      try {
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_PLATFORM_MISSING",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 8. GHCR digest mismatch (tampered descriptor, tampered index, drifted pulled imageId) (PUBLIC_GHCR_DIGEST_MISMATCH).
    {
      const fixture = await createSyntheticDualBatchFixture();
      try {
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls, {
                "linux/arm64": "sha256:" + "f".repeat(64),
              }),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_DIGEST_MISMATCH",
        );

        const wrongIndex = Buffer.from(
          JSON.stringify({
            schemaVersion: 2,
            mediaType: OCI_INDEX_MEDIA_TYPE,
            manifests: [
              {
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: fixture.amd64.platformManifestDigest,
                size: fixture.amd64.platformManifestByteLength,
                platform: { os: "linux", architecture: "amd64" },
              },
              {
                mediaType: OCI_MANIFEST_MEDIA_TYPE,
                digest: "sha256:" + "d".repeat(64),
                size: 123,
                platform: { os: "linux", architecture: "arm64" },
              },
            ],
          }),
          "utf8",
        );
        fixture.ociServer.putManifestBytes({
          repository: "boringparts/star-hub",
          reference: "0.1.0",
          mediaType: OCI_INDEX_MEDIA_TYPE,
          bytes: wrongIndex,
        });
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_DIGEST_MISMATCH",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 9. GHCR :latest regression during newer 0.2.0 existence (PUBLIC_GHCR_LATEST_INVALID).
    {
      const fixture = await createSyntheticDualBatchFixture({
        productVersion: "0.1.0",
      });
      try {
        const amd64_020 = seedSyntheticPlatformOciManifest({
          ociServer: fixture.ociServer,
          repository: "boringparts/star-hub",
          platform: "linux/amd64",
          versionLabel: "0.2.0",
        });
        const arm64_020 = seedSyntheticPlatformOciManifest({
          ociServer: fixture.ociServer,
          repository: "boringparts/star-hub",
          platform: "linux/arm64",
          versionLabel: "0.2.0",
        });
        const index020 = buildMultiArchOciIndex([
          makeFakeHubPlatformCandidate({
            platform: "linux/amd64",
            localTag: "star-hub-candidate:0.2.0-amd64",
            imageId: amd64_020.imageId,
            platformManifestDigest: amd64_020.platformManifestDigest,
            platformManifestByteLength: amd64_020.platformManifestByteLength,
            relativeArchivePath: "oci/amd64.tar",
            archiveByteLength: 10,
            archiveSha256: "sha256:" + "a".repeat(64),
          }),
          makeFakeHubPlatformCandidate({
            platform: "linux/arm64",
            localTag: "star-hub-candidate:0.2.0-arm64",
            imageId: arm64_020.imageId,
            platformManifestDigest: arm64_020.platformManifestDigest,
            platformManifestByteLength: arm64_020.platformManifestByteLength,
            relativeArchivePath: "oci/arm64.tar",
            archiveByteLength: 10,
            archiveSha256: "sha256:" + "b".repeat(64),
          }),
        ]);
        fixture.ociServer.putManifestBytes({
          repository: "boringparts/star-hub",
          reference: "0.2.0",
          mediaType: OCI_INDEX_MEDIA_TYPE,
          bytes: Buffer.from(index020.bytes),
        });
        // Leave :latest wrongly pointing to 0.1.0 while 0.2.0 exists -> blocked.
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_GHCR_LATEST_INVALID",
        );
      } finally {
        await fixture.cleanup();
      }
    }

    // 10. Compose mismatch & acceptance failure block receipt creation.
    {
      const fixture = await createSyntheticDualBatchFixture();
      const badComposeServer = await startStaticComposeServer(
        "services:\n  hub:\n    build: .\n",
      );
      const badComposeUrl = badComposeServer.url;
      try {
        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              composeUrl: badComposeUrl,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: makeFastAcceptanceRunner(),
            }),
          "PUBLIC_COMPOSE_INVALID",
        );

        await expectPublicError(
          () =>
            verifyPublicRelease({
              batchDir: fixture.batchDir,
              expectedPlatformMode: "dual",
              npmRegistryUrl: fixture.npmServer.url,
              ociRegistryBaseUrl: fixture.ociServer.url,
              composeUrl: fixture.composeUrl,
              dockerPullRunner: makeFakePullRunner(fixture.pullCalls),
              acceptanceRunner: () =>
                Promise.reject(new Error("simulated acceptance regression")),
            }),
          "PUBLIC_ACCEPTANCE_FAILED",
        );
        assert.equal(
          existsSync(
            path.join(fixture.batchDir, "public-verification-receipt.json"),
          ),
          false,
        );
      } finally {
        await badComposeServer.close();
        await fixture.cleanup();
      }
    }

    // 11. CLI exit code checks without global output or process.exit side effects.
    {
      let out = "";
      let err = "";
      const badArgsCode = await runVerifyPublicCli(["--unknown-flag"], {
        stdout: new PassThrough().on("data", (c: Buffer) => {
          out += c.toString("utf8");
        }),
        stderr: new PassThrough().on("data", (c: Buffer) => {
          err += c.toString("utf8");
        }),
      });
      assert.equal(badArgsCode, 2);
      assert.equal(out, "");
      assert.ok(err.includes("Unknown argument: --unknown-flag"));

      let forwardedOut = "";
      let forwardedErr = "";
      const forwardedBadArgsCode = await runVerifyPublicCli(
        ["--", "--unknown-flag"],
        {
          stdout: new PassThrough().on("data", (c: Buffer) => {
            forwardedOut += c.toString("utf8");
          }),
          stderr: new PassThrough().on("data", (c: Buffer) => {
            forwardedErr += c.toString("utf8");
          }),
        },
      );
      assert.equal(forwardedBadArgsCode, 2);
      assert.equal(forwardedOut, "");
      assert.ok(forwardedErr.includes("Unknown argument: --unknown-flag"));
      assert.ok(!forwardedErr.includes("Unknown argument: --\n"));

      const fixture = await createSyntheticDualBatchFixture();
      try {
        fixture.npmServer.deletePackage("@boringparts/star");
        for (const cliArgs of [
          [
            "--batch-dir",
            fixture.batchDir,
            "--npm-registry-url",
            fixture.npmServer.url,
            "--oci-registry-url",
            fixture.ociServer.url,
            "--platform-mode",
            "dual",
          ],
          [
            "--",
            "--batch-dir",
            fixture.batchDir,
            "--npm-registry-url",
            fixture.npmServer.url,
            "--oci-registry-url",
            fixture.ociServer.url,
            "--platform-mode",
            "dual",
          ],
        ] as const) {
          let failErr = "";
          const failCode = await runVerifyPublicCli(cliArgs, {
            stdout: new PassThrough(),
            stderr: new PassThrough().on("data", (c: Buffer) => {
              failErr += c.toString("utf8");
            }),
          });
          assert.equal(failCode, 1);
          assert.ok(failErr.includes("[PUBLIC_NPM_MISSING]"));
        }
      } finally {
        await fixture.cleanup();
      }
    }
  });
});
