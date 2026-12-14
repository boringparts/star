import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  AttachmentDeliveryError,
  deliverSingleAttachmentToFile,
  validateAttachmentOutputPath,
} from "../../src/shared/atomic-file.ts";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeStream(
  chunks: readonly Uint8Array[],
  options?: {
    readonly failAfterChunk?: number;
    readonly delayPerChunkMs?: number;
  },
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (
        options?.delayPerChunkMs !== undefined &&
        options.delayPerChunkMs > 0
      ) {
        await new Promise((r) => setTimeout(r, options.delayPerChunkMs));
      }
      if (
        options?.failAfterChunk !== undefined &&
        index >= options.failAfterChunk
      ) {
        controller.error(new Error("simulated stream drop"));
        return;
      }
      const next = chunks[index];
      if (next === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(next);
    },
  });
}

void describe("deliverSingleAttachmentToFile", () => {
  void it("atomically writes validated bytes and preserves unrelated existing files on failure or abort", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-atomic-file-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const payload = Buffer.from(
      "atomic-binary-\u0000-\u00ff-payload",
      "binary",
    );
    const payloadHash = sha256Hex(payload);

    // 1. Happy path into nested non-existent directory from ReadableStream.
    const nestedOut = path.join(workDir, "nested", "dir", "artifact.bin");
    const delivered = await deliverSingleAttachmentToFile({
      bytes: makeStream([payload.subarray(0, 8), payload.subarray(8)]),
      outputPath: nestedOut,
      cwd: workDir,
      expectedByteSize: payload.byteLength,
      expectedSha256: payloadHash,
    });
    assert.equal(delivered.outputPath, nestedOut);
    assert.equal(delivered.byteSize, payload.byteLength);
    assert.equal(delivered.sha256, payloadHash);
    assert.deepStrictEqual(readFileSync(nestedOut), payload);
    assert.deepStrictEqual(readdirSync(path.dirname(nestedOut)), [
      "artifact.bin",
    ]);

    // 2. Rejects directory conflict, symlink target, symlink parent, and file-as-parent.
    const dirTarget = path.join(workDir, "existing-dir");
    mkdirSync(dirTarget);
    assert.throws(
      () => validateAttachmentOutputPath(dirTarget, workDir),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument",
    );

    const symlinkTarget = path.join(workDir, "link.bin");
    symlinkSync(nestedOut, symlinkTarget);
    assert.throws(
      () => validateAttachmentOutputPath(symlinkTarget, workDir),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument",
    );

    const symlinkDir = path.join(workDir, "link-dir");
    symlinkSync(dirTarget, symlinkDir);
    assert.throws(
      () =>
        validateAttachmentOutputPath(
          path.join(symlinkDir, "child.bin"),
          workDir,
        ),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument",
    );

    const regularFileAsParent = path.join(workDir, "plain.txt");
    writeFileSync(regularFileAsParent, "keep-me", "utf8");
    assert.throws(
      () =>
        validateAttachmentOutputPath(
          path.join(regularFileAsParent, "child.bin"),
          workDir,
        ),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument",
    );

    // 3. Stream drop, size mismatch, SHA-256 mismatch, and AbortSignal preserve pre-existing target and clean temp files.
    const protectedOut = path.join(workDir, "protected.bin");
    writeFileSync(protectedOut, "ORIGINAL_CONTENT", "utf8");

    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("partial")], { failAfterChunk: 1 }),
          outputPath: protectedOut,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "transport_failed",
    );
    assert.equal(readFileSync(protectedOut, "utf8"), "ORIGINAL_CONTENT");

    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: payload,
          outputPath: protectedOut,
          cwd: workDir,
          expectedByteSize: payload.byteLength + 5,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_response",
    );
    assert.equal(readFileSync(protectedOut, "utf8"), "ORIGINAL_CONTENT");

    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: payload,
          outputPath: protectedOut,
          cwd: workDir,
          expectedSha256: "0".repeat(64),
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_response",
    );
    assert.equal(readFileSync(protectedOut, "utf8"), "ORIGINAL_CONTENT");

    const ac = new AbortController();
    setTimeout(() => ac.abort("cancel-write"), 15);
    const abortTarget = path.join(workDir, "new-parent", "aborted.bin");
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("chunk-1"), Buffer.from("chunk-2")], {
            delayPerChunkMs: 40,
          }),
          outputPath: abortTarget,
          cwd: workDir,
          signal: ac.signal,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError && err.category === "aborted",
    );
    assert.equal(existsSync(abortTarget), false);
    assert.equal(existsSync(path.join(workDir, "new-parent")), false);

    // No stray `.tmp-*` files remain in workDir.
    assert.equal(
      readdirSync(workDir).some((name) => name.includes(".tmp-")),
      false,
    );
  });
});
