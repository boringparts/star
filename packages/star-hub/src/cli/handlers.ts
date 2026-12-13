import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import {
  buildSafeAttachmentExportPath,
  hubExportRecordSchema,
  isSafeRelativeExportPath,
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

import {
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
  readonly finalPath: string;
  readonly byteLength?: number;
  readonly sha256?: string;
};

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
}): Promise<
  | {
      readonly ok: true;
      readonly byteLength: number;
      readonly sha256: string;
    }
  | { readonly ok: false; readonly failure: HubConnectionFailure }
> {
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
      failure: await readHubHttpFailure(response, options.baseUrl),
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
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' X-Content-Sha256 (${headerSha256}) does not match expected sha256 (${normalizedExpectedSha}).`,
      },
    };
  }

  mkdirSync(path.dirname(options.tempPath), { recursive: true });
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let bytesWritten = 0;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    handle = await open(options.tempPath, "w");
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        hash.update(value);
        await handle.write(value, 0, value.byteLength);
        bytesWritten += value.byteLength;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    const message =
      error instanceof Error
        ? error.cause instanceof Error
          ? `${error.message} (${error.cause.message})`
          : error.message
        : String(error);
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: options.signal?.aborted ? "ABORTED" : "EXPORT_FAILED",
        message: `Attachment '${options.attachmentId}' stream interrupted: ${message}`,
      },
    };
  } finally {
    await handle?.close().catch(() => {});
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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

  const tempPath = `${outPath}.tmp-${String(process.pid)}-${randomUUID()}`;
  try {
    const streamed = await streamAttachmentToTempFile({
      client: conn.client,
      baseUrl: conn.baseUrl,
      headers: conn.headers,
      signal: deps.signal,
      attachmentId: input.attachmentId,
      tempPath,
    });
    if (!streamed.ok) {
      cleanupTempFiles([tempPath]);
      return streamed.failure;
    }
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
    return mapHubRequestException(error, conn.baseUrl, deps.signal);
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
      if (res.status !== 200) {
        return readHubHttpFailure(res, baseUrl);
      }
      return { kind: "ok", data: await res.json() };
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
  if (
    input.from !== undefined &&
    input.to !== undefined &&
    Date.parse(input.from) > Date.parse(input.to)
  ) {
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      message: "`--from` timestamp must be earlier than or equal to `--to`.",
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
  try {
    const existingStat = statSync(outDir);
    if (!existingStat.isDirectory()) {
      return {
        kind: "failure",
        code: "EXPORT_FAILED",
        message: `Export destination '${outDir}' exists and is not a directory.`,
      };
    }
  } catch {
    // Directory does not exist yet and will be created after the Hub responds 200.
  }

  let exportResponse: Awaited<
    ReturnType<HubClient["api"]["v1"]["export"]["jsonl"]["$get"]>
  >;
  try {
    exportResponse = await conn.client.api.v1.export.jsonl.$get(
      {
        query: {
          ...(input.node !== undefined ? { nodeId: input.node } : {}),
          ...(input.session !== undefined ? { sessionId: input.session } : {}),
          ...(input.from !== undefined ? { from: input.from } : {}),
          ...(input.to !== undefined ? { to: input.to } : {}),
        },
      },
      requestInit(conn.headers, deps.signal),
    );
  } catch (error) {
    return mapHubRequestException(error, conn.baseUrl, deps.signal);
  }

  if (exportResponse.status !== 200) {
    return readHubHttpFailure(exportResponse, conn.baseUrl);
  }
  if (exportResponse.body === null) {
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: "Hub export endpoint returned an empty response body.",
    };
  }

  mkdirSync(outDir, { recursive: true });
  const stageTag = `.tmp-${String(process.pid)}-${randomUUID()}`;
  const tempJsonlPath = path.join(outDir, `.transcript.jsonl${stageTag}`);
  const finalJsonlPath = path.join(outDir, "transcript.jsonl");
  const tempFilesToClean: string[] = [tempJsonlPath];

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
    jsonlHandle = await open(tempJsonlPath, "w");

    const processLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        throw new Error("Encountered unexpected empty line in NDJSON stream.");
      }
      const parsedJson: unknown = JSON.parse(line);
      const record = hubExportRecordSchema.parse(parsedJson);

      await jsonlHandle!.write(`${line}\n`, undefined, "utf8");
      recordsCount += 1;
      if (record.kind === "gap" || record.completeness === "missing_gap") {
        gapsCount += 1;
      }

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
          const finalPath = path.resolve(outDir, relPath);
          if (!finalPath.startsWith(`${outDir}${path.sep}`)) {
            throw new Error(
              `Resolved attachment path '${finalPath}' escapes export directory '${outDir}'.`,
            );
          }

          const existingOwner = usedRelativePaths.get(relPath);
          if (
            existingOwner !== undefined &&
            existingOwner !== record.attachment.attachmentId
          ) {
            throw new Error(
              `Duplicate relativeExportPath '${relPath}' across attachments '${existingOwner}' and '${record.attachment.attachmentId}'.`,
            );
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
              finalPath,
              ...(record.attachment.byteLength !== undefined
                ? { byteLength: record.attachment.byteLength }
                : {}),
              ...(record.attachment.sha256 !== undefined
                ? { sha256: record.attachment.sha256 }
                : {}),
            });
          }
        }
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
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
      readonly tempPath: string;
      readonly finalPath: string;
      readonly relativeExportPath: string;
    }[] = [];
    let totalAttachmentBytes = 0;

    for (const att of inlineAttachments.values()) {
      const tempAttPath = `${att.finalPath}${stageTag}`;
      tempFilesToClean.push(tempAttPath);
      const streamed = await streamAttachmentToTempFile({
        client: conn.client,
        baseUrl: conn.baseUrl,
        headers: conn.headers,
        signal: deps.signal,
        attachmentId: att.attachmentId,
        tempPath: tempAttPath,
        expectedByteLength: att.byteLength,
        expectedSha256: att.sha256,
      });
      if (!streamed.ok) {
        cleanupTempFiles(tempFilesToClean);
        return streamed.failure;
      }
      totalAttachmentBytes += streamed.byteLength;
      stagedAttachments.push({
        tempPath: tempAttPath,
        finalPath: att.finalPath,
        relativeExportPath: att.relativeExportPath,
      });
    }

    for (const staged of stagedAttachments) {
      mkdirSync(path.dirname(staged.finalPath), { recursive: true });
      renameSync(staged.tempPath, staged.finalPath);
    }
    renameSync(tempJsonlPath, finalJsonlPath);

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
    cleanupTempFiles(tempFilesToClean);
    if (deps.signal?.aborted) {
      return {
        kind: "failure",
        code: "ABORTED",
        message: "Export aborted by signal.",
      };
    }
    const detail =
      error instanceof Error
        ? error.cause instanceof Error
          ? `${error.message} (${error.cause.message})`
          : error.message
        : String(error);
    return {
      kind: "failure",
      code: "EXPORT_FAILED",
      message: `Export failed: ${detail}`,
    };
  }
}
