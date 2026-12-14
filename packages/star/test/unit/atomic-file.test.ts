import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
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
import { fileURLToPath } from "node:url";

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
    readonly onCancel?: () => void;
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
    cancel() {
      options?.onCancel?.();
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

    let midAbortCancelled = false;
    const ac = new AbortController();
    setTimeout(() => ac.abort("cancel-write"), 15);
    const abortTarget = path.join(workDir, "new-parent", "aborted.bin");
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("chunk-1"), Buffer.from("chunk-2")], {
            delayPerChunkMs: 40,
            onCancel: () => {
              midAbortCancelled = true;
            },
          }),
          outputPath: abortTarget,
          cwd: workDir,
          signal: ac.signal,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError && err.category === "aborted",
    );
    assert.equal(midAbortCancelled, true);
    assert.equal(existsSync(abortTarget), false);
    assert.equal(existsSync(path.join(workDir, "new-parent")), false);

    // No stray `.tmp-*` files remain in workDir.
    assert.equal(
      readdirSync(workDir).some((name) => name.includes(".tmp-")),
      false,
    );
  });

  void it("rejects intermediate and cwd symlinks outside cwd and os.tmpdir() from the filesystem root", async (t) => {
    const varTmpDir = mkdtempSync(path.join("/var/tmp", "star-atomic-vt-"));
    const tmpWorkDir = mkdtempSync(path.join(tmpdir(), "star-atomic-cwd-"));
    t.after(() => {
      rmSync(varTmpDir, { recursive: true, force: true });
      rmSync(tmpWorkDir, { recursive: true, force: true });
    });

    const victimDir = path.join(varTmpDir, "victim");
    const victimNestedDir = path.join(victimDir, "nested");
    mkdirSync(victimNestedDir, { recursive: true });
    const victimFile = path.join(victimNestedDir, "keep.txt");
    writeFileSync(victimFile, "VICTIM_INTACT", "utf8");

    const outDir = path.join(varTmpDir, "out");
    mkdirSync(outDir, { recursive: true });
    const symDir = path.join(outDir, "sym");
    symlinkSync(victimDir, symDir);

    // 1. Absolute path outside cwd and os.tmpdir() traversing an intermediate symlink.
    const absAttackPath = path.join(symDir, "nested", "keep.txt");
    assert.throws(
      () => validateAttachmentOutputPath(absAttackPath, tmpWorkDir),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: Buffer.from("PWNED"),
          outputPath: absAttackPath,
          cwd: tmpWorkDir,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(readFileSync(victimFile, "utf8"), "VICTIM_INTACT");

    // 2. Relative `..` path escaping cwd into /var/tmp intermediate symlink.
    const nestedCwd = path.join(varTmpDir, "repo", "sub");
    mkdirSync(nestedCwd, { recursive: true });
    const relAttackPath = path.join(
      "..",
      "..",
      "out",
      "sym",
      "nested",
      "keep.txt",
    );
    assert.throws(
      () => validateAttachmentOutputPath(relAttackPath, nestedCwd),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(readFileSync(victimFile, "utf8"), "VICTIM_INTACT");

    // 3. Symlinked cwd itself must be caught from root even for relative paths inside cwd.
    const symCwd = path.join(tmpWorkDir, "sym-cwd");
    symlinkSync(victimDir, symCwd);
    assert.throws(
      () =>
        validateAttachmentOutputPath(path.join("nested", "keep.txt"), symCwd),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.throws(
      () => validateAttachmentOutputPath("keep.txt", symCwd),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.throws(
      () =>
        validateAttachmentOutputPath(
          path.join(symDir, "uncreated-nested", "keep.txt"),
          tmpWorkDir,
        ),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(readFileSync(victimFile, "utf8"), "VICTIM_INTACT");
  });

  void it("cancels source ReadableStream when delivery fails or aborts before or after getReader()", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-atomic-cancel-"));
    chmodSync(workDir, 0o755);
    const roDir = path.join(workDir, "read-only");
    mkdirSync(roDir);
    chmodSync(roDir, 0o555);
    t.after(() => {
      chmodSync(roDir, 0o755);
      rmSync(workDir, { recursive: true, force: true });
    });

    // 1. Pre-aborted signal cancels unlocked stream immediately.
    let preAbortedCancelled = false;
    const preAbortedAc = new AbortController();
    preAbortedAc.abort("early-abort");
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("payload")], {
            onCancel: () => {
              preAbortedCancelled = true;
            },
          }),
          outputPath: path.join(workDir, "pre-aborted.bin"),
          cwd: workDir,
          signal: preAbortedAc.signal,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.code === "OPERATION_ABORTED",
    );
    assert.equal(preAbortedCancelled, true);

    // 2. Output path validation failure cancels unlocked stream before getReader().
    let invalidPathCancelled = false;
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("payload")], {
            onCancel: () => {
              invalidPathCancelled = true;
            },
          }),
          outputPath: workDir,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(invalidPathCancelled, true);

    // 3. Temp file open failure (WRITE_FAILED before getReader()) cancels unlocked stream.
    let openFailedCancelled = false;
    const longBasename = `${"a".repeat(240)}.bin`;
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeStream([Buffer.from("payload")], {
            onCancel: () => {
              openFailedCancelled = true;
            },
          }),
          outputPath: path.join(workDir, longBasename),
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof AttachmentDeliveryError && err.code === "WRITE_FAILED",
    );
    assert.equal(openFailedCancelled, true);

    // 4. Read-only parent directory (0o555) WRITE_FAILED cancels stream for both open() and mkdir() failures.
    const roTarget = path.join(roDir, "blocked.bin");
    const roNestedTarget = path.join(roDir, "uncreatable", "blocked.bin");
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      const atomicFileUrl = new URL(
        "../../src/shared/atomic-file.ts",
        import.meta.url,
      ).href;
      const script = `
        import assert from "node:assert/strict";
        const { deliverSingleAttachmentToFile } = await import(${JSON.stringify(atomicFileUrl)});
        for (const target of [${JSON.stringify(roTarget)}, ${JSON.stringify(roNestedTarget)}]) {
          let streamCancelled = false;
          const stream = new ReadableStream({
            pull(controller) { controller.enqueue(new Uint8Array(64)); },
            cancel() { streamCancelled = true; },
          });
          let caught;
          try {
            await deliverSingleAttachmentToFile({
              bytes: stream,
              outputPath: target,
              cwd: ${JSON.stringify(workDir)},
            });
          } catch (err) {
            caught = err;
          }
          assert.equal(caught?.code, "WRITE_FAILED");
          assert.equal(streamCancelled, true);
        }
      `;
      const sub = spawnSync(
        process.execPath,
        ["--conditions=source", "--input-type=module", "-e", script],
        {
          cwd: path.dirname(fileURLToPath(import.meta.url)),
          uid: 65534,
          gid: 65534,
          encoding: "utf8",
        },
      );
      assert.equal(
        sub.status,
        0,
        `Unprivileged 0o555 stream-cancel check failed:\n${sub.stderr}\n${sub.stdout}`,
      );
    } else {
      for (const target of [roTarget, roNestedTarget]) {
        let roCancelled = false;
        await assert.rejects(
          () =>
            deliverSingleAttachmentToFile({
              bytes: makeStream([Buffer.from("payload")], {
                onCancel: () => {
                  roCancelled = true;
                },
              }),
              outputPath: target,
              cwd: workDir,
            }),
          (err: unknown) =>
            err instanceof AttachmentDeliveryError &&
            err.code === "WRITE_FAILED",
        );
        assert.equal(roCancelled, true);
      }
    }

    // 5. Already-locked stream propagates original WRITE_FAILED without throwing TypeError in finally.
    const lockedStream = makeStream([Buffer.from("locked")]);
    const heldReader = lockedStream.getReader();
    try {
      await assert.rejects(
        () =>
          deliverSingleAttachmentToFile({
            bytes: lockedStream,
            outputPath: path.join(workDir, longBasename),
            cwd: workDir,
          }),
        (err: unknown) =>
          err instanceof AttachmentDeliveryError && err.code === "WRITE_FAILED",
      );
    } finally {
      await heldReader.cancel().catch(() => {});
      heldReader.releaseLock();
    }
  });
});
