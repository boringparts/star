import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";

import {
  archiveExportRecordSchema,
  isArchiveExportRecordGap,
  isArchiveExportRecordIncomplete,
  isExportRecordGap,
  isExportRecordIncomplete,
  isTicketExportRecordIncomplete,
  portableExportRecordSchema,
  ticketExportRecordSchema,
  type ArchiveExportKind,
  type ArchiveExportOutput,
  type ArchiveExportRecord,
  type PortableExportRecord,
  type TicketExportRecord,
} from "../export.ts";
import {
  isSafeRelativeExportPath,
  type TranscriptAttachmentRef,
} from "../transcript.ts";

export type ExportDeliveryErrorCategory =
  | "invalid_argument"
  | "invalid_response"
  | "state_conflict"
  | "transport_failed"
  | "aborted";

/**
 * Structured error thrown when validating destinations, streaming NDJSON or
 * attachments, checking completeness (`strict`), or committing export bundles
 * or single attachments atomically to disk.
 */
export class ExportDeliveryError extends Error {
  override readonly name = "ExportDeliveryError";
  readonly category: ExportDeliveryErrorCategory;
  readonly code: string;

  constructor(
    category: ExportDeliveryErrorCategory,
    code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.category = category;
    this.code = code;
  }
}

export type AttachmentDeliveryErrorCategory = ExportDeliveryErrorCategory;
export const AttachmentDeliveryError = ExportDeliveryError;

export type DeliverSingleAttachmentToFileOptions = {
  readonly bytes: ReadableStream<Uint8Array> | Uint8Array;
  readonly outputPath: string;
  readonly cwd?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly expectedByteSize?: number | undefined;
  readonly signal?: AbortSignal | undefined;
};

export type DeliverSingleAttachmentToFileResult = {
  readonly outputPath: string;
  readonly byteSize: number;
  readonly sha256: string;
};

export type ExportDeliveryAttachmentRef = {
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly relativeExportPath: string;
  readonly mediaType?: string | undefined;
  readonly originalName?: string | undefined;
  readonly byteLength?: number | undefined;
  readonly sha256?: string | undefined;
};

export type ExportAttachmentPayload = {
  readonly bytes: ReadableStream<Uint8Array> | Uint8Array;
  readonly byteLength?: number | undefined;
  readonly sha256?: string | undefined;
};

export type DeliverExportBundleOptions = {
  readonly stream: ReadableStream<Uint8Array>;
  readonly outputDir: string;
  readonly cwd?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchAttachment: (
    attachment: ExportDeliveryAttachmentRef,
    signal?: AbortSignal,
  ) => Promise<ExportAttachmentPayload>;
  /** Optional filesystem rename implementation for boundary fault-recovery tests. */
  readonly renameSync?:
    | ((oldPath: string, newPath: string) => void)
    | undefined;
};

export type DeliverExportBundleResult = {
  readonly outDir: string;
  readonly transcriptPath: string;
  readonly recordsCount: number;
  readonly gapsCount: number;
  readonly complete: boolean;
  readonly inlineAttachmentsDownloaded: number;
  readonly externalReferencesCount: number;
  readonly totalAttachmentBytes: number;
  readonly attachmentPaths: readonly string[];
};

export type DeliverArchiveExportBundleOptions = {
  readonly stream: ReadableStream<Uint8Array>;
  readonly outputDir: string;
  readonly exportKind: ArchiveExportKind;
  readonly cwd?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly fetchAttachment: (
    attachment: ExportDeliveryAttachmentRef,
    signal?: AbortSignal,
  ) => Promise<ExportAttachmentPayload>;
  /** Optional filesystem rename implementation for boundary fault-recovery tests. */
  readonly renameSync?:
    | ((oldPath: string, newPath: string) => void)
    | undefined;
};

const RESERVED_EXPORT_ARTIFACT_NAMES = [
  "archive.jsonl",
  "transcript.jsonl",
  "attachments",
] as const;

type ValidatedExportDestination = {
  readonly outDir: string;
  readonly outParentDir: string;
  readonly existingAncestor: string;
};

type StagedInlineAttachment = {
  readonly attachmentId: string;
  readonly sessionId: string;
  readonly relativeExportPath: string;
  readonly stagedPath: string;
  readonly mediaType?: string;
  readonly originalName?: string;
  readonly byteLength?: number;
  readonly sha256?: string;
};

type SeenAttachmentMetadata = {
  readonly delivery: "inline_bytes" | "external_reference";
  readonly relativeExportPath?: string;
  readonly mediaType?: string;
  readonly originalName?: string;
  readonly byteLength?: number;
  readonly sha256?: string;
  readonly externalUri?: string;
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

function formatErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error
      ? `${error.message} (${error.cause.message})`
      : error.message;
  }
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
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

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
}

function isSystemRootAlias(cursor: string, parsedRoot: string): boolean {
  if (process.platform !== "darwin") {
    return false;
  }
  if (path.dirname(cursor) !== parsedRoot) {
    return false;
  }
  const baseName = path.basename(cursor);
  if (baseName !== "var" && baseName !== "tmp" && baseName !== "etc") {
    return false;
  }
  try {
    return realpathSync(cursor) === path.join(parsedRoot, "private", baseName);
  } catch {
    return false;
  }
}

function validateAncestorDirectories(
  parentDir: string,
  parsedRoot: string,
  label: string,
): void {
  if (parentDir === parsedRoot) {
    return;
  }
  const relFromRoot = path.relative(parsedRoot, parentDir);
  if (relFromRoot.length === 0 || path.isAbsolute(relFromRoot)) {
    return;
  }
  let cursor = parsedRoot;
  for (const seg of relFromRoot.split(path.sep)) {
    if (seg.length === 0) {
      continue;
    }
    cursor = path.join(cursor, seg);
    let stat: Stats | undefined;
    try {
      stat = lstatSafe(cursor);
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Cannot inspect ${label} parent '${cursor}': ${formatErrorDetail(error)}`,
        error,
      );
    }
    if (stat === undefined) {
      break;
    }
    if (stat.isSymbolicLink()) {
      if (isSystemRootAlias(cursor, parsedRoot)) {
        continue;
      }
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `${label} parent '${cursor}' must not traverse a symbolic link.`,
      );
    }
    if (!stat.isDirectory()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `${label} parent '${cursor}' exists and is not a directory.`,
      );
    }
  }
}

function resolveWorkingDirectory(
  cwd: string | undefined,
  requireCwd: boolean,
  unavailableHint: string,
): string | undefined {
  try {
    return path.resolve(cwd ?? process.cwd());
  } catch (error) {
    if (!requireCwd) {
      return undefined;
    }
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_CWD",
      unavailableHint,
      error,
    );
  }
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

async function cancelStreamSafely(
  stream: ReadableStream<Uint8Array> | undefined,
  reader?: ReadableStreamDefaultReader<Uint8Array>,
): Promise<void> {
  if (reader !== undefined) {
    await reader.cancel().catch(() => {});
    try {
      reader.releaseLock();
    } catch {
      // Reader lock already released.
    }
    return;
  }
  if (stream !== undefined && !stream.locked) {
    await stream.cancel().catch(() => {});
  }
}

async function writeVerifiedBytesToFile(options: {
  readonly bytes: ReadableStream<Uint8Array> | Uint8Array;
  readonly targetPath: string;
  readonly expectedByteSize?: number | undefined;
  readonly expectedSha256?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly streamLabel: string;
}): Promise<{ readonly byteSize: number; readonly sha256: string }> {
  const sourceStream =
    options.bytes instanceof Uint8Array ? undefined : options.bytes;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let streamCompleted = false;
  let streamCancelled = false;
  let handle: Awaited<ReturnType<typeof open>> | undefined;

  try {
    if (options.signal?.aborted) {
      await cancelStreamSafely(sourceStream);
      streamCancelled = true;
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        `${options.streamLabel} delivery was aborted by the caller.`,
        options.signal.reason,
      );
    }

    try {
      mkdirSync(path.dirname(options.targetPath), { recursive: true });
      handle = await open(options.targetPath, "wx", 0o644);
    } catch (error) {
      await cancelStreamSafely(sourceStream);
      streamCancelled = true;
      throw new ExportDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to create temporary attachment file '${options.targetPath}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    const hash = createHash("sha256");
    let bytesWritten = 0;

    const writeChunk = async (chunk: Uint8Array): Promise<void> => {
      if (chunk.byteLength === 0) {
        return;
      }
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.byteLength) {
        const res = await handle!.write(
          chunk,
          offset,
          chunk.byteLength - offset,
        );
        offset += res.bytesWritten;
      }
      bytesWritten += chunk.byteLength;
    };

    if (options.bytes instanceof Uint8Array) {
      if (options.signal?.aborted) {
        throw new ExportDeliveryError(
          "aborted",
          "OPERATION_ABORTED",
          `${options.streamLabel} delivery was aborted by the caller.`,
          options.signal.reason,
        );
      }
      try {
        await writeChunk(options.bytes);
      } catch (error) {
        if (error instanceof ExportDeliveryError) {
          throw error;
        }
        throw new ExportDeliveryError(
          "invalid_argument",
          "WRITE_FAILED",
          `Failed writing attachment bytes to '${options.targetPath}': ${formatErrorDetail(error)}`,
          error,
        );
      }
    } else if (sourceStream !== undefined) {
      reader = sourceStream.getReader();
      try {
        while (true) {
          if (options.signal?.aborted) {
            await reader.cancel().catch(() => {});
            streamCancelled = true;
            throw new ExportDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              `${options.streamLabel} delivery was aborted by the caller.`,
              options.signal.reason,
            );
          }
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            await reader.cancel().catch(() => {});
            streamCancelled = true;
            if (isAbortLikeError(error, options.signal)) {
              throw new ExportDeliveryError(
                "aborted",
                "OPERATION_ABORTED",
                `${options.streamLabel} delivery was aborted by the caller.`,
                options.signal?.reason ?? error,
              );
            }
            throw new ExportDeliveryError(
              "transport_failed",
              "ATTACHMENT_STREAM_FAILED",
              `Attachment stream interrupted: ${formatErrorDetail(error)}`,
              error,
            );
          }
          if (chunk.done) {
            streamCompleted = true;
            break;
          }
          if (chunk.value !== undefined && chunk.value.byteLength > 0) {
            try {
              await writeChunk(chunk.value);
            } catch (error) {
              await reader.cancel().catch(() => {});
              streamCancelled = true;
              if (error instanceof ExportDeliveryError) {
                throw error;
              }
              throw new ExportDeliveryError(
                "invalid_argument",
                "WRITE_FAILED",
                `Failed writing attachment bytes to '${options.targetPath}': ${formatErrorDetail(error)}`,
                error,
              );
            }
          }
        }
      } finally {
        if (!streamCompleted && !streamCancelled) {
          await reader.cancel().catch(() => {});
          streamCancelled = true;
        }
        try {
          reader.releaseLock();
        } catch {
          // Reader lock already released.
        }
        reader = undefined;
      }
    }

    await handle.close();
    handle = undefined;

    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        `${options.streamLabel} delivery was aborted by the caller.`,
        options.signal.reason,
      );
    }

    if (
      options.expectedByteSize !== undefined &&
      bytesWritten !== options.expectedByteSize
    ) {
      throw new ExportDeliveryError(
        "invalid_response",
        "ATTACHMENT_SIZE_MISMATCH",
        `Attachment size mismatch: received ${String(bytesWritten)} bytes, expected ${String(options.expectedByteSize)}.`,
      );
    }

    const actualSha256 = hash.digest("hex");
    const normalizedExpectedSha = options.expectedSha256?.trim().toLowerCase();
    if (
      normalizedExpectedSha !== undefined &&
      normalizedExpectedSha.length > 0 &&
      actualSha256 !== normalizedExpectedSha
    ) {
      throw new ExportDeliveryError(
        "invalid_response",
        "ATTACHMENT_CHECKSUM_MISMATCH",
        `Attachment SHA-256 mismatch: got ${actualSha256}, expected ${normalizedExpectedSha}.`,
      );
    }

    return {
      byteSize: bytesWritten,
      sha256: actualSha256,
    };
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
    if (sourceStream !== undefined && !streamCompleted && !streamCancelled) {
      await cancelStreamSafely(sourceStream, reader);
    }
  }
}

/**
 * Validates that `outputPath` is a safe regular-file destination without
 * filesystem-root conflicts, directory conflicts, non-directory parents, or
 * symbolic links in the target or traversed parent directories from root.
 */
export function validateAttachmentOutputPath(
  outputPath: string,
  cwd?: string,
): { readonly resolvedPath: string; readonly parentDir: string } {
  if (outputPath.trim().length === 0 || outputPath.includes("\0")) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      "Attachment output path must be a non-empty file path.",
    );
  }

  const isAbs = path.isAbsolute(outputPath);
  const baseCwd = resolveWorkingDirectory(
    cwd,
    !isAbs,
    "Current working directory is unavailable; provide an explicit path.",
  );
  const resolvedPath = isAbs
    ? path.resolve(outputPath)
    : path.resolve(baseCwd!, outputPath);
  const parsedRoot = path.parse(resolvedPath).root;
  if (resolvedPath === parsedRoot) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Attachment destination '${resolvedPath}' cannot be a filesystem root.`,
    );
  }

  const parentDir = path.dirname(resolvedPath);
  validateAncestorDirectories(parentDir, parsedRoot, "Attachment destination");

  let parentStat: Stats | undefined;
  let existingStat: Stats | undefined;
  try {
    parentStat = lstatSafe(parentDir);
    existingStat = lstatSafe(resolvedPath);
  } catch (error) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Cannot inspect attachment destination '${resolvedPath}': ${formatErrorDetail(error)}`,
      error,
    );
  }

  if (parentStat !== undefined) {
    if (parentStat.isSymbolicLink()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination parent '${parentDir}' must not be a symbolic link.`,
      );
    }
    if (!parentStat.isDirectory()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination parent '${parentDir}' is not a directory.`,
      );
    }
  }

  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' must not be a symbolic link.`,
      );
    }
    if (existingStat.isDirectory()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' is a directory; pass a file path to --out.`,
      );
    }
    if (!existingStat.isFile()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' exists and is not a regular file.`,
      );
    }
  }

  return { resolvedPath, parentDir };
}

/**
 * Atomically writes an attachment payload (`Uint8Array` or `ReadableStream<Uint8Array>`)
 * to `outputPath` via a same-directory temporary file, verifying byte length and
 * SHA-256 digest before `rename`. Cleans up temporary files and newly created empty
 * directories on cancellation or validation/stream failure without touching any
 * pre-existing target file.
 */
export async function deliverSingleAttachmentToFile(
  options: DeliverSingleAttachmentToFileOptions,
): Promise<DeliverSingleAttachmentToFileResult> {
  const sourceStream =
    options.bytes instanceof Uint8Array ? undefined : options.bytes;
  let streamHandled = false;
  let createdParents: readonly string[] = [];
  let tempPath: string | undefined;
  let committed = false;

  try {
    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Attachment delivery was aborted by the caller.",
        options.signal.reason,
      );
    }

    const { resolvedPath, parentDir } = validateAttachmentOutputPath(
      options.outputPath,
      options.cwd,
    );

    try {
      createdParents = ensureMissingParentDirs(parentDir);
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to prepare destination directory '${parentDir}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    tempPath = path.join(
      parentDir,
      `.${path.basename(resolvedPath)}.tmp-${String(process.pid)}-${randomUUID()}`,
    );

    streamHandled = true;
    const written = await writeVerifiedBytesToFile({
      bytes: options.bytes,
      targetPath: tempPath,
      expectedByteSize: options.expectedByteSize,
      expectedSha256: options.expectedSha256,
      signal: options.signal,
      streamLabel: "Attachment",
    });

    // Re-validate final destination immediately prior to atomic rename.
    validateAttachmentOutputPath(resolvedPath, options.cwd);

    try {
      renameSync(tempPath, resolvedPath);
      committed = true;
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to commit attachment file '${resolvedPath}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    return {
      outputPath: resolvedPath,
      byteSize: written.byteSize,
      sha256: written.sha256,
    };
  } finally {
    if (sourceStream !== undefined && !streamHandled) {
      await cancelStreamSafely(sourceStream);
    }
    if (!committed) {
      if (tempPath !== undefined) {
        try {
          rmSync(tempPath, { force: true });
        } catch {
          // Best-effort temp cleanup.
        }
      }
      cleanupEmptyCreatedDirs(createdParents);
    }
  }
}

const RESERVED_EXPORT_NAMES = [
  "archive.jsonl",
  "transcript.jsonl",
  "attachments",
] as const;

function findExistingReservedExportNames(outDir: string): string[] {
  const existingNames: string[] = [];
  for (const name of RESERVED_EXPORT_NAMES) {
    let stat: Stats | undefined;
    try {
      stat = lstatSafe(path.join(outDir, name));
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Cannot inspect export destination '${outDir}': ${formatErrorDetail(error)}`,
        error,
      );
    }
    if (stat !== undefined) {
      existingNames.push(name);
    }
  }
  return existingNames;
}

/**
 * Validates that `outputDir` is a safe destination for an offline export
 * bundle, rejecting filesystem roots, symlinks along the ancestor chain or at
 * `outputDir`, non-directory targets, and existing `archive.jsonl`,
 * `transcript.jsonl`, or `attachments` entries (`EXPORT_DESTINATION_EXISTS`,
 * including empty items or symlinks). Unrelated sibling files inside an
 * existing directory are allowed.
 */
export function validateExportDirectoryDestination(
  outputDir: string,
  cwd?: string,
): ValidatedExportDestination {
  if (outputDir.trim().length === 0 || outputDir.includes("\0")) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      "Export output directory must be a non-empty path.",
    );
  }

  const isAbs = path.isAbsolute(outputDir);
  const resolvedCwd = resolveWorkingDirectory(
    cwd,
    !isAbs,
    "Current working directory is unavailable; provide an explicit export path.",
  );
  const outDir = isAbs
    ? path.resolve(outputDir)
    : path.resolve(resolvedCwd!, outputDir);
  const parsedRoot = path.parse(outDir).root;
  if (outDir === parsedRoot) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Export destination '${outDir}' cannot be a filesystem root.`,
    );
  }

  const outParentDir = path.dirname(outDir);
  validateAncestorDirectories(outParentDir, parsedRoot, "Export destination");

  let existingAncestor = outParentDir;
  while (true) {
    let stat: Stats | undefined;
    try {
      stat = lstatSafe(existingAncestor);
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Cannot inspect export destination parent '${existingAncestor}': ${formatErrorDetail(error)}`,
        error,
      );
    }
    if (stat !== undefined) {
      if (stat.isSymbolicLink()) {
        throw new ExportDeliveryError(
          "invalid_argument",
          "INVALID_OUTPUT_PATH",
          `Export destination parent '${existingAncestor}' must not traverse a symbolic link.`,
        );
      }
      if (!stat.isDirectory()) {
        throw new ExportDeliveryError(
          "invalid_argument",
          "INVALID_OUTPUT_PATH",
          `Export destination parent '${existingAncestor}' exists and is not a directory.`,
        );
      }
      break;
    }
    const nextParent = path.dirname(existingAncestor);
    if (nextParent === existingAncestor) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Unable to locate an existing parent directory for '${outDir}'.`,
      );
    }
    existingAncestor = nextParent;
  }

  let destStat: Stats | undefined;
  try {
    destStat = lstatSafe(outDir);
  } catch (error) {
    throw new ExportDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Cannot inspect export destination '${outDir}': ${formatErrorDetail(error)}`,
      error,
    );
  }

  if (destStat !== undefined) {
    if (destStat.isSymbolicLink()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Export destination '${outDir}' must not be a symbolic link.`,
      );
    }
    if (!destStat.isDirectory()) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Export destination '${outDir}' exists and is not a directory.`,
      );
    }

    const existingNames = findExistingReservedExportNames(outDir);
    if (existingNames.length > 0) {
      throw new ExportDeliveryError(
        "state_conflict",
        "EXPORT_DESTINATION_EXISTS",
        `Export destination '${outDir}' already contains export artifacts (${existingNames.join(", ")}); choose a new directory or remove existing export files first.`,
      );
    }
  }

  return { outDir, outParentDir, existingAncestor };
}

function assertAttachmentMetadataConsistent(
  attachmentId: string,
  prev: SeenAttachmentMetadata,
  next: SeenAttachmentMetadata,
): void {
  if (
    prev.delivery !== next.delivery ||
    prev.relativeExportPath !== next.relativeExportPath ||
    prev.byteLength !== next.byteLength ||
    prev.sha256 !== next.sha256 ||
    prev.mediaType !== next.mediaType ||
    prev.originalName !== next.originalName ||
    prev.externalUri !== next.externalUri
  ) {
    throw new ExportDeliveryError(
      "invalid_response",
      "CONFLICTING_ATTACHMENT_METADATA",
      `Conflicting attachment metadata for '${attachmentId}'.`,
    );
  }
}

/**
 * Streams `records` as chunked UTF-8 NDJSON (`application/x-ndjson`) and closes
 * the underlying iterator cleanly on cancel.
 */
export function createNdjsonExportStream<
  TRecord = PortableExportRecord | TicketExportRecord | ArchiveExportRecord,
>(
  records: Iterable<TRecord> | Iterator<TRecord>,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const iterator: Iterator<TRecord> =
    Symbol.iterator in records ? records[Symbol.iterator]() : records;
  const encoder = new TextEncoder();
  const linesPerChunk = 32;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      const lines: string[] = [];
      for (let i = 0; i < linesPerChunk; i += 1) {
        const next = iterator.next();
        if (next.done) {
          if (lines.length > 0) {
            controller.enqueue(Uint8Array.from(encoder.encode(lines.join(""))));
          }
          controller.close();
          return;
        }
        lines.push(`${JSON.stringify(next.value)}\n`);
      }
      controller.enqueue(Uint8Array.from(encoder.encode(lines.join(""))));
    },
    cancel() {
      iterator.return?.(undefined);
    },
  });
}

type NdjsonBundleAdapter<TRecord> = {
  readonly fileName: "transcript.jsonl" | "archive.jsonl";
  readonly parseRecord: (raw: unknown) =>
    | { readonly success: true; readonly data: TRecord }
    | {
        readonly success: false;
        readonly message: string;
        readonly cause: unknown;
      };
  readonly isGap: (record: TRecord) => boolean;
  readonly isIncomplete: (record: TRecord) => boolean;
  readonly describeIncomplete: (record: TRecord) => string;
  readonly getRecordType?: (record: TRecord) => string;
  readonly getAttachment?: (record: TRecord) =>
    | {
        readonly sessionId: string;
        readonly attachment: TranscriptAttachmentRef;
      }
    | undefined;
  readonly onRecord?: (record: TRecord) => void;
  readonly finalize?: (strict: boolean) => {
    readonly additionalGapsCount: number;
    readonly incomplete: boolean;
  };
};

type DeliveredNdjsonBundleResult = {
  readonly outDir: string;
  readonly filePath: string;
  readonly recordsCount: number;
  readonly recordCountsByType: Record<string, number>;
  readonly gapsCount: number;
  readonly complete: boolean;
  readonly inlineAttachmentsDownloaded: number;
  readonly externalReferencesCount: number;
  readonly totalAttachmentBytes: number;
  readonly attachmentPaths: readonly string[];
};

async function deliverNdjsonBundleToDirectory<TRecord>(
  options: {
    readonly stream: ReadableStream<Uint8Array>;
    readonly outputDir: string;
    readonly cwd?: string | undefined;
    readonly strict?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly fetchAttachment: (
      attachment: ExportDeliveryAttachmentRef,
      signal?: AbortSignal,
    ) => Promise<ExportAttachmentPayload>;
    readonly renameSync?:
      | ((oldPath: string, newPath: string) => void)
      | undefined;
  },
  adapter: NdjsonBundleAdapter<TRecord>,
): Promise<DeliveredNdjsonBundleResult> {
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let streamCompleted = false;
  let streamCancelled = false;
  let stagingDir: string | undefined;
  let stagingConsumed = false;
  let createdParents: readonly string[] = [];
  let jsonlHandle: Awaited<ReturnType<typeof open>> | undefined;
  let outDir = "";
  const renameImpl = options.renameSync ?? renameSync;

  try {
    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal.reason,
      );
    }

    const initialValidation = validateExportDirectoryDestination(
      options.outputDir,
      options.cwd,
    );
    outDir = initialValidation.outDir;
    const { outParentDir, existingAncestor } = initialValidation;

    const stagingParent =
      lstatSafe(outParentDir) !== undefined ? outParentDir : existingAncestor;

    try {
      stagingDir = mkdtempSync(path.join(stagingParent, ".star-export-"));
      const realStagingParent = realpathSync(stagingParent);
      const realStagingDir = realpathSync(stagingDir);
      if (!realStagingDir.startsWith(`${realStagingParent}${path.sep}`)) {
        throw new Error(
          `Staging directory '${stagingDir}' resolved outside '${stagingParent}'.`,
        );
      }
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "EXPORT_FAILED",
        `Failed to create staging directory for export: ${formatErrorDetail(error)}`,
        error,
      );
    }

    const stagedJsonlPath = path.join(stagingDir, adapter.fileName);
    const finalJsonlPath = path.join(outDir, adapter.fileName);

    const seenAttachments = new Map<string, SeenAttachmentMetadata>();
    const inlineAttachments = new Map<string, StagedInlineAttachment>();
    const usedRelativePaths = new Map<string, string>();
    const countsByType = new Map<string, number>();
    let recordsCount = 0;
    let gapsCount = 0;
    let complete = true;
    let externalReferencesCount = 0;

    jsonlHandle = await open(stagedJsonlPath, "wx", 0o644);
    streamReader = options.stream.getReader();
    const decoder = new TextDecoder("utf8", { fatal: true });
    let pendingLine = "";

    const processLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_JSON",
          "Encountered unexpected empty line in NDJSON export stream.",
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch (error) {
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_JSON",
          `Invalid JSON in NDJSON export stream: ${formatErrorDetail(error)}`,
          error,
        );
      }

      const parsedRecord = adapter.parseRecord(parsedJson);
      if (!parsedRecord.success) {
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_RECORD",
          `Export record failed schema validation (${parsedRecord.message}).`,
          parsedRecord.cause,
        );
      }
      const record = parsedRecord.data;
      adapter.onRecord?.(record);

      if (adapter.getRecordType !== undefined) {
        const recordType = adapter.getRecordType(record);
        countsByType.set(recordType, (countsByType.get(recordType) ?? 0) + 1);
      }

      if (adapter.isGap(record)) {
        gapsCount += 1;
      }
      if (adapter.isIncomplete(record)) {
        complete = false;
        if (options.strict === true) {
          throw new ExportDeliveryError(
            "state_conflict",
            "EXPORT_INCOMPLETE",
            adapter.describeIncomplete(record),
          );
        }
      }

      const extractedAtt =
        adapter.getAttachment !== undefined
          ? adapter.getAttachment(record)
          : undefined;
      if (extractedAtt !== undefined) {
        const { attachment: att, sessionId } = extractedAtt;
        const normalizedSha = att.sha256?.trim().toLowerCase();
        const currentMeta: SeenAttachmentMetadata = {
          delivery: att.delivery,
          ...(att.relativeExportPath !== undefined
            ? { relativeExportPath: att.relativeExportPath }
            : {}),
          ...(att.mediaType !== undefined ? { mediaType: att.mediaType } : {}),
          ...(att.originalName !== undefined
            ? { originalName: att.originalName }
            : {}),
          ...(att.byteLength !== undefined
            ? { byteLength: att.byteLength }
            : {}),
          ...(normalizedSha !== undefined ? { sha256: normalizedSha } : {}),
          ...(att.externalUri !== undefined
            ? { externalUri: att.externalUri }
            : {}),
        };
        const prevMeta = seenAttachments.get(att.attachmentId);
        if (prevMeta !== undefined) {
          assertAttachmentMetadataConsistent(
            att.attachmentId,
            prevMeta,
            currentMeta,
          );
        } else {
          seenAttachments.set(att.attachmentId, currentMeta);
        }

        if (att.delivery === "external_reference") {
          if (att.relativeExportPath !== undefined) {
            throw new ExportDeliveryError(
              "invalid_response",
              "UNEXPECTED_ATTACHMENT_EXPORT_PATH",
              `External reference attachment '${att.attachmentId}' must not carry relativeExportPath ('${att.relativeExportPath}').`,
            );
          }
          if (prevMeta === undefined) {
            externalReferencesCount += 1;
          }
        } else {
          const relPath = att.relativeExportPath;
          if (relPath === undefined) {
            throw new ExportDeliveryError(
              "invalid_response",
              "MISSING_ATTACHMENT_EXPORT_PATH",
              `Inline attachment '${att.attachmentId}' is missing required relativeExportPath.`,
            );
          }
          if (!isSafeRelativeExportPath(relPath)) {
            throw new ExportDeliveryError(
              "invalid_response",
              "UNSAFE_ATTACHMENT_EXPORT_PATH",
              `Unsafe relativeExportPath '${relPath}' for attachment '${att.attachmentId}'.`,
            );
          }
          const stagedAttPath = path.resolve(stagingDir!, relPath);
          if (!stagedAttPath.startsWith(`${stagingDir!}${path.sep}`)) {
            throw new ExportDeliveryError(
              "invalid_response",
              "UNSAFE_ATTACHMENT_EXPORT_PATH",
              `Resolved attachment path '${stagedAttPath}' escapes staging directory '${stagingDir!}'.`,
            );
          }

          for (const [existingRelPath, existingOwner] of usedRelativePaths) {
            if (existingOwner === att.attachmentId) {
              continue;
            }
            if (
              existingRelPath === relPath ||
              relPath.startsWith(`${existingRelPath}/`) ||
              existingRelPath.startsWith(`${relPath}/`)
            ) {
              throw new ExportDeliveryError(
                "invalid_response",
                "CONFLICTING_ATTACHMENT_EXPORT_PATH",
                `Conflicting relativeExportPath '${relPath}' vs '${existingRelPath}' across attachments '${existingOwner}' and '${att.attachmentId}'.`,
              );
            }
          }
          usedRelativePaths.set(relPath, att.attachmentId);

          if (!inlineAttachments.has(att.attachmentId)) {
            inlineAttachments.set(att.attachmentId, {
              attachmentId: att.attachmentId,
              sessionId,
              relativeExportPath: relPath,
              stagedPath: stagedAttPath,
              ...(att.mediaType !== undefined
                ? { mediaType: att.mediaType }
                : {}),
              ...(att.originalName !== undefined
                ? { originalName: att.originalName }
                : {}),
              ...(att.byteLength !== undefined
                ? { byteLength: att.byteLength }
                : {}),
              ...(normalizedSha !== undefined ? { sha256: normalizedSha } : {}),
            });
          }
        }
      }

      await jsonlHandle!.write(`${line}\n`, undefined, "utf8");
      recordsCount += 1;
    };

    try {
      while (true) {
        if (options.signal?.aborted) {
          await streamReader.cancel().catch(() => {});
          streamCancelled = true;
          throw new ExportDeliveryError(
            "aborted",
            "OPERATION_ABORTED",
            "Export aborted by signal.",
            options.signal.reason,
          );
        }
        let readResult: Awaited<ReturnType<typeof streamReader.read>>;
        try {
          readResult = await streamReader.read();
        } catch (error) {
          await streamReader.cancel().catch(() => {});
          streamCancelled = true;
          if (isAbortLikeError(error, options.signal)) {
            throw new ExportDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              "Export aborted by signal.",
              options.signal?.reason ?? error,
            );
          }
          throw new ExportDeliveryError(
            "transport_failed",
            "EXPORT_STREAM_FAILED",
            `NDJSON export stream interrupted: ${formatErrorDetail(error)}`,
            error,
          );
        }
        if (readResult.done) {
          streamCompleted = true;
          if (options.signal?.aborted) {
            throw new ExportDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              "Export aborted by signal.",
              options.signal.reason,
            );
          }
          try {
            pendingLine += decoder.decode(new Uint8Array(0), { stream: false });
          } catch (error) {
            throw new ExportDeliveryError(
              "invalid_response",
              "INVALID_EXPORT_JSON",
              `Export stream contained invalid UTF-8 bytes: ${formatErrorDetail(error)}`,
              error,
            );
          }
          break;
        }
        if (readResult.value !== undefined && readResult.value.byteLength > 0) {
          try {
            pendingLine += decoder.decode(readResult.value, { stream: true });
          } catch (error) {
            throw new ExportDeliveryError(
              "invalid_response",
              "INVALID_EXPORT_JSON",
              `Export stream contained invalid UTF-8 bytes: ${formatErrorDetail(error)}`,
              error,
            );
          }
          let newlineIdx = pendingLine.indexOf("\n");
          while (newlineIdx >= 0) {
            const line = pendingLine.slice(0, newlineIdx);
            pendingLine = pendingLine.slice(newlineIdx + 1);
            await processLine(line);
            newlineIdx = pendingLine.indexOf("\n");
          }
        }
      }
    } finally {
      if (!streamCompleted && !streamCancelled) {
        await streamReader.cancel().catch(() => {});
        streamCancelled = true;
      }
      try {
        streamReader.releaseLock();
      } catch {
        // Reader lock already released.
      }
      streamReader = undefined;
    }

    if (pendingLine.length > 0) {
      throw new ExportDeliveryError(
        "invalid_response",
        "EXPORT_STREAM_TRUNCATED",
        "JSONL export stream ended mid-record without a newline terminator.",
      );
    }

    await jsonlHandle.close();
    jsonlHandle = undefined;

    if (adapter.finalize !== undefined) {
      const finalized = adapter.finalize(options.strict === true);
      gapsCount += finalized.additionalGapsCount;
      if (finalized.incomplete) {
        complete = false;
      }
    }

    const attachmentPaths: string[] = [];
    let totalAttachmentBytes = 0;

    for (const att of inlineAttachments.values()) {
      if (options.signal?.aborted) {
        throw new ExportDeliveryError(
          "aborted",
          "OPERATION_ABORTED",
          "Export aborted by signal.",
          options.signal.reason,
        );
      }

      const payload = await options.fetchAttachment(
        {
          attachmentId: att.attachmentId,
          sessionId: att.sessionId,
          relativeExportPath: att.relativeExportPath,
          ...(att.mediaType !== undefined ? { mediaType: att.mediaType } : {}),
          ...(att.originalName !== undefined
            ? { originalName: att.originalName }
            : {}),
          ...(att.byteLength !== undefined
            ? { byteLength: att.byteLength }
            : {}),
          ...(att.sha256 !== undefined ? { sha256: att.sha256 } : {}),
        },
        options.signal,
      );

      const payloadStream =
        payload.bytes instanceof Uint8Array ? undefined : payload.bytes;
      const payloadSha = payload.sha256?.trim().toLowerCase();

      if (
        payload.byteLength !== undefined &&
        att.byteLength !== undefined &&
        payload.byteLength !== att.byteLength
      ) {
        await cancelStreamSafely(payloadStream);
        throw new ExportDeliveryError(
          "invalid_response",
          "ATTACHMENT_SIZE_MISMATCH",
          `Attachment '${att.attachmentId}' declared byteLength (${String(payload.byteLength)}) does not match expected byteLength (${String(att.byteLength)}).`,
        );
      }
      if (
        payloadSha !== undefined &&
        payloadSha.length > 0 &&
        att.sha256 !== undefined &&
        payloadSha !== att.sha256
      ) {
        await cancelStreamSafely(payloadStream);
        throw new ExportDeliveryError(
          "invalid_response",
          "ATTACHMENT_CHECKSUM_MISMATCH",
          `Attachment '${att.attachmentId}' sha256 (${payloadSha}) does not match expected sha256 (${att.sha256}).`,
        );
      }

      const written = await writeVerifiedBytesToFile({
        bytes: payload.bytes,
        targetPath: att.stagedPath,
        expectedByteSize: att.byteLength ?? payload.byteLength,
        expectedSha256: att.sha256 ?? payloadSha,
        signal: options.signal,
        streamLabel: `Attachment '${att.attachmentId}'`,
      });

      totalAttachmentBytes += written.byteSize;
      attachmentPaths.push(att.relativeExportPath);
    }

    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal.reason,
      );
    }

    // Re-verify destination path safety and reserved-name conflicts right before commit.
    validateExportDirectoryDestination(outDir, options.cwd);

    try {
      createdParents = ensureMissingParentDirs(outParentDir);
      const existingDestStat = lstatSafe(outDir);

      if (existingDestStat === undefined) {
        renameImpl(stagingDir, outDir);
        stagingConsumed = true;
      } else {
        const targetJsonl = path.join(outDir, adapter.fileName);
        const targetAttachments = path.join(outDir, "attachments");
        const stagedJsonl = path.join(stagingDir, adapter.fileName);
        const stagedAttachments = path.join(stagingDir, "attachments");
        let movedAttachments = false;

        const existingNames = findExistingReservedExportNames(outDir);
        if (existingNames.length > 0) {
          throw new ExportDeliveryError(
            "state_conflict",
            "EXPORT_DESTINATION_EXISTS",
            `Export destination '${outDir}' already contains export artifacts (${existingNames.join(", ")}); choose a new directory or remove existing export files first.`,
          );
        }
        try {
          if (lstatSafe(stagedAttachments) !== undefined) {
            renameImpl(stagedAttachments, targetAttachments);
            movedAttachments = true;
          }
          for (const reservedName of RESERVED_EXPORT_ARTIFACT_NAMES) {
            if (reservedName === "attachments") {
              continue;
            }
            if (lstatSafe(path.join(outDir, reservedName)) !== undefined) {
              throw new ExportDeliveryError(
                "state_conflict",
                "EXPORT_DESTINATION_EXISTS",
                `Export destination '${outDir}' already contains export artifacts (${reservedName}); choose a new directory or remove existing export files first.`,
              );
            }
          }
          renameImpl(stagedJsonl, targetJsonl);
        } catch (commitError) {
          if (movedAttachments && lstatSafe(targetAttachments) !== undefined) {
            try {
              renameImpl(targetAttachments, stagedAttachments);
            } catch {
              try {
                rmSync(targetAttachments, { recursive: true, force: true });
              } catch {
                // Best-effort rollback of newly moved attachments.
              }
            }
          }
          throw commitError;
        }
      }
    } catch (error) {
      if (error instanceof ExportDeliveryError) {
        throw error;
      }
      throw new ExportDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to commit export bundle to '${outDir}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    const recordCountsByType: Record<string, number> = {};
    for (const [key, count] of [...countsByType.entries()].toSorted(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
    )) {
      recordCountsByType[key] = count;
    }

    return {
      outDir,
      filePath: finalJsonlPath,
      recordsCount,
      recordCountsByType,
      gapsCount,
      complete,
      inlineAttachmentsDownloaded: attachmentPaths.length,
      externalReferencesCount,
      totalAttachmentBytes,
      attachmentPaths,
    };
  } catch (error) {
    if (options.signal?.aborted || isAbortLikeError(error, options.signal)) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal?.reason ?? error,
      );
    }
    throw error;
  } finally {
    await jsonlHandle?.close().catch(() => {});
    if (!streamCompleted && !streamCancelled) {
      await cancelStreamSafely(options.stream, streamReader);
    }
    if (
      createdParents.length > 0 &&
      outDir.length > 0 &&
      lstatSafe(outDir) === undefined
    ) {
      cleanupEmptyCreatedDirs(createdParents);
    }
    if (stagingDir !== undefined && !stagingConsumed) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort staging cleanup.
      }
    }
  }
}

function describeIncompleteArchiveRecord(record: ArchiveExportRecord): string {
  switch (record.recordType) {
    case "transcript_entry":
      return `Strict export rejected incomplete transcript_entry '${record.entryId}' (kind=${record.kind}, completeness=${record.completeness}).`;
    case "turn":
    case "turn_observation":
      return `Strict export rejected incomplete ${record.recordType} '${record.turnId}' (status=${record.status}, replyDeliveryStatus=${record.replyDeliveryStatus}, hasTranscriptGap=${String(record.hasTranscriptGap)}).`;
    case "tool_call":
      return `Strict export rejected incomplete tool_call '${record.toolCallId}' (status=${record.status}, completeness=${record.completeness}).`;
    case "tool_call_observation":
      return `Strict export rejected incomplete tool_call_observation '${record.toolCallId}' (status=${record.toolCall.status}, completeness=${record.toolCall.completeness}).`;
    case "ticket_graph_observation":
      return `Strict export rejected incomplete ticket_graph_observation '${record.factId}' (completeness=${record.completeness}).`;
    case "ticket_change":
      return `Strict export rejected incomplete ticket_change '${record.changeId}' (fileState=${record.fileState}, historyState=${record.historyState}).`;
    default:
      return `Strict export rejected incomplete ${record.recordType} record.`;
  }
}

/**
 * Incrementally streams a local single-session `transcript.jsonl` export bundle
 * and its inline attachments into a staging directory, verifying paths,
 * metadata consistency, byte sizes, SHA-256 digests, and optional `--strict`
 * completeness before atomically committing into `outputDir`.
 *
 * Refuses destinations that already contain `archive.jsonl`, `transcript.jsonl`,
 * or `attachments` (`EXPORT_DESTINATION_EXISTS`) on both pre-flight and
 * pre-commit checks, never overwrites existing export artifacts, and leaves
 * unrelated files untouched.
 */
export async function deliverExportBundleToDirectory(
  options: DeliverExportBundleOptions,
): Promise<DeliverExportBundleResult> {
  const result = await deliverNdjsonBundleToDirectory(options, {
    fileName: "transcript.jsonl",
    parseRecord: (raw) => {
      const parsed = portableExportRecordSchema.safeParse(raw);
      if (parsed.success) {
        return { success: true, data: parsed.data };
      }
      const issue = parsed.error.issues[0];
      const detail =
        issue !== undefined
          ? `${issue.path.join(".") || "record"}: ${issue.message}`
          : "schema validation failed";
      return { success: false, message: detail, cause: parsed.error };
    },
    isGap: isExportRecordGap,
    isIncomplete: isExportRecordIncomplete,
    describeIncomplete: (record) =>
      `Strict export rejected incomplete record '${record.entryId}' (kind=${record.kind}, completeness=${record.completeness}${record.turnStatus !== undefined ? `, turnStatus=${record.turnStatus}` : ""}).`,
    getAttachment: (record) =>
      record.attachment !== undefined
        ? { sessionId: record.sessionId, attachment: record.attachment }
        : undefined,
  });

  return {
    outDir: result.outDir,
    transcriptPath: result.filePath,
    recordsCount: result.recordsCount,
    gapsCount: result.gapsCount,
    complete: result.complete,
    inlineAttachmentsDownloaded: result.inlineAttachmentsDownloaded,
    externalReferencesCount: result.externalReferencesCount,
    totalAttachmentBytes: result.totalAttachmentBytes,
    attachmentPaths: [...result.attachmentPaths],
  };
}

/**
 * Incrementally streams a Hub v2 multi-record-type `archive.jsonl` export
 * bundle and inline attachments referenced by `transcript_entry` records into
 * a staging directory, verifying schemas, paths, metadata consistency, byte
 * sizes, SHA-256 digests, and optional `--strict` completeness before
 * atomically committing into `outputDir`.
 *
 * Refuses destinations that already contain `archive.jsonl`, `transcript.jsonl`,
 * or `attachments` (`EXPORT_DESTINATION_EXISTS`) on both pre-flight and
 * pre-commit checks, never overwrites existing export artifacts, and leaves
 * unrelated files untouched.
 */
export async function deliverArchiveExportBundleToDirectory(
  options: DeliverArchiveExportBundleOptions,
): Promise<ArchiveExportOutput> {
  const seenFactIds = new Set<string>();
  const seenSessionIds = new Set<string>();
  const seenTurnIds = new Set<string>();
  const seenToolCallKeys = new Set<string>();
  const seenMilestoneIds = new Set<string>();
  const seenEntryIds = new Set<string>();
  const seenLedgerIds = new Set<string>();
  const seenSnapshotIds = new Set<string>();
  const seenChangeIds = new Set<string>();
  const writtenOriginTurnIds = new Set<string>();

  const claimUniqueId = (
    set: Set<string>,
    value: string,
    label: string,
  ): void => {
    if (set.has(value)) {
      throw new ExportDeliveryError(
        "invalid_response",
        "INVALID_EXPORT_RECORD",
        `Duplicate ${label} '${value}' in archive export stream.`,
      );
    }
    set.add(value);
  };

  const result = await deliverNdjsonBundleToDirectory(options, {
    fileName: "archive.jsonl",
    parseRecord: (raw) => {
      const parsed = archiveExportRecordSchema.safeParse(raw);
      if (parsed.success) {
        return { success: true, data: parsed.data };
      }
      const issue = parsed.error.issues[0];
      const detail =
        issue !== undefined
          ? `${issue.path.join(".") || "record"}: ${issue.message}`
          : "schema validation failed";
      return { success: false, message: detail, cause: parsed.error };
    },
    isGap: isArchiveExportRecordGap,
    isIncomplete: isArchiveExportRecordIncomplete,
    describeIncomplete: describeIncompleteArchiveRecord,
    getRecordType: (record) => record.recordType,
    onRecord: (record) => {
      if ("factId" in record) {
        claimUniqueId(
          seenFactIds,
          record.factId,
          `${record.recordType} factId`,
        );
      }
      switch (record.recordType) {
        case "session":
          claimUniqueId(seenSessionIds, record.sessionId, "session sessionId");
          break;
        case "turn":
          claimUniqueId(seenTurnIds, record.turnId, "turn turnId");
          break;
        case "tool_call":
          claimUniqueId(
            seenToolCallKeys,
            `${record.sessionId}\0${record.toolCallId}`,
            `tool_call (sessionId=${record.sessionId}, toolCallId=${record.toolCallId})`,
          );
          break;
        case "milestone":
          claimUniqueId(
            seenMilestoneIds,
            record.milestoneId,
            "milestone milestoneId",
          );
          break;
        case "transcript_entry":
          claimUniqueId(
            seenEntryIds,
            record.entryId,
            "transcript_entry entryId",
          );
          break;
        case "usage_ledger":
          claimUniqueId(
            seenLedgerIds,
            record.ledgerId,
            "usage_ledger ledgerId",
          );
          break;
        case "quota_snapshot":
          claimUniqueId(
            seenSnapshotIds,
            record.snapshotId,
            "quota_snapshot snapshotId",
          );
          break;
        case "ticket_change":
          claimUniqueId(
            seenChangeIds,
            record.changeId,
            "ticket_change changeId",
          );
          if (
            options.exportKind === "ticket_graph" &&
            record.fileState === "written" &&
            record.ticketChangeOrigin !== undefined
          ) {
            writtenOriginTurnIds.add(record.ticketChangeOrigin.turnId);
          }
          break;
        case "session_observation":
        case "worktree_reclamation":
        case "turn_observation":
        case "tool_call_observation":
        case "ticket_graph_observation":
          break;
      }
    },
    finalize: (strict) => {
      if (options.exportKind !== "ticket_graph") {
        return { additionalGapsCount: 0, incomplete: false };
      }
      const missingTurnIds = [...writtenOriginTurnIds].filter(
        (turnId) => !seenTurnIds.has(turnId),
      );
      if (missingTurnIds.length === 0) {
        return { additionalGapsCount: 0, incomplete: false };
      }
      if (strict) {
        throw new ExportDeliveryError(
          "state_conflict",
          "EXPORT_INCOMPLETE",
          `Strict ticket_graph export rejected missing archived write turn(s): ${missingTurnIds.join(", ")}.`,
        );
      }
      return {
        additionalGapsCount: missingTurnIds.length,
        incomplete: true,
      };
    },
    getAttachment: (record) =>
      record.recordType === "transcript_entry" &&
      record.attachment !== undefined
        ? { sessionId: record.sessionId, attachment: record.attachment }
        : undefined,
  });

  return {
    outDir: result.outDir,
    archivePath: result.filePath,
    exportKind: options.exportKind,
    recordsCount: result.recordsCount,
    recordCountsByType: result.recordCountsByType,
    gapsCount: result.gapsCount,
    complete: result.complete,
    inlineAttachmentsDownloaded: result.inlineAttachmentsDownloaded,
    externalReferencesCount: result.externalReferencesCount,
    totalAttachmentBytes: result.totalAttachmentBytes,
    attachmentPaths: [...result.attachmentPaths],
  };
}

export type DeliverTicketArchiveExportOptions = {
  readonly stream: ReadableStream<Uint8Array>;
  readonly outputDir: string;
  readonly cwd?: string | undefined;
  readonly strict?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional filesystem rename implementation for boundary fault-recovery tests. */
  readonly renameSync?:
    | ((oldPath: string, newPath: string) => void)
    | undefined;
};

/**
 * Incrementally streams v2 ticket export NDJSON (`ticket_graph_observation`
 * and `ticket_change`) into a staging directory, verifying schema, identifier
 * uniqueness, and optional `--strict` completeness before atomically committing
 * `<outDir>/archive.jsonl`.
 *
 * Refuses destinations containing `archive.jsonl`, `transcript.jsonl`, or
 * `attachments` (`EXPORT_DESTINATION_EXISTS`) on both pre-flight and pre-commit
 * checks while preserving unrelated sibling files. Zero matching records write
 * an empty 0-byte `archive.jsonl`.
 */
export async function deliverTicketArchiveExport(
  options: DeliverTicketArchiveExportOptions,
): Promise<ArchiveExportOutput> {
  let streamReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let streamCompleted = false;
  let streamCancelled = false;
  let stagingDir: string | undefined;
  let stagingConsumed = false;
  let createdParents: readonly string[] = [];
  let jsonlHandle: Awaited<ReturnType<typeof open>> | undefined;
  let outDir = "";
  const renameImpl = options.renameSync ?? renameSync;

  try {
    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal.reason,
      );
    }

    const initialValidation = validateExportDirectoryDestination(
      options.outputDir,
      options.cwd,
    );
    outDir = initialValidation.outDir;
    const { outParentDir, existingAncestor } = initialValidation;

    const stagingParent =
      lstatSafe(outParentDir) !== undefined ? outParentDir : existingAncestor;

    try {
      stagingDir = mkdtempSync(path.join(stagingParent, ".star-export-"));
      const realStagingParent = realpathSync(stagingParent);
      const realStagingDir = realpathSync(stagingDir);
      if (!realStagingDir.startsWith(`${realStagingParent}${path.sep}`)) {
        throw new Error(
          `Staging directory '${stagingDir}' resolved outside '${stagingParent}'.`,
        );
      }
    } catch (error) {
      throw new ExportDeliveryError(
        "invalid_argument",
        "EXPORT_FAILED",
        `Failed to create staging directory for export: ${formatErrorDetail(error)}`,
        error,
      );
    }

    const stagedArchivePath = path.join(stagingDir, "archive.jsonl");
    const finalArchivePath = path.join(outDir, "archive.jsonl");

    const seenFactIds = new Set<string>();
    const seenChangeIds = new Set<string>();
    const recordCountsByType: Record<string, number> = {};
    let recordsCount = 0;
    let gapsCount = 0;
    let complete = true;

    jsonlHandle = await open(stagedArchivePath, "wx", 0o644);
    streamReader = options.stream.getReader();
    const decoder = new TextDecoder("utf8", { fatal: true });
    let pendingLine = "";

    const processLine = async (rawLine: string): Promise<void> => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_JSON",
          "Encountered unexpected empty line in NDJSON export stream.",
        );
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(line);
      } catch (error) {
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_JSON",
          `Invalid JSON in NDJSON export stream: ${formatErrorDetail(error)}`,
          error,
        );
      }

      const parsedRecord = ticketExportRecordSchema.safeParse(parsedJson);
      if (!parsedRecord.success) {
        const issue = parsedRecord.error.issues[0];
        const detail =
          issue !== undefined
            ? `${issue.path.join(".") || "record"}: ${issue.message}`
            : "schema validation failed";
        throw new ExportDeliveryError(
          "invalid_response",
          "INVALID_EXPORT_RECORD",
          `Ticket export record failed schema validation (${detail}).`,
          parsedRecord.error,
        );
      }
      const record = parsedRecord.data;

      if (record.recordType === "ticket_graph_observation") {
        if (seenFactIds.has(record.factId)) {
          throw new ExportDeliveryError(
            "invalid_response",
            "INVALID_EXPORT_RECORD",
            `Duplicate ticket_graph_observation factId '${record.factId}' in export stream.`,
          );
        }
        seenFactIds.add(record.factId);
      } else {
        if (seenChangeIds.has(record.changeId)) {
          throw new ExportDeliveryError(
            "invalid_response",
            "INVALID_EXPORT_RECORD",
            `Duplicate ticket_change changeId '${record.changeId}' in export stream.`,
          );
        }
        seenChangeIds.add(record.changeId);
      }

      if (isTicketExportRecordIncomplete(record)) {
        gapsCount += 1;
        complete = false;
        if (options.strict === true) {
          const idLabel =
            record.recordType === "ticket_graph_observation"
              ? `factId=${record.factId}, completeness=${record.completeness}`
              : `changeId=${record.changeId}, fileState=${record.fileState}, historyState=${record.historyState}`;
          throw new ExportDeliveryError(
            "state_conflict",
            "EXPORT_INCOMPLETE",
            `Strict export rejected incomplete ${record.recordType} record (${idLabel}).`,
          );
        }
      }

      await jsonlHandle!.write(`${line}\n`, undefined, "utf8");
      recordsCount += 1;
      recordCountsByType[record.recordType] =
        (recordCountsByType[record.recordType] ?? 0) + 1;
    };

    try {
      while (true) {
        if (options.signal?.aborted) {
          await streamReader.cancel().catch(() => {});
          streamCancelled = true;
          throw new ExportDeliveryError(
            "aborted",
            "OPERATION_ABORTED",
            "Export aborted by signal.",
            options.signal.reason,
          );
        }
        let readResult: Awaited<ReturnType<typeof streamReader.read>>;
        try {
          readResult = await streamReader.read();
        } catch (error) {
          await streamReader.cancel().catch(() => {});
          streamCancelled = true;
          if (isAbortLikeError(error, options.signal)) {
            throw new ExportDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              "Export aborted by signal.",
              options.signal?.reason ?? error,
            );
          }
          throw new ExportDeliveryError(
            "transport_failed",
            "EXPORT_STREAM_FAILED",
            `NDJSON export stream interrupted: ${formatErrorDetail(error)}`,
            error,
          );
        }
        if (readResult.done) {
          streamCompleted = true;
          if (options.signal?.aborted) {
            throw new ExportDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              "Export aborted by signal.",
              options.signal.reason,
            );
          }
          try {
            pendingLine += decoder.decode(new Uint8Array(0), { stream: false });
          } catch (error) {
            throw new ExportDeliveryError(
              "invalid_response",
              "INVALID_EXPORT_JSON",
              `Export stream contained invalid UTF-8 bytes: ${formatErrorDetail(error)}`,
              error,
            );
          }
          break;
        }
        if (readResult.value !== undefined && readResult.value.byteLength > 0) {
          try {
            pendingLine += decoder.decode(readResult.value, { stream: true });
          } catch (error) {
            throw new ExportDeliveryError(
              "invalid_response",
              "INVALID_EXPORT_JSON",
              `Export stream contained invalid UTF-8 bytes: ${formatErrorDetail(error)}`,
              error,
            );
          }
          let newlineIdx = pendingLine.indexOf("\n");
          while (newlineIdx >= 0) {
            const line = pendingLine.slice(0, newlineIdx);
            pendingLine = pendingLine.slice(newlineIdx + 1);
            await processLine(line);
            newlineIdx = pendingLine.indexOf("\n");
          }
        }
      }
    } finally {
      if (!streamCompleted && !streamCancelled) {
        await streamReader.cancel().catch(() => {});
        streamCancelled = true;
      }
      try {
        streamReader.releaseLock();
      } catch {
        // Reader lock already released.
      }
      streamReader = undefined;
    }

    if (pendingLine.length > 0) {
      throw new ExportDeliveryError(
        "invalid_response",
        "EXPORT_STREAM_TRUNCATED",
        "JSONL export stream ended mid-record without a newline terminator.",
      );
    }

    await jsonlHandle.close();
    jsonlHandle = undefined;

    if (options.signal?.aborted) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal.reason,
      );
    }

    // Re-verify destination path safety and all three reserved names right before commit.
    validateExportDirectoryDestination(outDir, options.cwd);

    try {
      createdParents = ensureMissingParentDirs(outParentDir);
      const existingDestStat = lstatSafe(outDir);

      if (existingDestStat === undefined) {
        renameImpl(stagingDir, outDir);
        stagingConsumed = true;
      } else {
        const existingNames = findExistingReservedExportNames(outDir);
        if (existingNames.length > 0) {
          throw new ExportDeliveryError(
            "state_conflict",
            "EXPORT_DESTINATION_EXISTS",
            `Export destination '${outDir}' already contains export artifacts (${existingNames.join(", ")}); choose a new directory or remove existing export files first.`,
          );
        }
        renameImpl(stagedArchivePath, finalArchivePath);
      }
    } catch (error) {
      if (error instanceof ExportDeliveryError) {
        throw error;
      }
      throw new ExportDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to commit export bundle to '${outDir}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    return {
      outDir,
      archivePath: finalArchivePath,
      exportKind: "ticket_window",
      recordsCount,
      recordCountsByType,
      gapsCount,
      complete,
      inlineAttachmentsDownloaded: 0,
      externalReferencesCount: 0,
      totalAttachmentBytes: 0,
      attachmentPaths: [],
    };
  } catch (error) {
    if (options.signal?.aborted || isAbortLikeError(error, options.signal)) {
      throw new ExportDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Export aborted by signal.",
        options.signal?.reason ?? error,
      );
    }
    throw error;
  } finally {
    await jsonlHandle?.close().catch(() => {});
    if (!streamCompleted && !streamCancelled) {
      await cancelStreamSafely(options.stream, streamReader);
    }
    if (
      createdParents.length > 0 &&
      outDir.length > 0 &&
      lstatSafe(outDir) === undefined
    ) {
      cleanupEmptyCreatedDirs(createdParents);
    }
    if (stagingDir !== undefined && !stagingConsumed) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Best-effort staging cleanup.
      }
    }
  }
}
