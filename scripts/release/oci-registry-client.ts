import { openAsBlob } from "node:fs";

import {
  platformToExpectedArch,
  sha256Digest,
  type HubPlatform,
} from "@star/tooling-config/hub-candidates";

export const DEFAULT_OCI_REGISTRY_BASE_URL = "https://ghcr.io";

export const OCI_INDEX_MEDIA_TYPE = "application/vnd.oci.image.index.v1+json";
export const OCI_MANIFEST_MEDIA_TYPE =
  "application/vnd.oci.image.manifest.v1+json";
export const OCI_DEFAULT_MANIFEST_ACCEPT = [
  OCI_INDEX_MEDIA_TYPE,
  OCI_MANIFEST_MEDIA_TYPE,
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.docker.distribution.manifest.v2+json",
] as const;

export type OciRegistryCredentials = {
  readonly username: string;
  readonly password: string;
};

export type OciRegistryErrorCategory =
  | "auth_rejected"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network_error"
  | "digest_mismatch"
  | "upload_rejected"
  | "invalid_response"
  | "unexpected_status";

export type OciRegistryErrorCode =
  | "OCI_AUTH_REJECTED"
  | "OCI_RATE_LIMITED"
  | "OCI_SERVER_ERROR"
  | "OCI_TIMEOUT"
  | "OCI_NETWORK_ERROR"
  | "OCI_DIGEST_MISMATCH"
  | "OCI_UPLOAD_REJECTED"
  | "OCI_INVALID_RESPONSE"
  | "OCI_UNEXPECTED_STATUS";

export type OciRegistryClientOptions = {
  readonly registryBaseUrl?: string | undefined;
  readonly credentials?: OciRegistryCredentials | undefined;
  readonly timeoutMs?: number | undefined;
  readonly uploadTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type OciManifestQueryResult =
  | {
      readonly exists: false;
      readonly statusCode: 404;
      readonly url: string;
    }
  | {
      readonly exists: true;
      readonly statusCode: 200;
      readonly url: string;
      readonly digest: string;
      readonly byteLength: number;
      readonly contentType: string;
      readonly dockerContentDigest: string | undefined;
      readonly rawBytes: Buffer;
      readonly payload: Record<string, unknown>;
    };

export type OciBlobHeadResult =
  | {
      readonly exists: false;
      readonly statusCode: 404;
      readonly url: string;
    }
  | {
      readonly exists: true;
      readonly statusCode: 200;
      readonly url: string;
      readonly contentLength: number | undefined;
      readonly dockerContentDigest: string | undefined;
    };

export type OciBlobGetResult =
  | {
      readonly exists: false;
      readonly statusCode: 404;
      readonly url: string;
    }
  | {
      readonly exists: true;
      readonly statusCode: 200;
      readonly url: string;
      readonly digest: string;
      readonly byteLength: number;
      readonly bytes: Buffer;
    };

export type OciTagListResult = {
  readonly repositoryExists: boolean;
  readonly tags: readonly string[];
};

export type OciBlobUploadResult = {
  readonly digest: string;
  readonly byteLength: number;
  readonly uploaded: boolean;
  readonly alreadyExists: boolean;
};

export type OciManifestPutResult = {
  readonly statusCode: number;
  readonly digest: string;
  readonly byteLength: number;
};

export type VerifyAnonymousOciPlatformSpec = {
  readonly platform: HubPlatform;
  readonly platformManifestDigest: string;
  readonly imageId: string;
};

export type VerifyAnonymousOciPullResult = {
  readonly repository: string;
  readonly reference: string;
  readonly indexDigest: string;
  readonly platforms: readonly {
    readonly platform: HubPlatform;
    readonly platformManifestDigest: string;
    readonly imageId: string;
    readonly layerCount: number;
  }[];
};

type BearerChallenge = {
  readonly realm: string;
  readonly service?: string | undefined;
  readonly scope?: string | undefined;
};

/**
 * Structured error thrown on OCI Distribution v2 authentication, digest,
 * upload, timeout, or protocol failures.
 */
export class OciRegistryError extends Error {
  readonly code: OciRegistryErrorCode;
  readonly category: OciRegistryErrorCategory;
  readonly statusCode: number | undefined;
  readonly url: string;

  constructor(options: {
    readonly code: OciRegistryErrorCode;
    readonly category: OciRegistryErrorCategory;
    readonly message: string;
    readonly statusCode?: number | undefined;
    readonly url: string;
    readonly cause?: unknown;
  }) {
    super(`[${options.code}] ${options.message}`, { cause: options.cause });
    this.name = "OciRegistryError";
    this.code = options.code;
    this.category = options.category;
    this.statusCode = options.statusCode;
    this.url = options.url;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function normalizeOrigin(registryBaseUrl: string): string {
  const parsed = new URL(registryBaseUrl.trim());
  return parsed.origin;
}

function encodeRepositoryPath(repository: string): string {
  const trimmed = repository.replace(/^\/+|\/+$/gu, "");
  if (trimmed.length === 0) {
    throw new RangeError("OCI repository name must be non-empty.");
  }
  return trimmed
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Parses an OCI `WWW-Authenticate: Bearer realm="...",service="...",scope="..."`
 * challenge header. Returns `undefined` when not a Bearer challenge.
 */
export function parseWwwAuthenticateBearer(
  headerValue: string | null | undefined,
): BearerChallenge | undefined {
  if (headerValue === null || headerValue === undefined) {
    return undefined;
  }
  const match = /^\s*Bearer\s+(.+)$/iu.exec(headerValue);
  if (match?.[1] === undefined) {
    return undefined;
  }

  const params = new Map<string, string>();
  const paramPattern =
    /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|([^,\s]+))/gu;
  for (const paramMatch of match[1].matchAll(paramPattern)) {
    const key = paramMatch[1]?.toLowerCase();
    const val = paramMatch[2] ?? paramMatch[3] ?? "";
    if (key !== undefined) {
      params.set(key, val);
    }
  }

  const realm = params.get("realm");
  if (realm === undefined || realm.length === 0) {
    return undefined;
  }
  return {
    realm,
    ...(params.has("service") ? { service: params.get("service") } : {}),
    ...(params.has("scope") ? { scope: params.get("scope") } : {}),
  };
}

/**
 * Extracts the `rel="next"` pagination URL from an HTTP `Link` response header
 * and ensures it stays on the same origin as `currentUrl`.
 */
export function parseNextLinkHeader(
  linkHeader: string | null | undefined,
  currentUrl: string,
): string | undefined {
  if (
    linkHeader === null ||
    linkHeader === undefined ||
    linkHeader.trim() === ""
  ) {
    return undefined;
  }

  const currentOrigin = new URL(currentUrl).origin;
  const linkPattern = /<([^>]+)>\s*;([^,]*)/gu;
  for (const entryMatch of linkHeader.matchAll(linkPattern)) {
    const href = entryMatch[1]?.trim();
    const attrs = entryMatch[2] ?? "";
    if (href === undefined || href.length === 0) {
      continue;
    }
    const relMatch = /;\s*rel\s*=\s*(?:"([^"]*)"|([^;\s,]+))/iu.exec(
      `;${attrs}`,
    );
    const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? "")
      .trim()
      .toLowerCase()
      .split(/\s+/u);
    if (!relTokens.includes("next")) {
      continue;
    }
    const resolved = new URL(href, currentUrl);
    if (resolved.origin !== currentOrigin) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        url: currentUrl,
        message: `Refusing cross-origin OCI pagination Link header '${resolved.toString()}' from '${currentOrigin}'.`,
      });
    }
    return resolved.toString();
  }

  return undefined;
}

function classifyHttpError(
  statusCode: number,
  url: string,
  context: string,
): OciRegistryError {
  if (statusCode === 401 || statusCode === 403) {
    return new OciRegistryError({
      code: "OCI_AUTH_REJECTED",
      category: "auth_rejected",
      statusCode,
      url,
      message: `${context} rejected with HTTP ${String(statusCode)}.`,
    });
  }
  if (statusCode === 408) {
    return new OciRegistryError({
      code: "OCI_TIMEOUT",
      category: "timeout",
      statusCode,
      url,
      message: `${context} timed out with HTTP 408.`,
    });
  }
  if (statusCode === 429) {
    return new OciRegistryError({
      code: "OCI_RATE_LIMITED",
      category: "rate_limited",
      statusCode,
      url,
      message: `${context} rate limited with HTTP 429.`,
    });
  }
  if (statusCode >= 500 && statusCode <= 599) {
    return new OciRegistryError({
      code: "OCI_SERVER_ERROR",
      category: "server_error",
      statusCode,
      url,
      message: `${context} failed with HTTP ${String(statusCode)}.`,
    });
  }
  return new OciRegistryError({
    code: "OCI_UNEXPECTED_STATUS",
    category: "unexpected_status",
    statusCode,
    url,
    message: `${context} returned unexpected HTTP ${String(statusCode)}.`,
  });
}

/**
 * Native Node.js 26 OCI Distribution v2 HTTP client supporting anonymous pulls,
 * Basic-to-Bearer token exchange, streaming `fs.openAsBlob` uploads, `Link` tag
 * pagination, and byte-level digest verification.
 */
export class OciRegistryClient {
  readonly registryBaseUrl: string;
  readonly registryOrigin: string;
  readonly credentials: OciRegistryCredentials | undefined;
  readonly timeoutMs: number;
  readonly uploadTimeoutMs: number;
  readonly fetchImpl: typeof fetch;
  readonly #tokenCache = new Map<string, string>();

  constructor(options?: OciRegistryClientOptions) {
    this.registryBaseUrl = (
      options?.registryBaseUrl ?? DEFAULT_OCI_REGISTRY_BASE_URL
    ).replace(/\/+$/u, "");
    this.registryOrigin = normalizeOrigin(this.registryBaseUrl);
    this.credentials = options?.credentials;
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.uploadTimeoutMs =
      options?.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  #buildUrl(pathAndQuery: string): string {
    return new URL(pathAndQuery, `${this.registryOrigin}/`).toString();
  }

  async #exchangeBearerToken(
    challenge: BearerChallenge,
    requestUrl: string,
    timeoutMs: number,
  ): Promise<string> {
    let tokenEndpoint: URL;
    try {
      tokenEndpoint = new URL(challenge.realm, `${this.registryOrigin}/`);
    } catch (error) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        url: requestUrl,
        message: `Invalid OCI Bearer realm URL '${challenge.realm}'.`,
        cause: error,
      });
    }

    if (challenge.service !== undefined) {
      tokenEndpoint.searchParams.set("service", challenge.service);
    }
    if (challenge.scope !== undefined) {
      tokenEndpoint.searchParams.set("scope", challenge.scope);
    }

    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (
      this.credentials !== undefined &&
      (tokenEndpoint.protocol === "https:" ||
        tokenEndpoint.origin === this.registryOrigin)
    ) {
      const encoded = Buffer.from(
        `${this.credentials.username}:${this.credentials.password}`,
        "utf8",
      ).toString("base64");
      headers.authorization = `Basic ${encoded}`;
    }

    const tokenUrl = tokenEndpoint.toString();
    let tokenResp: Response;
    try {
      tokenResp = await this.fetchImpl(tokenUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (isTimeoutError(error)) {
        throw new OciRegistryError({
          code: "OCI_TIMEOUT",
          category: "timeout",
          url: tokenUrl,
          message: `Timed out exchanging OCI Bearer token at ${tokenUrl}.`,
          cause: error,
        });
      }
      throw new OciRegistryError({
        code: "OCI_NETWORK_ERROR",
        category: "network_error",
        url: tokenUrl,
        message: `Network error exchanging OCI Bearer token at ${tokenUrl}: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }

    if (tokenResp.status !== 200) {
      throw classifyHttpError(
        tokenResp.status,
        tokenUrl,
        "OCI Bearer token exchange",
      );
    }

    let tokenJson: unknown;
    try {
      tokenJson = (await tokenResp.json()) as unknown;
    } catch (error) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: tokenResp.status,
        url: tokenUrl,
        message: `Invalid JSON from OCI Bearer token endpoint ${tokenUrl}.`,
        cause: error,
      });
    }

    const token =
      isRecord(tokenJson) && typeof tokenJson.token === "string"
        ? tokenJson.token
        : isRecord(tokenJson) && typeof tokenJson.access_token === "string"
          ? tokenJson.access_token
          : undefined;

    if (token === undefined || token.length === 0) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: tokenResp.status,
        url: tokenUrl,
        message: `OCI Bearer token endpoint ${tokenUrl} returned neither 'token' nor 'access_token'.`,
      });
    }

    return token;
  }

  async #request(options: {
    readonly url: string;
    readonly method: string;
    readonly headers?: Readonly<Record<string, string>> | undefined;
    readonly makeBody?: (() => Promise<BodyInit | undefined>) | undefined;
    readonly scopeKey?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<Response> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const scopeKey = options.scopeKey ?? options.url;
    const cachedToken = this.#tokenCache.get(scopeKey);

    const runAttempt = async (
      bearerToken: string | undefined,
    ): Promise<Response> => {
      const headers: Record<string, string> = {
        ...options.headers,
        ...(bearerToken !== undefined
          ? { authorization: `Bearer ${bearerToken}` }
          : {}),
      };
      const body = options.makeBody ? await options.makeBody() : undefined;
      try {
        return await this.fetchImpl(options.url, {
          method: options.method,
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (isTimeoutError(error)) {
          throw new OciRegistryError({
            code: "OCI_TIMEOUT",
            category: "timeout",
            url: options.url,
            message: `OCI ${options.method} ${options.url} timed out after ${String(timeoutMs)}ms.`,
            cause: error,
          });
        }
        throw new OciRegistryError({
          code: "OCI_NETWORK_ERROR",
          category: "network_error",
          url: options.url,
          message: `Network error on OCI ${options.method} ${options.url}: ${error instanceof Error ? error.message : String(error)}`,
          cause: error,
        });
      }
    };

    let response = await runAttempt(cachedToken);
    if (response.status === 401) {
      const challenge = parseWwwAuthenticateBearer(
        response.headers.get("www-authenticate"),
      );
      if (challenge !== undefined) {
        this.#tokenCache.delete(scopeKey);
        const token = await this.#exchangeBearerToken(
          challenge,
          options.url,
          timeoutMs,
        );
        this.#tokenCache.set(scopeKey, token);
        response = await runAttempt(token);
      }
    }

    return response;
  }

  /**
   * Fetches an OCI manifest or image index by tag or digest, verifies the raw
   * response SHA-256 against `Docker-Content-Digest` and `expectedDigest`, and
   * returns the raw bytes plus parsed JSON payload.
   */
  async getManifest(options: {
    readonly repository: string;
    readonly reference: string;
    readonly accept?: readonly string[] | undefined;
    readonly expectedDigest?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciManifestQueryResult> {
    const repoPath = encodeRepositoryPath(options.repository);
    const url = this.#buildUrl(
      `/v2/${repoPath}/manifests/${encodeURIComponent(options.reference)}`,
    );
    const accept = (options.accept ?? OCI_DEFAULT_MANIFEST_ACCEPT).join(", ");
    const response = await this.#request({
      url,
      method: "GET",
      headers: { accept },
      scopeKey: `${options.repository}:pull`,
      timeoutMs: options.timeoutMs,
    });

    if (response.status === 404) {
      return { exists: false, statusCode: 404, url };
    }
    if (response.status !== 200) {
      throw classifyHttpError(
        response.status,
        url,
        `GET manifest ${options.repository}:${options.reference}`,
      );
    }

    const rawBytes = Buffer.from(await response.arrayBuffer());
    const actualDigest = sha256Digest(rawBytes);
    const dockerContentDigest =
      response.headers.get("docker-content-digest") ?? undefined;
    if (
      dockerContentDigest !== undefined &&
      dockerContentDigest !== actualDigest
    ) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        statusCode: response.status,
        url,
        message: `OCI manifest Docker-Content-Digest header (${dockerContentDigest}) does not match body SHA-256 (${actualDigest}).`,
      });
    }
    if (
      options.expectedDigest !== undefined &&
      actualDigest !== options.expectedDigest
    ) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        statusCode: response.status,
        url,
        message: `OCI manifest digest mismatch for '${options.repository}@${options.reference}': expected ${options.expectedDigest}, observed ${actualDigest}.`,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString("utf8")) as unknown;
    } catch (error) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: response.status,
        url,
        message: `Invalid JSON in OCI manifest response from ${url}.`,
        cause: error,
      });
    }
    if (!isRecord(parsed)) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: response.status,
        url,
        message: `Expected JSON object in OCI manifest response from ${url}.`,
      });
    }

    return {
      exists: true,
      statusCode: 200,
      url,
      digest: actualDigest,
      byteLength: rawBytes.byteLength,
      contentType:
        response.headers.get("content-type") ?? "application/octet-stream",
      dockerContentDigest,
      rawBytes,
      payload: parsed,
    };
  }

  /** Checks whether a blob digest exists in `repository` via `HEAD /blobs/<digest>`. */
  async headBlob(options: {
    readonly repository: string;
    readonly digest: string;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciBlobHeadResult> {
    const repoPath = encodeRepositoryPath(options.repository);
    const url = this.#buildUrl(
      `/v2/${repoPath}/blobs/${encodeURIComponent(options.digest)}`,
    );
    const response = await this.#request({
      url,
      method: "HEAD",
      scopeKey: `${options.repository}:pull`,
      timeoutMs: options.timeoutMs,
    });

    if (response.status === 404) {
      return { exists: false, statusCode: 404, url };
    }
    if (response.status !== 200) {
      throw classifyHttpError(
        response.status,
        url,
        `HEAD blob ${options.repository}@${options.digest}`,
      );
    }

    const rawLength = response.headers.get("content-length");
    const parsedLength =
      rawLength !== null && /^\d+$/u.test(rawLength)
        ? Number.parseInt(rawLength, 10)
        : undefined;
    return {
      exists: true,
      statusCode: 200,
      url,
      contentLength: parsedLength,
      dockerContentDigest:
        response.headers.get("docker-content-digest") ?? undefined,
    };
  }

  /** Downloads a blob and checks its SHA-256 digest matches `options.digest` by default. */
  async getBlob(options: {
    readonly repository: string;
    readonly digest: string;
    readonly verifyDigest?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciBlobGetResult> {
    const repoPath = encodeRepositoryPath(options.repository);
    const url = this.#buildUrl(
      `/v2/${repoPath}/blobs/${encodeURIComponent(options.digest)}`,
    );
    const response = await this.#request({
      url,
      method: "GET",
      scopeKey: `${options.repository}:pull`,
      timeoutMs: options.timeoutMs,
    });

    if (response.status === 404) {
      return { exists: false, statusCode: 404, url };
    }
    if (response.status !== 200) {
      throw classifyHttpError(
        response.status,
        url,
        `GET blob ${options.repository}@${options.digest}`,
      );
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    const actualDigest = sha256Digest(bytes);
    if (options.verifyDigest !== false && actualDigest !== options.digest) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        statusCode: response.status,
        url,
        message: `OCI blob digest mismatch for ${options.repository}@${options.digest}: observed ${actualDigest}.`,
      });
    }

    return {
      exists: true,
      statusCode: 200,
      url,
      digest: actualDigest,
      byteLength: bytes.byteLength,
      bytes,
    };
  }

  /** Lists all tags for `repository`, following OCI `Link` `rel="next"` pagination headers. */
  async listTags(options: {
    readonly repository: string;
    readonly pageSize?: number | undefined;
    readonly maxPages?: number | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciTagListResult> {
    const repoPath = encodeRepositoryPath(options.repository);
    const pageSize = options.pageSize ?? 1000;
    const maxPages = options.maxPages ?? 100;
    let nextUrl: string | undefined = this.#buildUrl(
      `/v2/${repoPath}/tags/list?n=${String(pageSize)}`,
    );
    const seenUrls = new Set<string>();
    const collectedTags = new Set<string>();

    for (let page = 0; page < maxPages && nextUrl !== undefined; page += 1) {
      if (seenUrls.has(nextUrl)) {
        throw new OciRegistryError({
          code: "OCI_INVALID_RESPONSE",
          category: "invalid_response",
          url: nextUrl,
          message: `Detected cyclic OCI tags/list pagination URL: ${nextUrl}`,
        });
      }
      seenUrls.add(nextUrl);

      const response = await this.#request({
        url: nextUrl,
        method: "GET",
        headers: { accept: "application/json" },
        scopeKey: `${options.repository}:pull`,
        timeoutMs: options.timeoutMs,
      });

      if (response.status === 404 && page === 0) {
        return { repositoryExists: false, tags: [] };
      }
      if (response.status !== 200) {
        throw classifyHttpError(
          response.status,
          nextUrl,
          `GET tags/list ${options.repository}`,
        );
      }

      let body: unknown;
      try {
        body = (await response.json()) as unknown;
      } catch (error) {
        throw new OciRegistryError({
          code: "OCI_INVALID_RESPONSE",
          category: "invalid_response",
          statusCode: response.status,
          url: nextUrl,
          message: `Invalid JSON in OCI tags/list response from ${nextUrl}.`,
          cause: error,
        });
      }
      if (!isRecord(body)) {
        throw new OciRegistryError({
          code: "OCI_INVALID_RESPONSE",
          category: "invalid_response",
          statusCode: response.status,
          url: nextUrl,
          message: `Expected JSON object in OCI tags/list response from ${nextUrl}.`,
        });
      }

      if (Array.isArray(body.tags)) {
        for (const tag of body.tags) {
          if (typeof tag === "string" && tag.length > 0) {
            collectedTags.add(tag);
          }
        }
      } else if (body.tags !== null && body.tags !== undefined) {
        throw new OciRegistryError({
          code: "OCI_INVALID_RESPONSE",
          category: "invalid_response",
          statusCode: response.status,
          url: nextUrl,
          message: `Unexpected tags field type in OCI tags/list response from ${nextUrl}.`,
        });
      }

      nextUrl = parseNextLinkHeader(response.headers.get("link"), nextUrl);
    }

    return {
      repositoryExists: true,
      tags: [...collectedTags],
    };
  }

  /**
   * Streams a local blob file into `repository` using `HEAD` existence check,
   * `POST /blobs/uploads/`, and `PUT` backed by Node 26 `fs.openAsBlob`.
   */
  async uploadBlobFromFile(options: {
    readonly repository: string;
    readonly digest: string;
    readonly filePath: string;
    readonly expectedByteLength?: number | undefined;
    readonly skipHeadCheck?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciBlobUploadResult> {
    const fileBlob = await openAsBlob(options.filePath);
    if (
      options.expectedByteLength !== undefined &&
      fileBlob.size !== options.expectedByteLength
    ) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        url: options.filePath,
        message: `Local blob '${options.filePath}' byte length (${String(fileBlob.size)}) does not match expected ${String(options.expectedByteLength)}.`,
      });
    }

    if (options.skipHeadCheck !== true) {
      const existing = await this.headBlob({
        repository: options.repository,
        digest: options.digest,
        timeoutMs: options.timeoutMs,
      });
      if (existing.exists) {
        return {
          digest: options.digest,
          byteLength: fileBlob.size,
          uploaded: false,
          alreadyExists: true,
        };
      }
    }

    const repoPath = encodeRepositoryPath(options.repository);
    const initiateUrl = this.#buildUrl(`/v2/${repoPath}/blobs/uploads/`);
    const postResponse = await this.#request({
      url: initiateUrl,
      method: "POST",
      scopeKey: `${options.repository}:pull,push`,
      timeoutMs: options.timeoutMs,
    });
    if (postResponse.status !== 202 && postResponse.status !== 201) {
      if (
        postResponse.status === 401 ||
        postResponse.status === 403 ||
        postResponse.status === 429 ||
        postResponse.status >= 500
      ) {
        throw classifyHttpError(
          postResponse.status,
          initiateUrl,
          `POST blob upload initiation for ${options.repository}`,
        );
      }
      throw new OciRegistryError({
        code: "OCI_UPLOAD_REJECTED",
        category: "upload_rejected",
        statusCode: postResponse.status,
        url: initiateUrl,
        message: `OCI blob upload initiation at ${initiateUrl} returned HTTP ${String(postResponse.status)}.`,
      });
    }

    const location = postResponse.headers.get("location");
    if (location === null || location.trim().length === 0) {
      throw new OciRegistryError({
        code: "OCI_UPLOAD_REJECTED",
        category: "upload_rejected",
        statusCode: postResponse.status,
        url: initiateUrl,
        message: `OCI blob upload initiation at ${initiateUrl} did not return a Location header.`,
      });
    }

    const uploadUrl = new URL(location, `${this.registryOrigin}/`);
    if (uploadUrl.origin !== this.registryOrigin) {
      throw new OciRegistryError({
        code: "OCI_UPLOAD_REJECTED",
        category: "upload_rejected",
        statusCode: postResponse.status,
        url: uploadUrl.toString(),
        message: `Refusing cross-origin OCI blob upload Location '${uploadUrl.toString()}'.`,
      });
    }
    uploadUrl.searchParams.set("digest", options.digest);
    const uploadUrlStr = uploadUrl.toString();

    const putResponse = await this.#request({
      url: uploadUrlStr,
      method: "PUT",
      headers: {
        "content-type": "application/octet-stream",
        "content-length": String(fileBlob.size),
      },
      makeBody: async () => await openAsBlob(options.filePath),
      scopeKey: `${options.repository}:pull,push`,
      timeoutMs: options.timeoutMs ?? this.uploadTimeoutMs,
    });

    if (
      putResponse.status !== 201 &&
      putResponse.status !== 202 &&
      putResponse.status !== 204
    ) {
      if (
        putResponse.status === 401 ||
        putResponse.status === 403 ||
        putResponse.status === 429 ||
        putResponse.status >= 500
      ) {
        throw classifyHttpError(
          putResponse.status,
          uploadUrlStr,
          `PUT blob ${options.digest}`,
        );
      }
      throw new OciRegistryError({
        code: "OCI_UPLOAD_REJECTED",
        category: "upload_rejected",
        statusCode: putResponse.status,
        url: uploadUrlStr,
        message: `OCI blob PUT to ${uploadUrlStr} returned HTTP ${String(putResponse.status)}.`,
      });
    }

    const returnedDigest = putResponse.headers.get("docker-content-digest");
    if (returnedDigest !== null && returnedDigest !== options.digest) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        statusCode: putResponse.status,
        url: uploadUrlStr,
        message: `OCI blob PUT returned Docker-Content-Digest ${returnedDigest}, expected ${options.digest}.`,
      });
    }

    return {
      digest: options.digest,
      byteLength: fileBlob.size,
      uploaded: true,
      alreadyExists: false,
    };
  }

  /**
   * Uploads exact manifest or multi-arch image index bytes to `PUT /manifests/<reference>`
   * and verifies `Docker-Content-Digest` matches the SHA-256 of the uploaded bytes.
   */
  async putManifest(options: {
    readonly repository: string;
    readonly reference: string;
    readonly mediaType: string;
    readonly manifestBytes: Uint8Array;
    readonly expectedDigest?: string | undefined;
    readonly timeoutMs?: number | undefined;
  }): Promise<OciManifestPutResult> {
    const computedDigest = sha256Digest(options.manifestBytes);
    if (
      options.expectedDigest !== undefined &&
      computedDigest !== options.expectedDigest
    ) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        url: `${this.registryOrigin}/v2/${options.repository}/manifests/${options.reference}`,
        message: `Manifest bytes SHA-256 (${computedDigest}) do not match expected digest (${options.expectedDigest}).`,
      });
    }

    const repoPath = encodeRepositoryPath(options.repository);
    const url = this.#buildUrl(
      `/v2/${repoPath}/manifests/${encodeURIComponent(options.reference)}`,
    );
    const bodyCopy = new Uint8Array(options.manifestBytes);

    const response = await this.#request({
      url,
      method: "PUT",
      headers: {
        "content-type": options.mediaType,
        "content-length": String(bodyCopy.byteLength),
      },
      makeBody: async () => bodyCopy,
      scopeKey: `${options.repository}:pull,push`,
      timeoutMs: options.timeoutMs,
    });

    if (
      response.status !== 201 &&
      response.status !== 200 &&
      response.status !== 202
    ) {
      if (
        response.status === 401 ||
        response.status === 403 ||
        response.status === 429 ||
        response.status >= 500
      ) {
        throw classifyHttpError(
          response.status,
          url,
          `PUT manifest ${options.repository}:${options.reference}`,
        );
      }
      throw new OciRegistryError({
        code: "OCI_UPLOAD_REJECTED",
        category: "upload_rejected",
        statusCode: response.status,
        url,
        message: `OCI manifest PUT to ${url} returned HTTP ${String(response.status)}.`,
      });
    }

    const returnedDigest = response.headers.get("docker-content-digest");
    if (returnedDigest !== null && returnedDigest !== computedDigest) {
      throw new OciRegistryError({
        code: "OCI_DIGEST_MISMATCH",
        category: "digest_mismatch",
        statusCode: response.status,
        url,
        message: `OCI manifest PUT returned Docker-Content-Digest ${returnedDigest}, expected ${computedDigest}.`,
      });
    }

    return {
      statusCode: response.status,
      digest: computedDigest,
      byteLength: bodyCopy.byteLength,
    };
  }

  /**
   * Performs a completely unauthenticated (zero-credential) verification of an OCI
   * multi-architecture index reference, every expected platform manifest, config
   * blob (`imageId`), and layer blob reachability.
   */
  async verifyAnonymousPull(options: {
    readonly repository: string;
    readonly reference: string;
    readonly expectedIndexDigest?: string | undefined;
    readonly expectedPlatforms: readonly VerifyAnonymousOciPlatformSpec[];
    readonly timeoutMs?: number | undefined;
  }): Promise<VerifyAnonymousOciPullResult> {
    const anon = new OciRegistryClient({
      registryBaseUrl: this.registryBaseUrl,
      credentials: undefined,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      uploadTimeoutMs: this.uploadTimeoutMs,
      fetchImpl: this.fetchImpl,
    });

    const indexResp = await anon.getManifest({
      repository: options.repository,
      reference: options.reference,
      expectedDigest: options.expectedIndexDigest,
      timeoutMs: options.timeoutMs,
    });
    if (!indexResp.exists) {
      throw new OciRegistryError({
        code: "OCI_UNEXPECTED_STATUS",
        category: "unexpected_status",
        statusCode: 404,
        url: indexResp.url,
        message: `Expected OCI index '${options.repository}:${options.reference}' was not found anonymously (HTTP 404).`,
      });
    }

    const descriptors = Array.isArray(indexResp.payload.manifests)
      ? indexResp.payload.manifests
      : undefined;
    if (descriptors === undefined) {
      throw new OciRegistryError({
        code: "OCI_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: 200,
        url: indexResp.url,
        message: `OCI reference '${options.repository}:${options.reference}' is not an OCI image index (missing manifests array).`,
      });
    }

    const verifiedPlatforms: Array<{
      readonly platform: HubPlatform;
      readonly platformManifestDigest: string;
      readonly imageId: string;
      readonly layerCount: number;
    }> = [];

    for (const expected of options.expectedPlatforms) {
      const archInfo = platformToExpectedArch(expected.platform);
      const matchingDesc = descriptors.find((entry) => {
        if (!isRecord(entry) || !isRecord(entry.platform)) {
          return false;
        }
        return (
          entry.platform.os === archInfo.os &&
          entry.platform.architecture === archInfo.architecture
        );
      });
      if (!isRecord(matchingDesc) || typeof matchingDesc.digest !== "string") {
        throw new OciRegistryError({
          code: "OCI_DIGEST_MISMATCH",
          category: "digest_mismatch",
          statusCode: 200,
          url: indexResp.url,
          message: `OCI index '${options.repository}:${options.reference}' is missing descriptor for platform '${expected.platform}'.`,
        });
      }
      if (matchingDesc.digest !== expected.platformManifestDigest) {
        throw new OciRegistryError({
          code: "OCI_DIGEST_MISMATCH",
          category: "digest_mismatch",
          statusCode: 200,
          url: indexResp.url,
          message: `OCI index descriptor for '${expected.platform}' points to ${matchingDesc.digest}, expected ${expected.platformManifestDigest}.`,
        });
      }

      const platformManifest = await anon.getManifest({
        repository: options.repository,
        reference: expected.platformManifestDigest,
        expectedDigest: expected.platformManifestDigest,
        timeoutMs: options.timeoutMs,
      });
      if (!platformManifest.exists) {
        throw new OciRegistryError({
          code: "OCI_UNEXPECTED_STATUS",
          category: "unexpected_status",
          statusCode: 404,
          url: platformManifest.url,
          message: `Platform manifest ${expected.platformManifestDigest} (${expected.platform}) returned 404 anonymously.`,
        });
      }

      const configDesc = platformManifest.payload.config;
      const configDigest = isRecord(configDesc) ? configDesc.digest : undefined;
      if (configDigest !== expected.imageId) {
        throw new OciRegistryError({
          code: "OCI_DIGEST_MISMATCH",
          category: "digest_mismatch",
          statusCode: 200,
          url: platformManifest.url,
          message: `Remote platform manifest ${expected.platformManifestDigest} config.digest (${String(configDigest)}) does not match expected imageId (${expected.imageId}).`,
        });
      }

      const configBlob = await anon.getBlob({
        repository: options.repository,
        digest: expected.imageId,
        verifyDigest: true,
        timeoutMs: options.timeoutMs,
      });
      if (!configBlob.exists) {
        throw new OciRegistryError({
          code: "OCI_UNEXPECTED_STATUS",
          category: "unexpected_status",
          statusCode: 404,
          url: configBlob.url,
          message: `Remote config blob ${expected.imageId} (${expected.platform}) returned 404 anonymously.`,
        });
      }

      const layers = platformManifest.payload.layers;
      if (!Array.isArray(layers) || layers.length === 0) {
        throw new OciRegistryError({
          code: "OCI_INVALID_RESPONSE",
          category: "invalid_response",
          statusCode: 200,
          url: platformManifest.url,
          message: `Platform manifest ${expected.platformManifestDigest} contains no layers.`,
        });
      }

      for (const [layerIdx, layer] of layers.entries()) {
        if (!isRecord(layer) || typeof layer.digest !== "string") {
          throw new OciRegistryError({
            code: "OCI_INVALID_RESPONSE",
            category: "invalid_response",
            statusCode: 200,
            url: platformManifest.url,
            message: `Platform manifest ${expected.platformManifestDigest} has malformed layer[${String(layerIdx)}].`,
          });
        }
        const layerHead = await anon.headBlob({
          repository: options.repository,
          digest: layer.digest,
          timeoutMs: options.timeoutMs,
        });
        if (!layerHead.exists) {
          throw new OciRegistryError({
            code: "OCI_UNEXPECTED_STATUS",
            category: "unexpected_status",
            statusCode: 404,
            url: layerHead.url,
            message: `Layer blob ${layer.digest} (${expected.platform}) is missing anonymously (404).`,
          });
        }
      }

      verifiedPlatforms.push({
        platform: expected.platform,
        platformManifestDigest: expected.platformManifestDigest,
        imageId: expected.imageId,
        layerCount: layers.length,
      });
    }

    return {
      repository: options.repository,
      reference: options.reference,
      indexDigest: indexResp.digest,
      platforms: verifiedPlatforms,
    };
  }
}
