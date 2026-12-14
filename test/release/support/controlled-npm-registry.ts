import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import http from "node:http";
import { gunzipSync } from "node:zlib";

import { computeSha512Sri } from "@star/tooling-config/npm-candidates";

export type RecordedNpmRegistryRequest = {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly authorizationPresent: boolean;
  readonly timestamp: string;
};

export type NpmRegistryFaultSpec = {
  readonly method?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly pathExact?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly delayMs?: number | undefined;
  readonly remainingHits?: number | undefined;
};

type ExtractedPackageMetadata = {
  readonly bin?: unknown;
  readonly dependencies?: unknown;
  readonly optionalDependencies?: unknown;
  readonly peerDependencies?: unknown;
  readonly peerDependenciesMeta?: unknown;
  readonly engines?: unknown;
  readonly exports?: unknown;
  readonly types?: unknown;
  readonly typings?: unknown;
};

type StoredVersionRecord = {
  readonly version: string;
  readonly tarballBytes: Buffer;
  readonly integrity: string;
  readonly shasum: string;
  readonly metadata: ExtractedPackageMetadata;
};

function extractPackageMetadataFromTarball(
  tgzBytes: Buffer,
): ExtractedPackageMetadata {
  try {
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
        const parsed = JSON.parse(
          tar.subarray(dataStart, dataEnd).toString("utf8"),
        ) as unknown;
        if (!isRecord(parsed)) {
          return {};
        }
        return {
          ...(parsed.bin !== undefined ? { bin: parsed.bin } : {}),
          ...(parsed.dependencies !== undefined
            ? { dependencies: parsed.dependencies }
            : {}),
          ...(parsed.optionalDependencies !== undefined
            ? { optionalDependencies: parsed.optionalDependencies }
            : {}),
          ...(parsed.peerDependencies !== undefined
            ? { peerDependencies: parsed.peerDependencies }
            : {}),
          ...(parsed.peerDependenciesMeta !== undefined
            ? { peerDependenciesMeta: parsed.peerDependenciesMeta }
            : {}),
          ...(parsed.engines !== undefined ? { engines: parsed.engines } : {}),
          ...(parsed.exports !== undefined ? { exports: parsed.exports } : {}),
          ...(parsed.types !== undefined ? { types: parsed.types } : {}),
          ...(parsed.typings !== undefined ? { typings: parsed.typings } : {}),
        };
      }

      const paddedBlocks = Math.ceil(safeSize / 512) * 512;
      offset = dataStart + paddedBlocks;
    }
  } catch {
    // Non-tar/synthetic test payloads cleanly fall back to minimal metadata.
  }
  return {};
}

type StoredPackageState = {
  readonly name: string;
  readonly versions: Map<string, StoredVersionRecord>;
  readonly distTags: Map<string, string>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodePackageRouteSegment(packageName: string): string {
  return encodeURIComponent(packageName);
}

function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.once("error", reject);
    req.once("end", () => resolve(Buffer.concat(chunks)));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
  });
}

/**
 * Local `127.0.0.1:0` HTTP controlled npm registry test server supporting preset
 * packages/versions/dist-tags/tarballs, fault and timeout injection, request
 * logging, and optional npm publish/dist-tag endpoints.
 */
export class ControlledNpmRegistryServer {
  readonly #server: http.Server;
  readonly #packages = new Map<string, StoredPackageState>();
  readonly #requests: RecordedNpmRegistryRequest[] = [];
  readonly #faults: Array<{
    readonly spec: NpmRegistryFaultSpec;
    remaining: number | undefined;
  }> = [];
  #baseUrl = "";

  private constructor(server: http.Server) {
    this.#server = server;
  }

  static async start(): Promise<ControlledNpmRegistryServer> {
    let instance!: ControlledNpmRegistryServer;
    const server = http.createServer((req, res) => {
      void instance.#handleRequest(req, res);
    });
    instance = new ControlledNpmRegistryServer(server);

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("ControlledNpmRegistryServer failed to bind TCP port.");
    }
    instance.#baseUrl = `http://127.0.0.1:${String(address.port)}`;
    return instance;
  }

  get url(): string {
    return this.#baseUrl;
  }

  get requests(): readonly RecordedNpmRegistryRequest[] {
    return this.#requests;
  }

  clearRequests(): void {
    this.#requests.length = 0;
  }

  addFault(spec: NpmRegistryFaultSpec): void {
    this.#faults.push({
      spec,
      remaining: spec.remainingHits,
    });
  }

  clearFaults(): void {
    this.#faults.length = 0;
  }

  async seedPackageVersion(options: {
    readonly name: string;
    readonly version: string;
    readonly tarballPath?: string | undefined;
    readonly tarballBytes?: Uint8Array | undefined;
    readonly integrityOverride?: string | undefined;
    readonly distTags?: Readonly<Record<string, string>> | undefined;
  }): Promise<{ readonly integrity: string; readonly tarballUrl: string }> {
    let bytes: Buffer;
    if (options.tarballBytes !== undefined) {
      bytes = Buffer.from(options.tarballBytes);
    } else if (options.tarballPath !== undefined) {
      bytes = await readFile(options.tarballPath);
    } else {
      throw new Error(
        "seedPackageVersion requires either tarballBytes or tarballPath.",
      );
    }

    const integrity = options.integrityOverride ?? computeSha512Sri(bytes);
    const shasum = createHash("sha1").update(bytes).digest("hex");
    const metadata = extractPackageMetadataFromTarball(bytes);
    const pkg = this.#getOrCreatePackage(options.name);
    pkg.versions.set(options.version, {
      version: options.version,
      tarballBytes: bytes,
      integrity,
      shasum,
      metadata,
    });
    if (options.distTags !== undefined) {
      for (const [tag, ver] of Object.entries(options.distTags)) {
        pkg.distTags.set(tag, ver);
      }
    } else if (!pkg.distTags.has("latest")) {
      pkg.distTags.set("latest", options.version);
    }

    return {
      integrity,
      tarballUrl: this.getTarballUrl(options.name, options.version),
    };
  }

  setDistTag(packageName: string, tag: string, version: string): void {
    const pkg = this.#getOrCreatePackage(packageName);
    pkg.distTags.set(tag, version);
  }

  deletePackage(packageName: string): void {
    this.#packages.delete(packageName);
  }

  getTarballUrl(packageName: string, version: string): string {
    return `${this.#baseUrl}/tarballs/${encodePackageRouteSegment(packageName)}/${encodeURIComponent(version)}.tgz`;
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  #getOrCreatePackage(name: string): StoredPackageState {
    let pkg = this.#packages.get(name);
    if (pkg === undefined) {
      pkg = {
        name,
        versions: new Map(),
        distTags: new Map(),
      };
      this.#packages.set(name, pkg);
    }
    return pkg;
  }

  #matchFault(
    method: string,
    pathname: string,
  ): NpmRegistryFaultSpec | undefined {
    for (let index = 0; index < this.#faults.length; index += 1) {
      const entry = this.#faults[index]!;
      if (entry.remaining !== undefined && entry.remaining <= 0) {
        continue;
      }
      const { spec } = entry;
      if (
        spec.method !== undefined &&
        spec.method.toUpperCase() !== method.toUpperCase()
      ) {
        continue;
      }
      if (spec.pathExact !== undefined && pathname !== spec.pathExact) {
        continue;
      }
      if (
        spec.pathPrefix !== undefined &&
        !pathname.startsWith(spec.pathPrefix)
      ) {
        continue;
      }
      if (entry.remaining !== undefined) {
        entry.remaining -= 1;
        if (entry.remaining <= 0) {
          this.#faults.splice(index, 1);
        }
      }
      return spec;
    }
    return undefined;
  }

  async #handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, this.#baseUrl);
    const pathname = parsedUrl.pathname;

    this.#requests.push({
      method,
      url: rawUrl,
      pathname,
      headers: { ...req.headers },
      authorizationPresent: req.headers.authorization !== undefined,
      timestamp: new Date().toISOString(),
    });

    const fault = this.#matchFault(method, pathname);
    if (fault !== undefined) {
      if (fault.delayMs !== undefined && fault.delayMs > 0) {
        await sleep(fault.delayMs);
        if (res.writableEnded || res.destroyed) {
          return;
        }
      }
      if (fault.statusCode !== undefined) {
        res.writeHead(fault.statusCode, {
          "content-type": "application/json",
          ...fault.headers,
        });
        res.end(
          fault.body ??
            JSON.stringify({
              error: `Injected HTTP ${String(fault.statusCode)} fault`,
            }),
        );
        return;
      }
      if (fault.body !== undefined) {
        res.writeHead(200, {
          "content-type": "application/json",
          ...fault.headers,
        });
        res.end(fault.body);
        return;
      }
    }

    // GET /tarballs/<encodedPkg>/<version>.tgz
    if (method === "GET" && pathname.startsWith("/tarballs/")) {
      const rest = pathname.slice("/tarballs/".length);
      const slashIndex = rest.indexOf("/");
      if (slashIndex > 0) {
        const encodedPkg = rest.slice(0, slashIndex);
        const filename = rest.slice(slashIndex + 1);
        const packageName = decodeURIComponent(encodedPkg);
        const version = decodeURIComponent(filename.replace(/\.tgz$/u, ""));
        const pkg = this.#packages.get(packageName);
        const verRecord = pkg?.versions.get(version);
        if (verRecord !== undefined) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(verRecord.tarballBytes.byteLength),
          });
          res.end(verRecord.tarballBytes);
          return;
        }
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Tarball not found" }));
      return;
    }

    // PUT /-/package/<encodedPkg>/dist-tags/<tag>
    const distTagMatch = /^\/-\/package\/([^/]+)\/dist-tags\/([^/]+)$/u.exec(
      pathname,
    );
    if (method === "PUT" && distTagMatch !== null) {
      const packageName = decodeURIComponent(distTagMatch[1]!);
      const tag = decodeURIComponent(distTagMatch[2]!);
      const bodyBytes = await readRequestBody(req);
      let versionValue: unknown;
      try {
        versionValue = JSON.parse(bodyBytes.toString("utf8")) as unknown;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON dist-tag payload" }));
        return;
      }
      if (typeof versionValue !== "string" || versionValue.length === 0) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Expected version string" }));
        return;
      }
      const pkg = this.#packages.get(packageName);
      if (pkg === undefined || !pkg.versions.has(versionValue)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Package version not found" }));
        return;
      }
      pkg.distTags.set(tag, versionValue);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Package packument route: /<encodedPkg> or /@scope/name
    const rawPackageSegment = pathname.replace(/^\//u, "");
    if (rawPackageSegment.length === 0) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    const packageName = decodeURIComponent(rawPackageSegment);

    if (method === "GET") {
      const pkg = this.#packages.get(packageName);
      if (pkg === undefined || pkg.versions.size === 0) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
        return;
      }

      const distTagsObj: Record<string, string> = {};
      for (const [tag, ver] of pkg.distTags.entries()) {
        distTagsObj[tag] = ver;
      }
      const versionsObj: Record<string, unknown> = {};
      for (const [ver, entry] of pkg.versions.entries()) {
        versionsObj[ver] = {
          name: pkg.name,
          version: entry.version,
          ...entry.metadata,
          dist: {
            integrity: entry.integrity,
            shasum: entry.shasum,
            tarball: this.getTarballUrl(pkg.name, entry.version),
          },
        };
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: pkg.name,
          "dist-tags": distTagsObj,
          versions: versionsObj,
        }),
      );
      return;
    }

    if (method === "PUT") {
      const bodyBytes = await readRequestBody(req);
      let payload: unknown;
      try {
        payload = JSON.parse(bodyBytes.toString("utf8")) as unknown;
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON publish payload" }));
        return;
      }
      if (!isRecord(payload) || !isRecord(payload.versions)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Malformed npm publish payload" }));
        return;
      }
      const attachments = payload["_attachments"];
      if (!isRecord(attachments)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Malformed npm publish payload" }));
        return;
      }

      const pkg = this.#getOrCreatePackage(packageName);
      for (const [ver, verObj] of Object.entries(payload.versions)) {
        if (!isRecord(verObj)) {
          continue;
        }
        const attachmentKey = Object.keys(attachments).find((key) =>
          key.endsWith(`-${ver}.tgz`),
        );
        const attachment =
          attachmentKey !== undefined ? attachments[attachmentKey] : undefined;
        if (!isRecord(attachment) || typeof attachment.data !== "string") {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ error: `Missing tarball attachment for ${ver}` }),
          );
          return;
        }
        const tarballBytes = Buffer.from(attachment.data, "base64");
        const integrity = computeSha512Sri(tarballBytes);
        const shasum = createHash("sha1").update(tarballBytes).digest("hex");
        const metadata = extractPackageMetadataFromTarball(tarballBytes);
        pkg.versions.set(ver, {
          version: ver,
          tarballBytes,
          integrity,
          shasum,
          metadata,
        });
      }

      if (isRecord(payload["dist-tags"])) {
        for (const [tag, ver] of Object.entries(payload["dist-tags"])) {
          if (typeof ver === "string") {
            pkg.distTags.set(tag, ver);
          }
        }
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    res.writeHead(405, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `Method ${method} not allowed` }));
  }
}
