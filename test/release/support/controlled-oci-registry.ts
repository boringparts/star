import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { sha256Digest } from "@star/tooling-config/hub-candidates";

const execFileAsync = promisify(execFile);

export type OciRepositoryVisibility = "public" | "private";

export type RecordedOciRegistryRequest = {
  readonly method: string;
  readonly url: string;
  readonly pathname: string;
  readonly authScheme: "none" | "basic" | "bearer";
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly timestamp: string;
};

export type OciRegistryFaultSpec = {
  readonly method?: string | undefined;
  readonly pathPrefix?: string | undefined;
  readonly pathExact?: string | undefined;
  readonly statusCode?: number | undefined;
  readonly body?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly delayMs?: number | undefined;
  readonly remainingHits?: number | undefined;
};

type StoredManifest = {
  readonly mediaType: string;
  readonly digest: string;
  readonly bytes: Buffer;
};

type RepositoryState = {
  readonly name: string;
  visibility: OciRepositoryVisibility;
  privateStatusCode: 401 | 403;
  readonly blobs: Map<string, Buffer>;
  readonly manifestsByDigest: Map<string, StoredManifest>;
  readonly tags: Map<string, string>;
  readonly uploads: Map<string, { readonly createdAt: number }>;
};

type IssuedToken = {
  readonly repository: string;
  readonly canPull: boolean;
  readonly canPush: boolean;
  readonly anonymous: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
 * Local `127.0.0.1:0` HTTP controlled OCI Distribution v2 registry server
 * supporting Basic-to-Bearer authentication handshakes, per-repository
 * public/private visibility switches, full blob/manifest/index/tags read/write,
 * Link pagination, fault/timeout injection, and request logging.
 */
export class ControlledOciRegistryServer {
  readonly #server: http.Server;
  readonly #repositories = new Map<string, RepositoryState>();
  readonly #tokens = new Map<string, IssuedToken>();
  readonly #requests: RecordedOciRegistryRequest[] = [];
  readonly #faults: Array<{
    readonly spec: OciRegistryFaultSpec;
    remaining: number | undefined;
  }> = [];
  #baseUrl = "";
  #username = "ci-actor";
  #password = "ci-secret-token";
  #defaultVisibility: OciRepositoryVisibility = "private";
  #defaultPrivateStatusCode: 401 | 403 = 401;

  private constructor(server: http.Server) {
    this.#server = server;
  }

  static async start(options?: {
    readonly username?: string | undefined;
    readonly password?: string | undefined;
    readonly defaultVisibility?: OciRepositoryVisibility | undefined;
    readonly defaultPrivateStatusCode?: 401 | 403 | undefined;
  }): Promise<ControlledOciRegistryServer> {
    let instance!: ControlledOciRegistryServer;
    const server = http.createServer((req, res) => {
      void instance.#handleRequest(req, res);
    });
    instance = new ControlledOciRegistryServer(server);
    if (options?.username !== undefined) {
      instance.#username = options.username;
    }
    if (options?.password !== undefined) {
      instance.#password = options.password;
    }
    if (options?.defaultVisibility !== undefined) {
      instance.#defaultVisibility = options.defaultVisibility;
    }
    if (options?.defaultPrivateStatusCode !== undefined) {
      instance.#defaultPrivateStatusCode = options.defaultPrivateStatusCode;
    }

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("ControlledOciRegistryServer failed to bind TCP port.");
    }
    instance.#baseUrl = `http://127.0.0.1:${String(address.port)}`;
    return instance;
  }

  get url(): string {
    return this.#baseUrl;
  }

  get requests(): readonly RecordedOciRegistryRequest[] {
    return this.#requests;
  }

  clearRequests(): void {
    this.#requests.length = 0;
  }

  setCredentials(username: string, password: string): void {
    this.#username = username;
    this.#password = password;
  }

  setRepositoryVisibility(
    repository: string,
    visibility: OciRepositoryVisibility,
    options?: { readonly privateStatusCode?: 401 | 403 | undefined },
  ): void {
    const repo = this.#getOrCreateRepo(repository);
    repo.visibility = visibility;
    if (options?.privateStatusCode !== undefined) {
      repo.privateStatusCode = options.privateStatusCode;
    }
  }

  addFault(spec: OciRegistryFaultSpec): void {
    this.#faults.push({
      spec,
      remaining: spec.remainingHits,
    });
  }

  clearFaults(): void {
    this.#faults.length = 0;
  }

  putBlobBytes(repository: string, bytes: Uint8Array): string {
    const repo = this.#getOrCreateRepo(repository);
    const buf = Buffer.from(bytes);
    const digest = sha256Digest(buf);
    repo.blobs.set(digest, buf);
    return digest;
  }

  putManifestBytes(options: {
    readonly repository: string;
    readonly reference: string;
    readonly mediaType: string;
    readonly bytes: Uint8Array;
  }): string {
    const repo = this.#getOrCreateRepo(options.repository);
    const buf = Buffer.from(options.bytes);
    const digest = sha256Digest(buf);
    repo.manifestsByDigest.set(digest, {
      mediaType: options.mediaType,
      digest,
      bytes: buf,
    });
    if (!options.reference.startsWith("sha256:")) {
      repo.tags.set(options.reference, digest);
    }
    return digest;
  }

  /**
   * Unpacks a normalized `.oci.tar` archive and seeds its config blob, layer blobs,
   * and platform manifest into `repository` for controlled pull/resume drills.
   */
  async seedFromOciArchive(options: {
    readonly repository: string;
    readonly archivePath: string;
    readonly tagReference?: string | undefined;
  }): Promise<{
    readonly platformManifestDigest: string;
    readonly configDigest: string;
    readonly layerDigests: readonly string[];
  }> {
    const extractDir = await mkdtemp(
      path.join(os.tmpdir(), "star-ctrl-oci-seed-"),
    );
    try {
      await execFileAsync("tar", [
        "-xf",
        options.archivePath,
        "-C",
        extractDir,
      ]);
      const indexJson = JSON.parse(
        await readFile(path.join(extractDir, "index.json"), "utf8"),
      ) as unknown;
      if (
        !isRecord(indexJson) ||
        !Array.isArray(indexJson.manifests) ||
        !isRecord(indexJson.manifests[0]) ||
        typeof indexJson.manifests[0].digest !== "string"
      ) {
        throw new Error(`Invalid index.json in ${options.archivePath}`);
      }
      const platformManifestDigest = indexJson.manifests[0].digest;
      const manifestHex = platformManifestDigest.slice("sha256:".length);
      const manifestBytes = await readFile(
        path.join(extractDir, "blobs", "sha256", manifestHex),
      );
      const manifestPayload = JSON.parse(
        manifestBytes.toString("utf8"),
      ) as unknown;
      if (
        !isRecord(manifestPayload) ||
        !isRecord(manifestPayload.config) ||
        typeof manifestPayload.config.digest !== "string" ||
        !Array.isArray(manifestPayload.layers)
      ) {
        throw new Error(`Invalid manifest payload in ${options.archivePath}`);
      }

      const configDigest = manifestPayload.config.digest;
      const configBytes = await readFile(
        path.join(
          extractDir,
          "blobs",
          "sha256",
          configDigest.slice("sha256:".length),
        ),
      );
      this.putBlobBytes(options.repository, configBytes);

      const layerDigests: string[] = [];
      for (const layer of manifestPayload.layers) {
        if (!isRecord(layer) || typeof layer.digest !== "string") {
          continue;
        }
        const layerBytes = await readFile(
          path.join(
            extractDir,
            "blobs",
            "sha256",
            layer.digest.slice("sha256:".length),
          ),
        );
        this.putBlobBytes(options.repository, layerBytes);
        layerDigests.push(layer.digest);
      }

      this.putManifestBytes({
        repository: options.repository,
        reference: options.tagReference ?? platformManifestDigest,
        mediaType:
          typeof manifestPayload.mediaType === "string"
            ? manifestPayload.mediaType
            : "application/vnd.oci.image.manifest.v1+json",
        bytes: manifestBytes,
      });

      return {
        platformManifestDigest,
        configDigest,
        layerDigests,
      };
    } finally {
      await rm(extractDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }

  getStoredBlob(repository: string, digest: string): Buffer | undefined {
    return this.#repositories.get(repository)?.blobs.get(digest);
  }

  getStoredManifest(
    repository: string,
    reference: string,
  ): StoredManifest | undefined {
    const repo = this.#repositories.get(repository);
    if (repo === undefined) {
      return undefined;
    }
    const digest = reference.startsWith("sha256:")
      ? reference
      : repo.tags.get(reference);
    if (digest === undefined) {
      return undefined;
    }
    return repo.manifestsByDigest.get(digest);
  }

  listStoredTags(repository: string): readonly string[] {
    const repo = this.#repositories.get(repository);
    if (repo === undefined) {
      return [];
    }
    return [...repo.tags.keys()].toSorted();
  }

  async close(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
    });
  }

  #getOrCreateRepo(name: string): RepositoryState {
    let repo = this.#repositories.get(name);
    if (repo === undefined) {
      repo = {
        name,
        visibility: this.#defaultVisibility,
        privateStatusCode: this.#defaultPrivateStatusCode,
        blobs: new Map(),
        manifestsByDigest: new Map(),
        tags: new Map(),
        uploads: new Map(),
      };
      this.#repositories.set(name, repo);
    }
    return repo;
  }

  #getExistingRepo(name: string): RepositoryState | undefined {
    return this.#repositories.get(name);
  }

  #matchFault(
    method: string,
    pathname: string,
  ): OciRegistryFaultSpec | undefined {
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

  #detectAuthScheme(req: http.IncomingMessage): "none" | "basic" | "bearer" {
    const auth = req.headers.authorization;
    if (typeof auth !== "string") {
      return "none";
    }
    if (/^Basic\s+/iu.test(auth)) {
      return "basic";
    }
    if (/^Bearer\s+/iu.test(auth)) {
      return "bearer";
    }
    return "none";
  }

  #handleTokenEndpoint(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    parsedUrl: URL,
  ): void {
    const scope = parsedUrl.searchParams.get("scope") ?? "";
    const scopeMatch = /^repository:([^:]+):(.+)$/u.exec(scope);
    if (scopeMatch === null) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [{ code: "UNSUPPORTED", message: "Invalid scope" }],
        }),
      );
      return;
    }

    const repository = scopeMatch[1]!;
    const actions = new Set(
      scopeMatch[2]!
        .split(",")
        .map((a) => a.trim().toLowerCase())
        .filter((a) => a.length > 0),
    );
    const wantsPush = actions.has("push");
    const repo = this.#repositories.get(repository);
    const visibility = repo?.visibility ?? this.#defaultVisibility;
    const privateStatusCode =
      repo?.privateStatusCode ?? this.#defaultPrivateStatusCode;

    const authHeader = req.headers.authorization;
    if (typeof authHeader === "string" && /^Basic\s+/iu.test(authHeader)) {
      const encoded = authHeader.replace(/^Basic\s+/iu, "").trim();
      const decoded = Buffer.from(encoded, "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      const user = sep >= 0 ? decoded.slice(0, sep) : "";
      const pass = sep >= 0 ? decoded.slice(sep + 1) : "";
      if (user !== this.#username || pass !== this.#password) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            errors: [{ code: "UNAUTHORIZED", message: "Bad credentials" }],
          }),
        );
        return;
      }
      const token = randomUUID();
      this.#tokens.set(token, {
        repository,
        canPull: actions.has("pull") || wantsPush,
        canPush: wantsPush,
        anonymous: false,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ token }));
      return;
    }

    // Anonymous token request
    if (wantsPush) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [
            { code: "UNAUTHORIZED", message: "Push requires authentication" },
          ],
        }),
      );
      return;
    }

    if (visibility === "private") {
      res.writeHead(privateStatusCode, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [
            {
              code: privateStatusCode === 403 ? "DENIED" : "UNAUTHORIZED",
              message: "Repository is private; anonymous pull rejected",
            },
          ],
        }),
      );
      return;
    }

    const token = randomUUID();
    this.#tokens.set(token, {
      repository,
      canPull: true,
      canPush: false,
      anonymous: true,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ token }));
  }

  #authorizeV2Request(options: {
    readonly req: http.IncomingMessage;
    readonly res: http.ServerResponse;
    readonly repository: string;
    readonly needPush: boolean;
  }): boolean {
    const { req, res, repository, needPush } = options;
    const scope = `repository:${repository}:${needPush ? "pull,push" : "pull"}`;
    const challenge = `Bearer realm="${this.#baseUrl}/token",service="controlled-oci",scope="${scope}"`;
    const authHeader = req.headers.authorization;

    if (typeof authHeader !== "string" || !/^Bearer\s+/iu.test(authHeader)) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": challenge,
      });
      res.end(
        JSON.stringify({
          errors: [{ code: "UNAUTHORIZED", message: "Bearer token required" }],
        }),
      );
      return false;
    }

    const tokenStr = authHeader.replace(/^Bearer\s+/iu, "").trim();
    const token = this.#tokens.get(tokenStr);
    if (token === undefined || token.repository !== repository) {
      res.writeHead(401, {
        "content-type": "application/json",
        "www-authenticate": challenge,
      });
      res.end(
        JSON.stringify({
          errors: [
            { code: "UNAUTHORIZED", message: "Invalid or mismatched token" },
          ],
        }),
      );
      return false;
    }

    if (needPush && !token.canPush) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [{ code: "DENIED", message: "Insufficient scope for push" }],
        }),
      );
      return false;
    }

    if (!needPush && !token.canPull) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [{ code: "DENIED", message: "Insufficient scope for pull" }],
        }),
      );
      return false;
    }

    const repo = this.#repositories.get(repository);
    if (
      !needPush &&
      token.anonymous &&
      (repo?.visibility ?? this.#defaultVisibility) === "private"
    ) {
      const code = repo?.privateStatusCode ?? this.#defaultPrivateStatusCode;
      res.writeHead(code, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          errors: [{ code: "DENIED", message: "Repository became private" }],
        }),
      );
      return false;
    }

    return true;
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
      authScheme: this.#detectAuthScheme(req),
      headers: { ...req.headers },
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
              errors: [
                {
                  code: "INJECTED_FAULT",
                  message: `Injected HTTP ${String(fault.statusCode)}`,
                },
              ],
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

    if (method === "GET" && pathname === "/token") {
      this.#handleTokenEndpoint(req, res, parsedUrl);
      return;
    }

    if (method === "GET" && pathname === "/v2/") {
      res.writeHead(200, { "docker-distribution-api-version": "registry/2.0" });
      res.end();
      return;
    }

    // Parse /v2/<repo>/(manifests/<ref>|blobs/uploads/[<uuid>]|blobs/<digest>|tags/list)
    const manifestMatch = /^\/v2\/(.+)\/manifests\/([^/]+)$/u.exec(pathname);
    if (manifestMatch !== null) {
      const repository = decodeURIComponent(manifestMatch[1]!);
      const reference = decodeURIComponent(manifestMatch[2]!);
      const needPush = method === "PUT";
      if (!this.#authorizeV2Request({ req, res, repository, needPush })) {
        return;
      }

      if (method === "PUT") {
        const bytes = await readRequestBody(req);
        const mediaType =
          typeof req.headers["content-type"] === "string"
            ? req.headers["content-type"]
            : "application/vnd.oci.image.manifest.v1+json";
        const digest = this.putManifestBytes({
          repository,
          reference,
          mediaType,
          bytes,
        });
        res.writeHead(201, {
          "docker-content-digest": digest,
          location: `/v2/${repository}/manifests/${digest}`,
        });
        res.end();
        return;
      }

      if (method === "GET" || method === "HEAD") {
        const stored = this.getStoredManifest(repository, reference);
        if (stored === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              errors: [
                { code: "MANIFEST_UNKNOWN", message: "Manifest unknown" },
              ],
            }),
          );
          return;
        }
        res.writeHead(200, {
          "content-type": stored.mediaType,
          "content-length": String(stored.bytes.byteLength),
          "docker-content-digest": stored.digest,
        });
        if (method === "HEAD") {
          res.end();
        } else {
          res.end(stored.bytes);
        }
        return;
      }
    }

    const uploadInitMatch = /^\/v2\/(.+)\/blobs\/uploads\/?$/u.exec(pathname);
    if (method === "POST" && uploadInitMatch !== null) {
      const repository = decodeURIComponent(uploadInitMatch[1]!);
      if (!this.#authorizeV2Request({ req, res, repository, needPush: true })) {
        return;
      }
      const repo = this.#getOrCreateRepo(repository);
      const uuid = randomUUID();
      repo.uploads.set(uuid, { createdAt: Date.now() });
      res.writeHead(202, {
        location: `/v2/${repository}/blobs/uploads/${uuid}`,
        "docker-upload-uuid": uuid,
        range: "0-0",
      });
      res.end();
      return;
    }

    const uploadPutMatch = /^\/v2\/(.+)\/blobs\/uploads\/([^/]+)$/u.exec(
      pathname,
    );
    if (method === "PUT" && uploadPutMatch !== null) {
      const repository = decodeURIComponent(uploadPutMatch[1]!);
      const uuid = decodeURIComponent(uploadPutMatch[2]!);
      if (!this.#authorizeV2Request({ req, res, repository, needPush: true })) {
        return;
      }
      const repo = this.#getExistingRepo(repository);
      if (repo === undefined || !repo.uploads.has(uuid)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            errors: [
              {
                code: "BLOB_UPLOAD_UNKNOWN",
                message: "Upload session unknown",
              },
            ],
          }),
        );
        return;
      }
      const expectedDigest = parsedUrl.searchParams.get("digest");
      const bytes = await readRequestBody(req);
      const actualDigest = sha256Digest(bytes);
      if (expectedDigest === null || actualDigest !== expectedDigest) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            errors: [
              {
                code: "DIGEST_INVALID",
                message: `Blob digest mismatch: expected ${String(expectedDigest)}, got ${actualDigest}`,
              },
            ],
          }),
        );
        return;
      }
      repo.uploads.delete(uuid);
      repo.blobs.set(actualDigest, bytes);
      res.writeHead(201, {
        "docker-content-digest": actualDigest,
        location: `/v2/${repository}/blobs/${actualDigest}`,
      });
      res.end();
      return;
    }

    const blobMatch = /^\/v2\/(.+)\/blobs\/([^/]+)$/u.exec(pathname);
    if (blobMatch !== null) {
      const repository = decodeURIComponent(blobMatch[1]!);
      const digest = decodeURIComponent(blobMatch[2]!);
      if (
        !this.#authorizeV2Request({ req, res, repository, needPush: false })
      ) {
        return;
      }
      if (method === "HEAD" || method === "GET") {
        const blobBytes = this.getStoredBlob(repository, digest);
        if (blobBytes === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              errors: [{ code: "BLOB_UNKNOWN", message: "Blob unknown" }],
            }),
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(blobBytes.byteLength),
          "docker-content-digest": digest,
        });
        if (method === "HEAD") {
          res.end();
        } else {
          res.end(blobBytes);
        }
        return;
      }
    }

    const tagsListMatch = /^\/v2\/(.+)\/tags\/list$/u.exec(pathname);
    if (method === "GET" && tagsListMatch !== null) {
      const repository = decodeURIComponent(tagsListMatch[1]!);
      if (
        !this.#authorizeV2Request({ req, res, repository, needPush: false })
      ) {
        return;
      }
      const repo = this.#getExistingRepo(repository);
      if (repo === undefined || repo.tags.size === 0) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            errors: [{ code: "NAME_UNKNOWN", message: "Repository not found" }],
          }),
        );
        return;
      }

      const sortedTags = [...repo.tags.keys()].toSorted();
      const lastParam = parsedUrl.searchParams.get("last");
      const startIndex =
        lastParam !== null ? sortedTags.findIndex((tag) => tag > lastParam) : 0;
      const slicedSource = startIndex >= 0 ? sortedTags.slice(startIndex) : [];

      const rawN = parsedUrl.searchParams.get("n");
      const pageSize =
        rawN !== null && /^\d+$/u.test(rawN)
          ? Math.max(1, Number.parseInt(rawN, 10))
          : slicedSource.length;
      const pageTags = slicedSource.slice(0, pageSize);
      const hasMore =
        slicedSource.length > pageTags.length && pageTags.length > 0;
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (hasMore) {
        const lastTag = pageTags.at(-1)!;
        headers.link = `</v2/${repository}/tags/list?n=${String(pageSize)}&last=${encodeURIComponent(lastTag)}>; rel="next"`;
      }

      res.writeHead(200, headers);
      res.end(
        JSON.stringify({
          name: repository,
          tags: pageTags,
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        errors: [
          {
            code: "UNSUPPORTED",
            message: `Unsupported route ${method} ${pathname}`,
          },
        ],
      }),
    );
  }
}
