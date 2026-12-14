import { createHash, randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
} from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export type AttachmentDeliveryErrorCategory =
  | "invalid_argument"
  | "invalid_response"
  | "transport_failed"
  | "aborted";

/**
 * Error raised when validating or atomically delivering a binary attachment
 * to a destination file fails.
 */
export class AttachmentDeliveryError extends Error {
  override readonly name = "AttachmentDeliveryError";
  readonly category: AttachmentDeliveryErrorCategory;
  readonly code: string;

  constructor(
    category: AttachmentDeliveryErrorCategory,
    code: string,
    message: string,
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.category = category;
    this.code = code;
  }
}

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

function resolveTrustBase(resolvedPath: string, baseCwd: string): string {
  const parsedRoot = path.parse(resolvedPath).root;
  const resolvedCwd = path.resolve(baseCwd);
  let resolvedTmp: string;
  try {
    resolvedTmp = realpathSync(path.resolve(tmpdir()));
  } catch {
    resolvedTmp = path.resolve(tmpdir());
  }
  const rawTmp = path.resolve(tmpdir());
  if (resolvedPath.startsWith(`${resolvedCwd}${path.sep}`)) {
    return resolvedCwd;
  }
  if (resolvedPath.startsWith(`${rawTmp}${path.sep}`)) {
    return rawTmp;
  }
  if (resolvedPath.startsWith(`${resolvedTmp}${path.sep}`)) {
    return resolvedTmp;
  }
  return parsedRoot;
}

/**
 * Validates that `outputPath` is a safe regular-file destination without
 * filesystem-root conflicts, directory conflicts, non-directory parents, or
 * symbolic links in the target or traversed parent directories.
 */
export function validateAttachmentOutputPath(
  outputPath: string,
  cwd?: string,
): { readonly resolvedPath: string; readonly parentDir: string } {
  if (outputPath.trim().length === 0 || outputPath.includes("\0")) {
    throw new AttachmentDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      "Attachment output path must be a non-empty file path.",
    );
  }

  let baseCwd: string;
  try {
    baseCwd = cwd ?? process.cwd();
  } catch (error) {
    throw new AttachmentDeliveryError(
      "invalid_argument",
      "INVALID_CWD",
      "Current working directory is unavailable; provide an explicit path.",
      error,
    );
  }

  const resolvedPath = path.isAbsolute(outputPath)
    ? path.resolve(outputPath)
    : path.resolve(baseCwd, outputPath);
  const parsedRoot = path.parse(resolvedPath).root;
  if (resolvedPath === parsedRoot) {
    throw new AttachmentDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Attachment destination '${resolvedPath}' cannot be a filesystem root.`,
    );
  }

  const parentDir = path.dirname(resolvedPath);
  const trustBase = resolveTrustBase(resolvedPath, baseCwd);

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
      let stat: Stats | undefined;
      try {
        stat = lstatSafe(cursor);
      } catch (error) {
        throw new AttachmentDeliveryError(
          "invalid_argument",
          "INVALID_OUTPUT_PATH",
          `Cannot inspect attachment destination parent '${cursor}': ${formatErrorDetail(error)}`,
          error,
        );
      }
      if (stat === undefined) {
        break;
      }
      if (stat.isSymbolicLink()) {
        throw new AttachmentDeliveryError(
          "invalid_argument",
          "INVALID_OUTPUT_PATH",
          `Attachment destination parent '${cursor}' must not traverse a symbolic link.`,
        );
      }
      if (!stat.isDirectory()) {
        throw new AttachmentDeliveryError(
          "invalid_argument",
          "INVALID_OUTPUT_PATH",
          `Attachment destination parent '${cursor}' exists and is not a directory.`,
        );
      }
    }
  }

  let parentStat: Stats | undefined;
  let existingStat: Stats | undefined;
  try {
    parentStat = lstatSafe(parentDir);
    existingStat = lstatSafe(resolvedPath);
  } catch (error) {
    throw new AttachmentDeliveryError(
      "invalid_argument",
      "INVALID_OUTPUT_PATH",
      `Cannot inspect attachment destination '${resolvedPath}': ${formatErrorDetail(error)}`,
      error,
    );
  }

  if (parentStat !== undefined) {
    if (parentStat.isSymbolicLink()) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination parent '${parentDir}' must not be a symbolic link.`,
      );
    }
    if (!parentStat.isDirectory()) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination parent '${parentDir}' is not a directory.`,
      );
    }
  }

  if (existingStat !== undefined) {
    if (existingStat.isSymbolicLink()) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' must not be a symbolic link.`,
      );
    }
    if (existingStat.isDirectory()) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' is a directory; pass a file path to --out.`,
      );
    }
    if (!existingStat.isFile()) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "INVALID_OUTPUT_PATH",
        `Attachment destination '${resolvedPath}' exists and is not a regular file.`,
      );
    }
  }

  return { resolvedPath, parentDir };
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

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return true;
  }
  return error instanceof Error && error.name === "AbortError";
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
  if (options.signal?.aborted) {
    throw new AttachmentDeliveryError(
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
  const normalizedExpectedSha = options.expectedSha256?.trim().toLowerCase();

  let createdParents: readonly string[] = [];
  try {
    createdParents = ensureMissingParentDirs(parentDir);
  } catch (error) {
    throw new AttachmentDeliveryError(
      "invalid_argument",
      "WRITE_FAILED",
      `Failed to prepare destination directory '${parentDir}': ${formatErrorDetail(error)}`,
      error,
    );
  }

  const tempPath = path.join(
    parentDir,
    `.${path.basename(resolvedPath)}.tmp-${String(process.pid)}-${randomUUID()}`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let committed = false;

  try {
    try {
      handle = await open(tempPath, "wx", 0o644);
    } catch (error) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to create temporary attachment file '${tempPath}': ${formatErrorDetail(error)}`,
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
        throw new AttachmentDeliveryError(
          "aborted",
          "OPERATION_ABORTED",
          "Attachment delivery was aborted by the caller.",
          options.signal.reason,
        );
      }
      try {
        await writeChunk(options.bytes);
      } catch (error) {
        if (error instanceof AttachmentDeliveryError) {
          throw error;
        }
        throw new AttachmentDeliveryError(
          "invalid_argument",
          "WRITE_FAILED",
          `Failed writing attachment bytes to '${tempPath}': ${formatErrorDetail(error)}`,
          error,
        );
      }
    } else {
      const reader = options.bytes.getReader();
      try {
        while (true) {
          if (options.signal?.aborted) {
            await reader.cancel().catch(() => {});
            throw new AttachmentDeliveryError(
              "aborted",
              "OPERATION_ABORTED",
              "Attachment delivery was aborted by the caller.",
              options.signal.reason,
            );
          }
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            await reader.cancel().catch(() => {});
            if (isAbortLikeError(error, options.signal)) {
              throw new AttachmentDeliveryError(
                "aborted",
                "OPERATION_ABORTED",
                "Attachment delivery was aborted by the caller.",
                options.signal?.reason ?? error,
              );
            }
            throw new AttachmentDeliveryError(
              "transport_failed",
              "ATTACHMENT_STREAM_FAILED",
              `Attachment stream interrupted: ${formatErrorDetail(error)}`,
              error,
            );
          }
          if (chunk.done) {
            break;
          }
          if (chunk.value !== undefined && chunk.value.byteLength > 0) {
            try {
              await writeChunk(chunk.value);
            } catch (error) {
              await reader.cancel().catch(() => {});
              if (error instanceof AttachmentDeliveryError) {
                throw error;
              }
              throw new AttachmentDeliveryError(
                "invalid_argument",
                "WRITE_FAILED",
                `Failed writing attachment bytes to '${tempPath}': ${formatErrorDetail(error)}`,
                error,
              );
            }
          }
        }
      } finally {
        reader.releaseLock();
      }
    }

    await handle.close();
    handle = undefined;

    if (options.signal?.aborted) {
      throw new AttachmentDeliveryError(
        "aborted",
        "OPERATION_ABORTED",
        "Attachment delivery was aborted by the caller.",
        options.signal.reason,
      );
    }

    if (
      options.expectedByteSize !== undefined &&
      bytesWritten !== options.expectedByteSize
    ) {
      throw new AttachmentDeliveryError(
        "invalid_response",
        "ATTACHMENT_SIZE_MISMATCH",
        `Attachment size mismatch: received ${String(bytesWritten)} bytes, expected ${String(options.expectedByteSize)}.`,
      );
    }

    const actualSha256 = hash.digest("hex");
    if (
      normalizedExpectedSha !== undefined &&
      normalizedExpectedSha.length > 0 &&
      actualSha256 !== normalizedExpectedSha
    ) {
      throw new AttachmentDeliveryError(
        "invalid_response",
        "ATTACHMENT_CHECKSUM_MISMATCH",
        `Attachment SHA-256 mismatch: got ${actualSha256}, expected ${normalizedExpectedSha}.`,
      );
    }

    // Re-validate final destination immediately prior to atomic rename.
    validateAttachmentOutputPath(resolvedPath, options.cwd);

    try {
      renameSync(tempPath, resolvedPath);
      committed = true;
    } catch (error) {
      throw new AttachmentDeliveryError(
        "invalid_argument",
        "WRITE_FAILED",
        `Failed to commit attachment file '${resolvedPath}': ${formatErrorDetail(error)}`,
        error,
      );
    }

    return {
      outputPath: resolvedPath,
      byteSize: bytesWritten,
      sha256: actualSha256,
    };
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {});
    }
    if (!committed) {
      try {
        rmSync(tempPath, { force: true });
      } catch {
        // Best-effort temp cleanup.
      }
      cleanupEmptyCreatedDirs(createdParents);
    }
  }
}
