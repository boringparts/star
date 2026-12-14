import {
  computeSha256,
  computeSha512Sri,
} from "@star/tooling-config/npm-candidates";

export const STRICT_RELEASE_SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export type StrictSemver = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
};

export type NpmRegistryErrorCategory =
  | "auth_rejected"
  | "rate_limited"
  | "server_error"
  | "timeout"
  | "network_error"
  | "unexpected_status"
  | "invalid_response"
  | "tarball_download_failed";

export type NpmRegistryErrorCode =
  | "NPM_QUERY_AUTH_REJECTED"
  | "NPM_QUERY_RATE_LIMITED"
  | "NPM_QUERY_SERVER_ERROR"
  | "NPM_QUERY_TIMEOUT"
  | "NPM_QUERY_NETWORK_ERROR"
  | "NPM_QUERY_UNEXPECTED_STATUS"
  | "NPM_QUERY_INVALID_RESPONSE"
  | "NPM_TARBALL_DOWNLOAD_FAILED";

export type NpmPackumentVersionDist = {
  readonly integrity?: string | undefined;
  readonly shasum?: string | undefined;
  readonly tarball?: string | undefined;
};

export type NpmPackumentVersionEntry = {
  readonly name?: string | undefined;
  readonly version: string;
  readonly dist: NpmPackumentVersionDist;
};

export type NpmPackumentQueryResult =
  | {
      readonly exists: false;
      readonly statusCode: 404;
      readonly packageName: string;
      readonly url: string;
      readonly distTags: Readonly<Record<string, string>>;
      readonly versions: Readonly<Record<string, NpmPackumentVersionEntry>>;
      readonly publishedSemvers: readonly string[];
      readonly highestPublishedSemver: undefined;
    }
  | {
      readonly exists: true;
      readonly statusCode: 200;
      readonly packageName: string;
      readonly url: string;
      readonly distTags: Readonly<Record<string, string>>;
      readonly versions: Readonly<Record<string, NpmPackumentVersionEntry>>;
      readonly publishedSemvers: readonly string[];
      readonly highestPublishedSemver: string | undefined;
    };

export type NpmTarballDownloadResult = {
  readonly statusCode: 200;
  readonly url: string;
  readonly bytes: Uint8Array;
  readonly byteLength: number;
  readonly sha512Integrity: string;
  readonly sha256: string;
};

export type FetchNpmPackumentOptions = {
  readonly registryUrl: string;
  readonly packageName: string;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type DownloadNpmTarballOptions = {
  readonly tarballUrl: string;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

export type NpmRegistryClientOptions = {
  readonly registryUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

/**
 * Structured error thrown when anonymous npm registry Packument queries or
 * tarball downloads fail, time out, or return malformed metadata.
 */
export class NpmRegistryError extends Error {
  readonly code: NpmRegistryErrorCode;
  readonly category: NpmRegistryErrorCategory;
  readonly statusCode: number | undefined;
  readonly url: string;

  constructor(options: {
    readonly code: NpmRegistryErrorCode;
    readonly category: NpmRegistryErrorCategory;
    readonly message: string;
    readonly statusCode?: number | undefined;
    readonly url: string;
    readonly cause?: unknown;
  }) {
    super(`[${options.code}] ${options.message}`, { cause: options.cause });
    this.name = "NpmRegistryError";
    this.code = options.code;
    this.category = options.category;
    this.statusCode = options.statusCode;
    this.url = options.url;
  }
}

export const DEFAULT_NPM_REGISTRY_URL = "https://registry.npmjs.org";
const DEFAULT_QUERY_TIMEOUT_MS = 15_000;
const DEFAULT_TARBALL_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return error.name === "TimeoutError" || error.name === "AbortError";
}

function normalizeRegistryBaseUrl(registryUrl: string): string {
  const trimmed = registryUrl.trim();
  if (trimmed.length === 0) {
    throw new RangeError("npm registryUrl must be non-empty.");
  }
  const parsed = new URL(trimmed);
  if (!parsed.pathname.endsWith("/")) {
    parsed.pathname = `${parsed.pathname}/`;
  }
  return parsed.toString();
}

function classifyHttpStatus(statusCode: number): {
  readonly code: NpmRegistryErrorCode;
  readonly category: NpmRegistryErrorCategory;
} {
  if (statusCode === 401 || statusCode === 403) {
    return { code: "NPM_QUERY_AUTH_REJECTED", category: "auth_rejected" };
  }
  if (statusCode === 408) {
    return { code: "NPM_QUERY_TIMEOUT", category: "timeout" };
  }
  if (statusCode === 429) {
    return { code: "NPM_QUERY_RATE_LIMITED", category: "rate_limited" };
  }
  if (statusCode >= 500 && statusCode <= 599) {
    return { code: "NPM_QUERY_SERVER_ERROR", category: "server_error" };
  }
  return {
    code: "NPM_QUERY_UNEXPECTED_STATUS",
    category: "unexpected_status",
  };
}

/** Returns true when `version` is a strict `X.Y.Z` release SemVer without prerelease or build metadata. */
export function isStrictReleaseSemver(version: string): boolean {
  return STRICT_RELEASE_SEMVER_PATTERN.test(version);
}

/** Parses a strict `X.Y.Z` release SemVer string into numeric components, or returns `undefined`. */
export function parseStrictReleaseSemver(
  version: string,
): StrictSemver | undefined {
  if (!STRICT_RELEASE_SEMVER_PATTERN.test(version)) {
    return undefined;
  }
  const [majorStr, minorStr, patchStr] = version.split(".");
  return {
    major: Number.parseInt(majorStr!, 10),
    minor: Number.parseInt(minorStr!, 10),
    patch: Number.parseInt(patchStr!, 10),
  };
}

/** Compares two strict `X.Y.Z` release SemVer strings (`-1`, `0`, or `1`). */
export function compareStrictSemver(left: string, right: string): -1 | 0 | 1 {
  const parsedLeft = parseStrictReleaseSemver(left);
  const parsedRight = parseStrictReleaseSemver(right);
  if (parsedLeft === undefined || parsedRight === undefined) {
    throw new RangeError(
      `Expected strict release SemVer strings for comparison, got '${left}' and '${right}'.`,
    );
  }
  if (parsedLeft.major !== parsedRight.major) {
    return parsedLeft.major < parsedRight.major ? -1 : 1;
  }
  if (parsedLeft.minor !== parsedRight.minor) {
    return parsedLeft.minor < parsedRight.minor ? -1 : 1;
  }
  if (parsedLeft.patch !== parsedRight.patch) {
    return parsedLeft.patch < parsedRight.patch ? -1 : 1;
  }
  return 0;
}

/**
 * Computes the highest strict release SemVer from an iterable of version keys
 * (ignoring any non-strict or prerelease keys), or `undefined` when empty.
 */
export function findHighestPublishedSemver(
  versions: Iterable<string>,
): string | undefined {
  let highest: string | undefined;
  for (const candidate of versions) {
    if (!isStrictReleaseSemver(candidate)) {
      continue;
    }
    if (highest === undefined || compareStrictSemver(candidate, highest) > 0) {
      highest = candidate;
    }
  }
  return highest;
}

/**
 * Selects the npm dist-tag for publishing `targetVersion`: uses `"latest"` when
 * no higher strict SemVer is already published, and `"release-<major>.<minor>"`
 * when backporting an older release so `"latest"` never regresses.
 */
export function computeNpmReleaseDistTag(
  targetVersion: string,
  highestPublishedSemver: string | undefined,
): string {
  const parsed = parseStrictReleaseSemver(targetVersion);
  if (parsed === undefined) {
    throw new RangeError(
      `Expected strict release SemVer for targetVersion, got '${targetVersion}'.`,
    );
  }
  if (
    highestPublishedSemver === undefined ||
    compareStrictSemver(targetVersion, highestPublishedSemver) >= 0
  ) {
    return "latest";
  }
  return `release-${String(parsed.major)}.${String(parsed.minor)}`;
}

/**
 * Anonymously queries an npm package Packument (`GET /<encodedPackage>`) without
 * sending authentication headers, precisely classifying 404, 200, 401/403, 429,
 * 5xx, and timeouts.
 */
export async function fetchNpmPackument(
  options: FetchNpmPackumentOptions,
): Promise<NpmPackumentQueryResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const baseUrl = normalizeRegistryBaseUrl(options.registryUrl);
  const url = new URL(
    encodeURIComponent(options.packageName),
    baseUrl,
  ).toString();

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new NpmRegistryError({
        code: "NPM_QUERY_TIMEOUT",
        category: "timeout",
        url,
        message: `Timed out after ${String(timeoutMs)}ms querying npm Packument for '${options.packageName}' at ${url}.`,
        cause: error,
      });
    }
    throw new NpmRegistryError({
      code: "NPM_QUERY_NETWORK_ERROR",
      category: "network_error",
      url,
      message: `Network error querying npm Packument for '${options.packageName}' at ${url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  if (response.status === 404) {
    return {
      exists: false,
      statusCode: 404,
      packageName: options.packageName,
      url,
      distTags: {},
      versions: {},
      publishedSemvers: [],
      highestPublishedSemver: undefined,
    };
  }

  if (response.status !== 200) {
    const classified = classifyHttpStatus(response.status);
    throw new NpmRegistryError({
      code: classified.code,
      category: classified.category,
      statusCode: response.status,
      url,
      message: `Anonymous npm Packument query for '${options.packageName}' returned HTTP ${String(response.status)} (${url}).`,
    });
  }

  let parsedBody: unknown;
  try {
    parsedBody = (await response.json()) as unknown;
  } catch (error) {
    throw new NpmRegistryError({
      code: "NPM_QUERY_INVALID_RESPONSE",
      category: "invalid_response",
      statusCode: response.status,
      url,
      message: `Invalid JSON in npm Packument response for '${options.packageName}' at ${url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  if (!isRecord(parsedBody)) {
    throw new NpmRegistryError({
      code: "NPM_QUERY_INVALID_RESPONSE",
      category: "invalid_response",
      statusCode: response.status,
      url,
      message: `Expected JSON object in npm Packument response for '${options.packageName}' at ${url}.`,
    });
  }

  const distTags: Record<string, string> = {};
  if (parsedBody["dist-tags"] !== undefined) {
    if (!isRecord(parsedBody["dist-tags"])) {
      throw new NpmRegistryError({
        code: "NPM_QUERY_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: response.status,
        url,
        message: `Invalid dist-tags object in npm Packument for '${options.packageName}'.`,
      });
    }
    for (const [tag, value] of Object.entries(parsedBody["dist-tags"])) {
      if (typeof value === "string") {
        distTags[tag] = value;
      }
    }
  }

  const versions: Record<string, NpmPackumentVersionEntry> = {};
  if (parsedBody.versions !== undefined) {
    if (!isRecord(parsedBody.versions)) {
      throw new NpmRegistryError({
        code: "NPM_QUERY_INVALID_RESPONSE",
        category: "invalid_response",
        statusCode: response.status,
        url,
        message: `Invalid versions map in npm Packument for '${options.packageName}'.`,
      });
    }
    for (const [verKey, verValue] of Object.entries(parsedBody.versions)) {
      if (!isRecord(verValue)) {
        continue;
      }
      const distRaw = isRecord(verValue.dist) ? verValue.dist : {};
      versions[verKey] = {
        ...(typeof verValue.name === "string" ? { name: verValue.name } : {}),
        version:
          typeof verValue.version === "string" ? verValue.version : verKey,
        dist: {
          ...(typeof distRaw.integrity === "string"
            ? { integrity: distRaw.integrity }
            : {}),
          ...(typeof distRaw.shasum === "string"
            ? { shasum: distRaw.shasum }
            : {}),
          ...(typeof distRaw.tarball === "string"
            ? { tarball: distRaw.tarball }
            : {}),
        },
      };
    }
  }

  const publishedSemvers = Object.keys(versions)
    .filter((key) => isStrictReleaseSemver(key))
    .toSorted(compareStrictSemver);
  const highestPublishedSemver = publishedSemvers.at(-1);

  return {
    exists: true,
    statusCode: 200,
    packageName: options.packageName,
    url,
    distTags,
    versions,
    publishedSemvers,
    highestPublishedSemver,
  };
}

/**
 * Anonymously downloads an npm tarball and computes its byte length,
 * SHA-512 SRI integrity string, and SHA-256 digest.
 */
export async function downloadNpmTarball(
  options: DownloadNpmTarballOptions,
): Promise<NpmTarballDownloadResult> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TARBALL_TIMEOUT_MS;
  const url = options.tarballUrl;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        accept: "application/octet-stream",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new NpmRegistryError({
        code: "NPM_QUERY_TIMEOUT",
        category: "timeout",
        url,
        message: `Timed out after ${String(timeoutMs)}ms downloading npm tarball from ${url}.`,
        cause: error,
      });
    }
    throw new NpmRegistryError({
      code: "NPM_TARBALL_DOWNLOAD_FAILED",
      category: "network_error",
      url,
      message: `Network error downloading npm tarball from ${url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  if (response.status !== 200) {
    const classified = classifyHttpStatus(response.status);
    throw new NpmRegistryError({
      code: "NPM_TARBALL_DOWNLOAD_FAILED",
      category: classified.category,
      statusCode: response.status,
      url,
      message: `Anonymous npm tarball download from ${url} failed with HTTP ${String(response.status)}.`,
    });
  }

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new NpmRegistryError({
        code: "NPM_QUERY_TIMEOUT",
        category: "timeout",
        statusCode: response.status,
        url,
        message: `Timed out reading npm tarball response body from ${url}.`,
        cause: error,
      });
    }
    throw new NpmRegistryError({
      code: "NPM_TARBALL_DOWNLOAD_FAILED",
      category: "tarball_download_failed",
      statusCode: response.status,
      url,
      message: `Failed reading npm tarball body from ${url}: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }

  return {
    statusCode: 200,
    url,
    bytes,
    byteLength: bytes.byteLength,
    sha512Integrity: computeSha512Sri(bytes),
    sha256: computeSha256(bytes),
  };
}

/**
 * Lightweight anonymous npm HTTP registry client shared across public consumer
 * verification and publication state machines.
 */
export class NpmRegistryClient {
  readonly registryUrl: string;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;

  constructor(options?: NpmRegistryClientOptions) {
    this.registryUrl = normalizeRegistryBaseUrl(
      options?.registryUrl ?? DEFAULT_NPM_REGISTRY_URL,
    );
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  }

  async fetchPackument(
    packageName: string,
    timeoutMs = this.timeoutMs,
  ): Promise<NpmPackumentQueryResult> {
    return await fetchNpmPackument({
      registryUrl: this.registryUrl,
      packageName,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }

  async downloadTarball(
    tarballUrl: string,
    timeoutMs = Math.max(this.timeoutMs, DEFAULT_TARBALL_TIMEOUT_MS),
  ): Promise<NpmTarballDownloadResult> {
    return await downloadNpmTarball({
      tarballUrl,
      timeoutMs,
      fetchImpl: this.fetchImpl,
    });
  }
}
