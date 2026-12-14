import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  buildSafeAttachmentExportPath,
  hubDiagnosticsSchema,
  hubExportJsonlQuerySchema,
  hubExportRecordSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  isSafeRelativeExportPath,
  transcriptRecordSchema,
  type AgentSessionSummaryStatus,
  type HubDiagnostics,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodesResponse,
  type HubSessionDetailResponse,
  type HubSessionsResponse,
  type HubTurnDetailResponse,
  type TranscriptRecord,
} from "@star/protocol";
import type { z } from "zod";

import {
  createAbortedFailure,
  formatHubErrorDetail,
  formatHubValidationIssues,
  isAbortError,
  mapHubRequestException,
  readHubHttpFailure,
  resolveHubConnection,
  type HubCliDependencies,
  type HubClient,
  type HubConnectionFailure,
} from "../rpc/hub-client.ts";

export type HubQueryResult<T> =
  | { readonly kind: "ok"; readonly data: T }
  | HubConnectionFailure;

type ConnectionInput = {
  readonly hubUrl?: string | undefined;
  readonly token?: string | undefined;
};

type PendingInlineAttachment = {
  readonly attachmentId: string;
  readonly relativeExportPath: string;
  readonly stagedPath: string;
  readonly byteLength?: number;
  readonly sha256?: string;
};

function getErrnoCode(error: unknown): string | undefined {
  if (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
  ) {
    return error.code;
  }
  return undefined;
}

function exportFailed(message: string): {
  readonly ok: false;
  readonly failure: HubConnectionFailure;
} {
  return {
    ok: false,
    failure: { kind: "failure", code: "EXPORT_FAILED", message },
  };
}

function lstatSafe(targetPath: string): Stats | undefined {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if (getErrnoCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function findSymlinkOrEscapeInsideDir(
  dirPath: string,
  realExportRoot: string,
): string | undefined {
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const childPath = path.join(dirPath, entry.name);
    if (entry.isSymbolicLink()) {
      return childPath;
    }
    if (entry.isDirectory()) {
      const realChild = realpathSync(childPath);
      if (!realChild.startsWith(`${realExportRoot}${path.sep}`)) {
        return childPath;
      }
      const nested = findSymlinkOrEscapeInsideDir(childPath, realExportRoot);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return undefined;
}

function validateExportDestination(
  resolvedOutDir: string,
  cwd: string,
):
  | { readonly ok: true; readonly existingAncestor: string }
  | { readonly ok: false; readonly failure: HubConnectionFailure } {
  const parsedRoot = path.parse(resolvedOutDir).root;
  if (resolvedOutDir === parsedRoot) {
    return exportFailed(
      `Export destination '${resolvedOutDir}' cannot be a filesystem root.`,
    );
  }

  const resolvedCwd = path.resolve(cwd);
  const resolvedTmp = path.resolve(tmpdir());
  const trustBase = resolvedOutDir.startsWith(`${resolvedCwd}${path.sep}`)
    ? resolvedCwd
    : resolvedOutDir.startsWith(`${resolvedTmp}${path.sep}`)
      ? resolvedTmp
      : parsedRoot;

  // Check every existing ancestor strictly between trustBase and resolvedOutDir.
  const parentDir = path.dirname(resolvedOutDir);
  if (
    parentDir !== trustBase &&
    parentDir.startsWith(`${trustBase}${path.sep}`)
  ) {
    const relFromTrust = path.relative(trustBase, parentDir);
    let cursor = trustBase;
    for (const seg of relFromTrust.split(path.sep)) {
      if (seg.length === 0) {
        continue;
      }
      cursor = path.join(cursor, seg);
      const stat = lstatSafe(cursor);
      if (stat === undefined) {
        break;
      }
      if (stat.isSymbolicLink()) {
        return exportFailed(
          `Export destination parent '${cursor}' must not traverse a symbolic link.`,
        );
      }
      if (!stat.isDirectory()) {
        return exportFailed(
          `Export destination parent '${cursor}' exists and is not a directory.`,
        );
      }
    }
  }

  // Locate the deepest existing ancestor of resolvedOutDir for safe sibling staging.
  let existingAncestor = parentDir;
  while (true) {
    const stat = lstatSafe(existingAncestor);
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        return exportFailed(
          `Export destination parent '${existingAncestor}' must not traverse a symbolic link.`,
        );
      }
      if (!stat.isDirectory()) {
        return exportFailed(
          `Export destination parent '${existingAncestor}' exists and is not a directory.`,
        );
      }
      break;
    }
    const nextParent = path.dirname(existingAncestor);
    if (nextParent === existingAncestor) {
      return exportFailed(
        `Unable to locate an existing parent directory for '${resolvedOutDir}'.`,
      );
    }
    existingAncestor = nextParent;
  }

  const destStat = lstatSafe(resolvedOutDir);
  if (destStat !== undefined) {
    if (destStat.isSymbolicLink()) {
      return exportFailed(
        `Export destination '${resolvedOutDir}' must not be a symbolic link.`,
      );
    }
    if (!destStat.isDirectory()) {
      return exportFailed(
        `Export destination '${resolvedOutDir}' exists and is not a directory.`,
      );
    }

    const realOutDir = realpathSync(resolvedOutDir);
    const existingTranscript = path.join(resolvedOutDir, "transcript.jsonl");
    const transcriptStat = lstatSafe(existingTranscript);
    if (transcriptStat !== undefined) {
      if (transcriptStat.isSymbolicLink()) {
        return exportFailed(
          `Existing export file '${existingTranscript}' must not be a symbolic link.`,
        );
      }
      if (transcriptStat.isDirectory()) {
        return exportFailed(
          `Existing export path '${existingTranscript}' is a directory instead of a file.`,
        );
      }
    }

    const existingAttachments = path.join(resolvedOutDir, "attachments");
    const attStat = lstatSafe(existingAttachments);
    if (attStat !== undefined) {
      if (attStat.isSymbolicLink()) {
        return exportFailed(
          `Export subdirectory '${existingAttachments}' must not be a symbolic link.`,
        );
      }
      if (!attStat.isDirectory()) {
        return exportFailed(
          `Export path '${existingAttachments}' exists and is not a directory.`,
        );
      }
      const realAttDir = realpathSync(existingAttachments);
      if (!realAttDir.startsWith(`${realOutDir}${path.sep}`)) {
        return exportFailed(
          `Export subdirectory '${existingAttachments}' resolves outside '${resolvedOutDir}'.`,
        );
      }
      const nestedSymlink = findSymlinkOrEscapeInsideDir(
        existingAttachments,
        realOutDir,
      );
      if (nestedSymlink !== undefined) {
        return exportFailed(
          `Export path '${nestedSymlink}' must not be a symbolic link or escape '${resolvedOutDir}'.`,
        );
      }
    }
  }

  return { ok: true, existingAncestor };
}

function ensureMissingParentDirs(parentDir: string): readonly string[] {
  const missing: string[] = [];
  let cursor = parentDir;
  while (lstatSafe(cursor) === undefined) {
    missing.push(cursor);
    const up = path.dirname(cursor);
    if (up === cursor) {
      break;
    }
    cursor = up;
  }
  if (missing.length > 0) {
    mkdirSync(parentDir, { recursive: true });
  }
  return missing;
}

function cleanupEmptyCreatedDirs(dirsBottomUp: readonly string[]): void {
  for (const dir of dirsBottomUp) {
    try {
      rmdirSync(dir);
    } catch {
      // Directory is non-empty or already removed.
    }
  }
}

function replaceExportItemsInsideExistingDir(options: {
  readonly stagingDir: string;
  readonly outDir: string;
  readonly backupDir: string;
}): void {
  const { stagingDir, outDir, backupDir } = options;
  const targetTranscript = path.join(outDir, "transcript.jsonl");
  const targetAttachments = path.join(outDir, "attachments");
  const stagedTranscript = path.join(stagingDir, "transcript.jsonl");
  const stagedAttachments = path.join(stagingDir, "attachments");
  const backupTranscript = path.join(backupDir, "transcript.jsonl");
  const backupAttachments = path.join(backupDir, "attachments");

  mkdirSync(backupDir, { recursive: true });
  let movedOldTranscript = false;
  let movedOldAttachments = false;
  let movedNewAttachments = false;

  try {
    if (lstatSafe(targetTranscript) !== undefined) {
      renameSync(targetTranscript, backupTranscript);
      movedOldTranscript = true;
    }
    if (lstatSafe(targetAttachments) !== undefined) {
      renameSync(targetAttachments, backupAttachments);
      movedOldAttachments = true;
    }
    if (lstatSafe(stagedAttachments) !== undefined) {
      renameSync(stagedAttachments, targetAttachments);
      movedNewAttachments = true;
    }
    renameSync(stagedTranscript, targetTranscript);
  } catch (error) {
    if (movedNewAttachments && lstatSafe(targetAttachments) !== undefined) {
      try {
        renameSync(targetAttachments, stagedAttachments);
      } catch {
        // Best-effort rollback.
      }
    }
    if (movedOldAttachments && lstatSafe(backupAttachments) !== undefined) {
      try {
        renameSync(backupAttachments, targetAttachments);
      } catch {
        // Best-effort rollback.
      }
    }
    if (movedOldTranscript && lstatSafe(backupTranscript) !== undefined) {
      try {
        renameSync(backupTranscript, targetTranscript);
      } catch {
        // Best-effort rollback.
      }
    }
    throw error;
  }
}

function requestInit(
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal | undefined,
) {
  return {
    headers,
    ...(signal !== undefined ? { init: { signal } } : {}),
  };
}

async function withHubRequest<T>(
  deps: HubCliDependencies,
  connInput: ConnectionInput,
  run: (ctx: {
    readonly client: HubClient;
    readonly baseUrl: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal | undefined;
  }) => Promise<HubQueryResult<T>>,
): Promise<HubQueryResult<T>> {
  const conn = resolveHubConnection({
    hubUrl: connInput.hubUrl,
    token: connInput.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    return await run({
      client: conn.client,
      baseUrl: conn.baseUrl,
      headers: conn.headers,
      signal: deps.signal,
    });
  } catch (error) {
    return mapHubRequestException(error, conn.baseUrl, deps.signal);
  }
}

async function parseHubJsonResponse<Schema extends z.ZodType>(options: {
  readonly response: {
    readonly status: number;
    readonly body?: { cancel(): Promise<unknown> } | null;
    text(): Promise<string>;
    json(): Promise<unknown>;
  };
  readonly baseUrl: string;
  readonly signal: AbortSignal | undefined;
  readonly schema: Schema;
}): Promise<HubQueryResult<z.output<Schema>>> {
  const { response, baseUrl, signal, schema } = options;
  if (response.status !== 200) {
    return readHubHttpFailure(response, baseUrl, signal);
  }
  let rawText: string;
  try {
    rawText = await response.text();
  } catch (error) {
    return mapHubRequestException(error, baseUrl, signal);
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return {
      kind: "failure",
      code: "INVALID_RESPONSE",
      statusCode: 200,
      message: `Hub at '${baseUrl}' returned invalid JSON in HTTP 200 response: ${formatHubErrorDetail(error)}`,
    };
  }
  const validated = schema.safeParse(parsedJson);
  if (!validated.success) {
    const issueSummary = formatHubValidationIssues(
      validated.error.issues.slice(0, 3),
      "root",
    );
    return {
      kind: "failure",
      code: "INVALID_RESPONSE",
      statusCode: 200,
      message: `Hub at '${baseUrl}' returned an unexpected HTTP 200 payload (${issueSummary || "schema validation failed"}).`,
    };
  }
  return { kind: "ok", data: validated.data };
}

function cleanupTempFiles(paths: readonly string[]): void {
  for (const filePath of paths) {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // Best-effort staging cleanup.
    }
  }
}

async function streamAttachmentToTempFile(options: {
  readonly client: HubClient;
  readonly baseUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal | undefined;
  readonly attachmentId: string;
  readonly tempPath: string;
  readonly expectedByteLength?: number | undefined;
  readonly expectedSha256?: string | undefined;
  readonly writeErrorCode?: "WRITE_FAILED" | "EXPORT_FAILED" | undefined;
}): Promise<
  | {
      readonly ok: true;
      readonly byteLength: number;
      readonly sha256: string;
    }
  | { readonly ok: false; readonly failure: HubConnectionFailure }
> {
  const writeErrorCode = options.writeErrorCode ?? "EXPORT_FAILED";
  let response: Awaited<
    ReturnType<HubClient["api"]["v1"]["attachments"][":attachmentId"]["$get"]>
  >;
  try {
    response = await options.client.api.v1.attachments[":attachmentId"].$get(
      { param: { attachmentId: options.attachmentId } },
      requestInit(options.headers, options.signal),
    );
  } catch (error) {
    return {
      ok: false,
      failure: mapHubRequestException(error, options.baseUrl, options.signal),
    };
  }

  if (response.status !== 200) {
    return {
      ok: false,
      failure: await readHubHttpFailure(
        response,
        options.baseUrl,
        options.signal,
      ),
    };
  }
  if (options.signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    return {
      ok: false,
      failure: createAbortedFailure(options.baseUrl),
    };
  }
  if (response.body === null) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' returned an empty response body.`,
      },
    };
  }

  const contentLengthRaw = response.headers.get("content-length")?.trim();
  let declaredContentLength: number | undefined;
  if (contentLengthRaw !== undefined && contentLengthRaw.length > 0) {
    if (!/^\d+$/u.test(contentLengthRaw)) {
      await response.body.cancel().catch(() => {});
      return {
        ok: false,
        failure: {
          kind: "failure",
          code: "EXPORT_FAILED",
          message: `Attachment '${options.attachmentId}' returned invalid Content-Length '${contentLengthRaw}'.`,
        },
      };
    }
    declaredContentLength = Number(contentLengthRaw);
    if (
      options.expectedByteLength !== undefined &&
      declaredContentLength !== options.expectedByteLength
    ) {
      await response.body.cancel().catch(() => {});
      return {
        ok: false,
        failure: {
          kind: "failure",
          code: "EXPORT_FAILED",
          message: `Attachment '${options.attachmentId}' Content-Length (${String(declaredContentLength)}) does not match expected byteLength (${String(options.expectedByteLength)}).`,
        },
      };
    }
  }

  const headerSha256 = response.headers
    .get("x-content-sha256")
    ?.trim()
    .toLowerCase();
  const normalizedExpectedSha = options.expectedSha256?.trim().toLowerCase();
  if (
    headerSha256 !== undefined &&
    headerSha256.length > 0 &&
    normalizedExpectedSha !== undefined &&
    headerSha256 !== normalizedExpectedSha
  ) {
    await response.body.cancel().catch(() => {});
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' X-Content-Sha256 (${headerSha256}) does not match expected sha256 (${normalizedExpectedSha}).`,
      },
    };
  }

  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let bytesWritten = 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    mkdirSync(path.dirname(options.tempPath), { recursive: true });
    handle = await open(options.tempPath, "w");
  } catch (error) {
    await reader.cancel().catch(() => {});
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: writeErrorCode,
        message: `Failed to open '${options.tempPath}' for attachment '${options.attachmentId}': ${formatHubErrorDetail(error)}`,
      },
    };
  }

  try {
    while (true) {
      if (options.signal?.aborted) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          failure: createAbortedFailure(options.baseUrl),
        };
      }
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          failure:
            options.signal?.aborted || isAbortError(error)
              ? createAbortedFailure(options.baseUrl)
              : {
                  kind: "failure",
                  code: "EXPORT_FAILED",
                  message: `Attachment '${options.attachmentId}' stream interrupted: ${formatHubErrorDetail(error)}`,
                },
        };
      }
      if (chunk.done) {
        break;
      }
      if (chunk.value !== undefined && chunk.value.byteLength > 0) {
        hash.update(chunk.value);
        try {
          await handle.write(chunk.value, 0, chunk.value.byteLength);
        } catch (error) {
          await reader.cancel().catch(() => {});
          return {
            ok: false,
            failure: {
              kind: "failure",
              code: writeErrorCode,
              message: `Failed to write attachment '${options.attachmentId}' to '${options.tempPath}': ${formatHubErrorDetail(error)}`,
            },
          };
        }
        bytesWritten += chunk.value.byteLength;
      }
    }
  } finally {
    await handle.close().catch(() => {});
  }

  if (options.signal?.aborted) {
    return {
      ok: false,
      failure: createAbortedFailure(options.baseUrl),
    };
  }

  const actualSha256 = hash.digest("hex");

  if (
    declaredContentLength !== undefined &&
    bytesWritten !== declaredContentLength
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' stream truncated: received ${String(bytesWritten)} of ${String(declaredContentLength)} bytes.`,
      },
    };
  }
  if (
    options.expectedByteLength !== undefined &&
    bytesWritten !== options.expectedByteLength
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' size mismatch: received ${String(bytesWritten)} bytes, expected ${String(options.expectedByteLength)}.`,
      },
    };
  }
  if (
    headerSha256 !== undefined &&
    headerSha256.length > 0 &&
    actualSha256 !== headerSha256
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' SHA-256 mismatch against X-Content-Sha256.`,
      },
    };
  }
  if (
    normalizedExpectedSha !== undefined &&
    actualSha256 !== normalizedExpectedSha
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' SHA-256 mismatch against transcript metadata.`,
      },
    };
  }

  return { ok: true, byteLength: bytesWritten, sha256: actualSha256 };
}

/** Queries `GET /api/v1/nodes` via `hc<HubApi>`. */
export async function executeNodesCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubNodesResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.nodes.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubNodesResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/nodes/:nodeId` via `hc<HubApi>`. */
export async function executeNodeCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & { readonly nodeId: string },
): Promise<HubQueryResult<HubNodeDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.nodes[":nodeId"].$get(
        { param: { nodeId: input.nodeId } },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubNodeDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/models` via `hc<HubApi>` preserving multi-slash model IDs. */
export async function executeModelsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly harness?: string | undefined;
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubModelsResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.models.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.provider !== undefined
              ? { provider: input.provider }
              : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubModelsResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/sessions` via `hc<HubApi>`. */
export async function executeSessionsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly node?: string | undefined;
    readonly status?: AgentSessionSummaryStatus | undefined;
    readonly harness?: string | undefined;
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubSessionsResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.sessions.$get(
        {
          query: {
            ...(input.node !== undefined ? { nodeId: input.node } : {}),
            ...(input.status !== undefined
              ? { summaryStatus: input.status }
              : {}),
            ...(input.harness !== undefined ? { harness: input.harness } : {}),
            ...(input.provider !== undefined
              ? { provider: input.provider }
              : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubSessionsResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/sessions/:sessionId` via `hc<HubApi>`. */
export async function executeSessionCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly sessionId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubSessionDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.sessions[":sessionId"].$get(
        {
          param: { sessionId: input.sessionId },
          query: {
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubSessionDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/turns/:turnId` via `hc<HubApi>`. */
export async function executeTurnCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly turnId: string;
    readonly cursor?: string | undefined;
    readonly limit?: string | undefined;
  },
): Promise<HubQueryResult<HubTurnDetailResponse>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.turns[":turnId"].$get(
        {
          param: { turnId: input.turnId },
          query: {
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.limit !== undefined ? { limit: input.limit } : {}),
          },
        },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubTurnDetailResponseSchema,
      });
    },
  );
}

/** Queries `GET /api/v1/transcript-entries/:entryId` via `hc<HubApi>`. */
export async function executeEntryCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & { readonly entryId: string },
): Promise<HubQueryResult<TranscriptRecord>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1["transcript-entries"][":entryId"].$get(
        { param: { entryId: input.entryId } },
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: transcriptRecordSchema,
      });
    },
  );
}

/** Downloads an inline attachment via `GET /api/v1/attachments/:attachmentId` with byte & SHA-256 verification. */
export async function executeAttachmentCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly attachmentId: string;
    readonly out: string;
  },
): Promise<
  HubQueryResult<{
    readonly attachmentId: string;
    readonly outPath: string;
    readonly byteLength: number;
    readonly sha256: string;
  }>
> {
  const outPath = path.resolve(deps.cwd, input.out);
  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  try {
    const existingStat = lstatSafe(outPath);
    if (existingStat !== undefined) {
      if (existingStat.isSymbolicLink()) {
        return {
          kind: "failure",
          code: "WRITE_FAILED",
          message: `Attachment destination '${outPath}' must not be a symbolic link.`,
        };
      }
      if (existingStat.isDirectory()) {
        return {
          kind: "failure",
          code: "WRITE_FAILED",
          message: `Attachment destination '${outPath}' is a directory; pass a file path to --out.`,
        };
      }
    }
    const parentStat = lstatSafe(path.dirname(outPath));
    if (parentStat !== undefined && !parentStat.isDirectory()) {
      return {
        kind: "failure",
        code: "WRITE_FAILED",
        message: `Attachment destination parent '${path.dirname(outPath)}' is not a directory.`,
      };
    }
  } catch (error) {
    return {
      kind: "failure",
      code: "WRITE_FAILED",
      message: `Cannot inspect attachment destination '${outPath}': ${formatHubErrorDetail(error)}`,
    };
  }

  const tempPath = `${outPath}.tmp-${String(process.pid)}-${randomUUID()}`;
  const streamed = await streamAttachmentToTempFile({
    client: conn.client,
    baseUrl: conn.baseUrl,
    headers: conn.headers,
    signal: deps.signal,
    attachmentId: input.attachmentId,
    tempPath,
    writeErrorCode: "WRITE_FAILED",
  });
  if (!streamed.ok) {
    cleanupTempFiles([tempPath]);
    return streamed.failure;
  }

  if (deps.signal?.aborted) {
    cleanupTempFiles([tempPath]);
    return createAbortedFailure(conn.baseUrl);
  }

  try {
    renameSync(tempPath, outPath);
    return {
      kind: "ok",
      data: {
        attachmentId: input.attachmentId,
        outPath,
        byteLength: streamed.byteLength,
        sha256: streamed.sha256,
      },
    };
  } catch (error) {
    cleanupTempFiles([tempPath]);
    return {
      kind: "failure",
      code: "WRITE_FAILED",
      message: `Failed to write attachment '${input.attachmentId}' to '${outPath}': ${formatHubErrorDetail(error)}`,
    };
  }
}

/** Queries `GET /api/v1/diagnostics` via `hc<HubApi>`. */
export async function executeDiagnosticsCommand(
  deps: HubCliDependencies,
  input: ConnectionInput,
): Promise<HubQueryResult<HubDiagnostics>> {
  return withHubRequest(
    deps,
    input,
    async ({ client, baseUrl, headers, signal }) => {
      const res = await client.api.v1.diagnostics.$get(
        undefined,
        requestInit(headers, signal),
      );
      return parseHubJsonResponse({
        response: res,
        baseUrl,
        signal,
        schema: hubDiagnosticsSchema,
      });
    },
  );
}

export type ExportCommandData = {
  readonly outDir: string;
  readonly transcriptPath: string;
  readonly recordsCount: number;
  readonly gapsCount: number;
  readonly inlineAttachmentsDownloaded: number;
  readonly externalReferencesCount: number;
  readonly totalAttachmentBytes: number;
  readonly attachmentPaths: readonly string[];
};

/**
 * Incrementally streams `GET /api/v1/export/jsonl` to disk, downloads each
 * inline attachment via `GET /api/v1/attachments/:attachmentId` with byte/hash
 * verification, preserves external references without fetching them, and commits
 * files atomically only after full completion.
 */
export async function executeExportCommand(
  deps: HubCliDependencies,
  input: ConnectionInput & {
    readonly out: string;
    readonly node?: string | undefined;
    readonly session?: string | undefined;
    readonly from?: string | undefined;
    readonly to?: string | undefined;
  },
): Promise<HubQueryResult<ExportCommandData>> {
  const parsedQuery = hubExportJsonlQuerySchema.safeParse({
    ...(input.node !== undefined ? { nodeId: input.node } : {}),
    ...(input.session !== undefined ? { sessionId: input.session } : {}),
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(input.to !== undefined ? { to: input.to } : {}),
  });
  if (!parsedQuery.success) {
    const issueMsg = formatHubValidationIssues(parsedQuery.error.issues);
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: issueMsg || "Invalid export query parameters.",
    };
  }

  const conn = resolveHubConnection({
    hubUrl: input.hubUrl,
    token: input.token,
    env: deps.env,
  });
  if (!conn.ok) {
    return conn.failure;
  }

  const outDir = path.resolve(deps.cwd, input.out);
  const initialValidation = validateExportDestination(outDir, deps.cwd);
  if (!initialValidation.ok) {
    return initialValidation.failure;
  }

  let exportResponse: Awaited<
    ReturnType<HubClient["api"]["v1"]["export"]["jsonl"]["$get"]>
  >;
  try {
    exportResponse = await conn.client.api.v1.export.jsonl.$get(
      {
        query: parsedQuery.data,
      },
      requestInit(conn.headers, deps.signal),
    );
  } catch (error) {
    return mapHubRequestException(error, conn.baseUrl, deps.signal);
  }

  if (exportResponse.status !== 200) {
    return readHubHttpFailure(exportResponse, conn.baseUrl, deps.signal);
  }
  if (deps.signal?.aborted) {
    await exportResponse.body?.cancel().catch(() => {});
    return createAbortedFailure(conn.baseUrl);
  }
  const mediaType = exportResponse.headers
    .get("content-type")
    ?.split(";")[0]
    ?.trim()
    .toLowerCase();
  if (
    mediaType !== "application/x-ndjson" &&
    mediaType !== "application/ndjson" &&
    mediaType !== "application/jsonl"
  ) {
    await exportResponse.body?.cancel().catch(() => {});
    const contentTypeDetail =
      mediaType !== undefined && mediaType.length > 0
        ? `unexpected Content-Type '${mediaType}'`
        : "missing Content-Type";
    return {
      kind: "failure",
      code: "INVALID_RESPONSE",
      statusCode: 200,
      message: `Hub at '${conn.baseUrl}' returned ${contentTypeDetail} for NDJSON export.`,
    };
  }
  if (exportResponse.body === null) {
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: "Hub export endpoint returned an empty response body.",
    };
  }

  const outParentDir = path.dirname(outDir);
  const stagingParent =
    lstatSafe(outParentDir) !== undefined
      ? outParentDir
      : initialValidation.existingAncestor;
  let stagingDir: string;
  try {
    stagingDir = mkdtempSync(path.join(stagingParent, ".star-hub-export-"));
    const realStagingParent = realpathSync(stagingParent);
    const realStagingDir = realpathSync(stagingDir);
    if (!realStagingDir.startsWith(`${realStagingParent}${path.sep}`)) {
      rmSync(stagingDir, { recursive: true, force: true });
      return {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Staging directory '${stagingDir}' resolved outside '${stagingParent}'.`,
      };
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Failed to create staging directory for export: ${detail}`,
    };
  }

  const stagedJsonlPath = path.join(stagingDir, "transcript.jsonl");
  const finalJsonlPath = path.join(outDir, "transcript.jsonl");
  let stagingConsumed = false;
  let backupDir: string | undefined;
  let createdParents: readonly string[] = [];

  const inlineAttachments = new Map<string, PendingInlineAttachment>();
  const usedRelativePaths = new Map<string, string>();
  let recordsCount = 0;
  let gapsCount = 0;
  let externalReferencesCount = 0;

  const reader = exportResponse.body.getReader();
  const decoder = new TextDecoder("utf8", { fatal: true });
  let pendingLine = "";
  let jsonlHandle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    jsonlHandle = await open(stagedJsonlPath, "w");

    const processLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        throw new Error("Encountered unexpected empty line in NDJSON stream.");
      }
      const parsedJson: unknown = JSON.parse(line);
      const record = hubExportRecordSchema.parse(parsedJson);
      let lineToWrite = line;

      if (record.attachment !== undefined) {
        if (record.attachment.delivery === "external_reference") {
          externalReferencesCount += 1;
        } else {
          const relPath =
            record.attachment.relativeExportPath ??
            buildSafeAttachmentExportPath(
              record.attachment.attachmentId,
              record.attachment.originalName,
            );
          if (!isSafeRelativeExportPath(relPath)) {
            throw new Error(
              `Unsafe relativeExportPath '${relPath}' for attachment '${record.attachment.attachmentId}'.`,
            );
          }
          const stagedAttPath = path.resolve(stagingDir, relPath);
          if (!stagedAttPath.startsWith(`${stagingDir}${path.sep}`)) {
            throw new Error(
              `Resolved attachment path '${stagedAttPath}' escapes staging directory '${stagingDir}'.`,
            );
          }

          for (const [existingRelPath, existingOwner] of usedRelativePaths) {
            if (existingOwner === record.attachment.attachmentId) {
              continue;
            }
            if (
              existingRelPath === relPath ||
              relPath.startsWith(`${existingRelPath}/`) ||
              existingRelPath.startsWith(`${relPath}/`)
            ) {
              throw new Error(
                `Conflicting relativeExportPath '${relPath}' vs '${existingRelPath}' across attachments '${existingOwner}' and '${record.attachment.attachmentId}'.`,
              );
            }
          }
          usedRelativePaths.set(relPath, record.attachment.attachmentId);

          const prevAtt = inlineAttachments.get(record.attachment.attachmentId);
          if (prevAtt !== undefined) {
            if (
              prevAtt.relativeExportPath !== relPath ||
              prevAtt.byteLength !== record.attachment.byteLength ||
              prevAtt.sha256 !== record.attachment.sha256
            ) {
              throw new Error(
                `Conflicting attachment metadata for '${record.attachment.attachmentId}'.`,
              );
            }
          } else {
            inlineAttachments.set(record.attachment.attachmentId, {
              attachmentId: record.attachment.attachmentId,
              relativeExportPath: relPath,
              stagedPath: stagedAttPath,
              ...(record.attachment.byteLength !== undefined
                ? { byteLength: record.attachment.byteLength }
                : {}),
              ...(record.attachment.sha256 !== undefined
                ? { sha256: record.attachment.sha256 }
                : {}),
            });
          }

          if (record.attachment.relativeExportPath === undefined) {
            lineToWrite = JSON.stringify({
              ...record,
              attachment: {
                ...record.attachment,
                relativeExportPath: relPath,
              },
            });
          }
        }
      }

      await jsonlHandle!.write(`${lineToWrite}\n`, undefined, "utf8");
      recordsCount += 1;
      if (record.kind === "gap" || record.completeness === "missing_gap") {
        gapsCount += 1;
      }
    };

    while (true) {
      if (deps.signal?.aborted) {
        throw new DOMException("Export aborted by signal.", "AbortError");
      }
      const { value, done } = await reader.read();
      if (done) {
        if (deps.signal?.aborted) {
          throw new DOMException("Export aborted by signal.", "AbortError");
        }
        pendingLine += decoder.decode(new Uint8Array(0), { stream: false });
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        pendingLine += decoder.decode(value, { stream: true });
        let newlineIdx = pendingLine.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = pendingLine.slice(0, newlineIdx);
          pendingLine = pendingLine.slice(newlineIdx + 1);
          await processLine(line);
          newlineIdx = pendingLine.indexOf("\n");
        }
      }
    }

    if (pendingLine.length > 0) {
      throw new Error(
        "JSONL export stream ended mid-record without a newline terminator.",
      );
    }

    await jsonlHandle.close();
    jsonlHandle = undefined;

    const stagedAttachments: {
      readonly relativeExportPath: string;
    }[] = [];
    let totalAttachmentBytes = 0;

    for (const att of inlineAttachments.values()) {
      const streamed = await streamAttachmentToTempFile({
        client: conn.client,
        baseUrl: conn.baseUrl,
        headers: conn.headers,
        signal: deps.signal,
        attachmentId: att.attachmentId,
        tempPath: att.stagedPath,
        expectedByteLength: att.byteLength,
        expectedSha256: att.sha256,
      });
      if (!streamed.ok) {
        return streamed.failure;
      }
      totalAttachmentBytes += streamed.byteLength;
      stagedAttachments.push({
        relativeExportPath: att.relativeExportPath,
      });
    }

    if (deps.signal?.aborted) {
      return {
        kind: "failure",
        code: "ABORTED",
        message: "Export aborted by signal.",
      };
    }

    // Re-verify destination symlinks right before atomic commit.
    const commitValidation = validateExportDestination(outDir, deps.cwd);
    if (!commitValidation.ok) {
      return commitValidation.failure;
    }

    createdParents = ensureMissingParentDirs(outParentDir);
    const existingDestStat = lstatSafe(outDir);
    if (existingDestStat === undefined) {
      renameSync(stagingDir, outDir);
      stagingConsumed = true;
    } else {
      const existingEntries = readdirSync(outDir);
      const isCwd = outDir === path.resolve(deps.cwd);
      const onlyExportEntries = existingEntries.every(
        (name) => name === "transcript.jsonl" || name === "attachments",
      );

      if (existingEntries.length === 0 && !isCwd) {
        try {
          renameSync(stagingDir, outDir);
          stagingConsumed = true;
        } catch (renameErr) {
          const errCode = getErrnoCode(renameErr);
          if (
            errCode !== "EBUSY" &&
            errCode !== "EPERM" &&
            errCode !== "ENOTEMPTY"
          ) {
            throw renameErr;
          }
          backupDir = mkdtempSync(
            path.join(outParentDir, ".star-hub-export-backup-"),
          );
          replaceExportItemsInsideExistingDir({
            stagingDir,
            outDir,
            backupDir,
          });
        }
      } else if (onlyExportEntries && !isCwd) {
        backupDir = path.join(
          outParentDir,
          `.star-hub-export-backup-${String(process.pid)}-${randomUUID()}`,
        );
        renameSync(outDir, backupDir);
        try {
          renameSync(stagingDir, outDir);
          stagingConsumed = true;
        } catch (swapError) {
          try {
            renameSync(backupDir, outDir);
          } catch {
            // Preserve original swapError.
          }
          throw swapError;
        }
      } else {
        backupDir = mkdtempSync(
          path.join(outParentDir, ".star-hub-export-backup-"),
        );
        replaceExportItemsInsideExistingDir({ stagingDir, outDir, backupDir });
      }
    }

    return {
      kind: "ok",
      data: {
        outDir,
        transcriptPath: finalJsonlPath,
        recordsCount,
        gapsCount,
        inlineAttachmentsDownloaded: stagedAttachments.length,
        externalReferencesCount,
        totalAttachmentBytes,
        attachmentPaths: stagedAttachments.map((s) => s.relativeExportPath),
      },
    };
  } catch (error) {
    await reader.cancel().catch(() => {});
    await jsonlHandle?.close().catch(() => {});
    if (createdParents.length > 0 && lstatSafe(outDir) === undefined) {
      cleanupEmptyCreatedDirs(createdParents);
    }
    if (deps.signal?.aborted || isAbortError(error)) {
      return {
        kind: "failure",
        code: "ABORTED",
        message: "Export aborted by signal.",
      };
    }
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Export failed: ${formatHubErrorDetail(error)}`,
    };
  } finally {
    await jsonlHandle?.close().catch(() => {});
    if (!stagingConsumed) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort staging cleanup.
      }
    }
    if (backupDir !== undefined) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort backup cleanup.
      }
    }
  }
}
