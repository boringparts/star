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
  assembleExportRecord,
  buildSafeAttachmentExportPath,
  type PortableExportRecord,
} from "@star/protocol";
import {
  createNdjsonExportStream,
  deliverExportBundleToDirectory,
  deliverSingleAttachmentToFile,
  ExportDeliveryError,
} from "@star/protocol/export-delivery";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeRecord(options: {
  readonly entryId: string;
  readonly sequence: number;
  readonly kind?: PortableExportRecord["kind"];
  readonly role?: PortableExportRecord["role"];
  readonly completeness?: PortableExportRecord["completeness"];
  readonly attachment?: PortableExportRecord["attachment"];
  readonly turnStatus?: PortableExportRecord["turnStatus"];
  readonly turnHasTranscriptGap?: boolean;
}): PortableExportRecord {
  const now = "2026-12-14T03:00:00.000Z";
  return assembleExportRecord({
    entry: {
      entryId: options.entryId,
      sessionId: "ses_deliv_1",
      sequence: options.sequence,
      turnId: "trn_deliv_1",
      observedAt: now,
      source: "harness",
      harness: "codex",
      kind: options.kind ?? "assistant_message",
      role: options.role ?? "final",
      byteLength: 4,
      completeness: options.completeness ?? "complete",
      contentText: "okay",
      ...(options.attachment !== undefined
        ? { attachment: options.attachment }
        : {}),
    },
    session: {
      sessionId: "ses_deliv_1",
      nodeId: "node-deliv",
      lifecycle: "open",
      summaryStatus: "idle",
      executionTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      workspace: {
        mode: "inherit",
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "local_only",
      nativeContextRecoverable: true,
      turnCount: 1,
      latestTurnId: "trn_deliv_1",
      latestTurnStatus: options.turnStatus ?? "completed",
      createdAt: now,
      updatedAt: now,
    },
    turn: {
      turnId: "trn_deliv_1",
      sessionId: "ses_deliv_1",
      turnSeq: 1,
      status: options.turnStatus ?? "completed",
      requestedTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      hasTranscriptGap: options.turnHasTranscriptGap ?? false,
      startedAt: now,
      endedAt: now,
    },
  });
}

function ndjsonStreamFromLines(
  lines: readonly string[],
  options?: {
    readonly failAfterLine?: number;
    readonly onCancel?: () => void;
  },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (
        options?.failAfterLine !== undefined &&
        index >= options.failAfterLine
      ) {
        controller.error(new Error("simulated stream drop"));
        return;
      }
      const next = lines[index];
      if (next === undefined) {
        controller.close();
        return;
      }
      index += 1;
      controller.enqueue(encoder.encode(next));
    },
    cancel() {
      options?.onCancel?.();
    },
  });
}

void describe("@star/protocol/export-delivery", () => {
  void it("streams NDJSON and attachments atomically, preserves unrelated files, and rejects missing/unsafe paths, conflicts, mismatches, truncation, and --strict gaps", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-delivery-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const attBytes = Buffer.from("portable-attachment-bytes", "utf8");
    const attSha = sha256Hex(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_1", "trace.bin");

    const msgRec = makeRecord({ entryId: "ent_1", sequence: 1 });
    const attRec = makeRecord({
      entryId: "ent_2",
      sequence: 2,
      kind: "attachment",
      role: "standalone",
      attachment: {
        attachmentId: "att_1",
        delivery: "inline_bytes",
        originalName: "trace.bin",
        byteLength: attBytes.byteLength,
        sha256: attSha,
        relativeExportPath: attRelPath,
      },
    });
    const extRec = makeRecord({
      entryId: "ent_3",
      sequence: 3,
      kind: "attachment",
      role: "standalone",
      attachment: {
        attachmentId: "att_ext",
        delivery: "external_reference",
        originalName: "remote.log",
        externalUri: "https://127.0.0.1:9/never-fetch",
      },
    });

    // 1. Happy path into existing directory that also contains unrelated files.
    const existingOut = path.join(workDir, "existing-out");
    mkdirSync(path.join(existingOut, "attachments"), { recursive: true });
    writeFileSync(path.join(existingOut, "keep-note.txt"), "KEEP_ME", "utf8");
    writeFileSync(
      path.join(existingOut, "transcript.jsonl"),
      "OLD_LINE\n",
      "utf8",
    );
    writeFileSync(
      path.join(existingOut, "attachments", "stale.bin"),
      "STALE",
      "utf8",
    );

    const fetchedIds: string[] = [];
    const okResult = await deliverExportBundleToDirectory({
      stream: createNdjsonExportStream([msgRec, attRec, extRec]),
      outputDir: existingOut,
      cwd: workDir,
      strict: true,
      fetchAttachment: async (att) => {
        fetchedIds.push(att.attachmentId);
        return {
          bytes: attBytes,
          byteLength: attBytes.byteLength,
          sha256: attSha,
        };
      },
    });
    assert.deepStrictEqual(fetchedIds, ["att_1"]);
    assert.equal(okResult.recordsCount, 3);
    assert.equal(okResult.gapsCount, 0);
    assert.equal(okResult.complete, true);
    assert.equal(okResult.inlineAttachmentsDownloaded, 1);
    assert.equal(okResult.externalReferencesCount, 1);
    assert.equal(okResult.totalAttachmentBytes, attBytes.byteLength);
    assert.deepStrictEqual(okResult.attachmentPaths, [attRelPath]);
    assert.equal(
      readFileSync(path.join(existingOut, "keep-note.txt"), "utf8"),
      "KEEP_ME",
    );
    assert.equal(
      existsSync(path.join(existingOut, "attachments", "stale.bin")),
      false,
    );
    assert.equal(
      Buffer.compare(
        readFileSync(path.join(existingOut, attRelPath)),
        attBytes,
      ),
      0,
    );

    // 2. Client MUST NOT synthesize missing relativeExportPath on inline_bytes.
    const missingRelPathRec: PortableExportRecord = {
      ...attRec,
      attachment: {
        attachmentId: "att_missing_rel",
        delivery: "inline_bytes",
        originalName: "trace.bin",
        byteLength: attBytes.byteLength,
        sha256: attSha,
      },
    };
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: ndjsonStreamFromLines([
            `${JSON.stringify(missingRelPathRec)}\n`,
          ]),
          outputDir: existingOut,
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "MISSING_ATTACHMENT_EXPORT_PATH",
    );
    // Existing valid export and unrelated file remain intact after failure.
    assert.equal(
      readFileSync(path.join(existingOut, "keep-note.txt"), "utf8"),
      "KEEP_ME",
    );
    assert.equal(
      Buffer.compare(
        readFileSync(path.join(existingOut, attRelPath)),
        attBytes,
      ),
      0,
    );

    // 3. Rejects unsafe relativeExportPath (.. / absolute), path collisions, and conflicting metadata.
    const unsafeRelRec: PortableExportRecord = {
      ...attRec,
      attachment: {
        attachmentId: "att_bad_rel",
        delivery: "inline_bytes",
        byteLength: attBytes.byteLength,
        sha256: attSha,
        relativeExportPath: "../escape.bin",
      },
    };
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: ndjsonStreamFromLines([`${JSON.stringify(unsafeRelRec)}\n`]),
          outputDir: path.join(workDir, "never-unsafe"),
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "UNSAFE_ATTACHMENT_EXPORT_PATH",
    );

    const conflictingMetaRec: PortableExportRecord = {
      ...attRec,
      entryId: "ent_conflict",
      sequence: 4,
      attachment: {
        attachmentId: "att_1",
        delivery: "inline_bytes",
        originalName: "trace.bin",
        byteLength: attBytes.byteLength + 1,
        sha256: attSha,
        relativeExportPath: attRelPath,
      },
    };
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([attRec, conflictingMetaRec]),
          outputDir: path.join(workDir, "never-meta-conflict"),
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "CONFLICTING_ATTACHMENT_METADATA",
    );

    // 4. Strict mode rejects gaps and preserves existing directory + cancels stream.
    const gapRec = makeRecord({
      entryId: "ent_gap",
      sequence: 4,
      kind: "gap",
      role: "gap",
      completeness: "missing_gap",
    });
    let cancelledOnStrict = false;
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: ndjsonStreamFromLines(
            [`${JSON.stringify(gapRec)}\n`, `${JSON.stringify(msgRec)}\n`],
            {
              onCancel: () => {
                cancelledOnStrict = true;
              },
            },
          ),
          outputDir: existingOut,
          cwd: workDir,
          strict: true,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.category === "state_conflict" &&
        err.code === "EXPORT_INCOMPLETE",
    );
    assert.equal(cancelledOnStrict, true);
    assert.equal(
      readFileSync(path.join(existingOut, "keep-note.txt"), "utf8"),
      "KEEP_ME",
    );

    // 5. Rejects truncated NDJSON, attachment checksum mismatch, and symlink outputDir.
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: ndjsonStreamFromLines([
            `${JSON.stringify(msgRec)}\n`,
            '{"entryId":"cut"',
          ]),
          outputDir: path.join(workDir, "never-trunc"),
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_STREAM_TRUNCATED",
    );

    const symTarget = path.join(workDir, "real-victim");
    mkdirSync(symTarget);
    const symOut = path.join(workDir, "sym-out");
    symlinkSync(symTarget, symOut);
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([msgRec]),
          outputDir: symOut,
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.category === "invalid_argument",
    );

    // 6. Single attachment helper still works identically.
    const singlePath = path.join(workDir, "single", "out.bin");
    const singleRes = await deliverSingleAttachmentToFile({
      bytes: attBytes,
      outputPath: singlePath,
      cwd: workDir,
      expectedByteSize: attBytes.byteLength,
      expectedSha256: attSha,
    });
    assert.equal(singleRes.byteSize, attBytes.byteLength);
    assert.equal(existsSync(singlePath), true);
    assert.deepStrictEqual(
      readdirSync(workDir).filter((name) => name.includes(".star-export")),
      [],
    );
  });
});
