import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  assembleExportRecord,
  buildSafeAttachmentExportPath,
  isArchiveExportRecordGap,
  isArchiveExportRecordIncomplete,
  isTicketExportRecordIncomplete,
  ticketChangeExportRecordSchema,
  ticketExportRecordSchema,
  ticketGraphObservationExportRecordSchema,
  type ArchiveExportRecord,
  type PortableExportRecord,
  type TicketExportRecord,
} from "@star/protocol";
import {
  createNdjsonExportStream,
  deliverArchiveExportBundleToDirectory,
  deliverExportBundleToDirectory,
  deliverSingleAttachmentToFile,
  deliverTicketArchiveExport,
  ExportDeliveryError,
  validateAttachmentOutputPath,
  validateExportDirectoryDestination,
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
  readonly omittedBytes?: number;
  readonly attachment?: PortableExportRecord["attachment"];
  readonly sessionSummaryStatus?: PortableExportRecord["sessionSummaryStatus"];
  readonly turnStatus?: PortableExportRecord["turnStatus"];
  readonly turnHasTranscriptGap?: boolean;
  readonly toolCall?: PortableExportRecord["toolCall"];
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
      ...(options.omittedBytes !== undefined
        ? { omittedBytes: options.omittedBytes }
        : {}),
      contentText: "okay",
      ...(options.attachment !== undefined
        ? { attachment: options.attachment }
        : {}),
    },
    session: {
      sessionId: "ses_deliv_1",
      nodeId: "node-deliv",
      lifecycle: "open",
      summaryStatus: options.sessionSummaryStatus ?? "idle",
      executionTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      allowNestedDispatch: false,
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
      replyDeliveryStatus:
        options.turnStatus === "running" ||
        options.turnStatus === "stopping" ||
        options.turnStatus === "unknown"
          ? "pending"
          : options.turnStatus === "lost" || options.turnHasTranscriptGap
            ? "unknown"
            : "no_reply_body",
      requestedTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      hasTranscriptGap: options.turnHasTranscriptGap ?? false,
      startedAt: now,
      endedAt: now,
    },
    ...(options.toolCall !== undefined ? { toolCall: options.toolCall } : {}),
  });
}

function makeByteStream(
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

    // 1. Happy path into existing directory that contains only unrelated files (no transcript.jsonl / attachments).
    const existingOut = path.join(workDir, "existing-out");
    mkdirSync(existingOut, { recursive: true });
    writeFileSync(path.join(existingOut, "keep-note.txt"), "KEEP_ME", "utf8");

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
      Buffer.compare(
        readFileSync(path.join(existingOut, attRelPath)),
        attBytes,
      ),
      0,
    );

    // Re-exporting into the populated export directory is rejected with EXPORT_DESTINATION_EXISTS.
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([msgRec]),
          outputDir: existingOut,
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.category === "state_conflict" &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );

    // 2. Client MUST NOT synthesize missing relativeExportPath on inline_bytes (preserving unrelated sibling files).
    const unrelatedOnlyOut = path.join(workDir, "unrelated-only-out");
    mkdirSync(unrelatedOnlyOut, { recursive: true });
    writeFileSync(
      path.join(unrelatedOnlyOut, "keep-note.txt"),
      "KEEP_ME",
      "utf8",
    );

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
          outputDir: unrelatedOnlyOut,
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "MISSING_ATTACHMENT_EXPORT_PATH",
    );
    // Unrelated file remains intact and no export artifacts were created.
    assert.equal(
      readFileSync(path.join(unrelatedOnlyOut, "keep-note.txt"), "utf8"),
      "KEEP_ME",
    );
    assert.equal(
      existsSync(path.join(unrelatedOnlyOut, "transcript.jsonl")),
      false,
    );
    assert.equal(existsSync(path.join(unrelatedOnlyOut, "attachments")), false);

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

    // 4. Strict mode rejects gaps and preserves unrelated sibling files + cancels stream.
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
          outputDir: unrelatedOnlyOut,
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
      readFileSync(path.join(unrelatedOnlyOut, "keep-note.txt"), "utf8"),
      "KEEP_ME",
    );
    assert.equal(
      existsSync(path.join(unrelatedOnlyOut, "transcript.jsonl")),
      false,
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

  void it("rejects external_reference carrying relativeExportPath (traversal, dangling, or colliding), cancels stream, and keeps destination intact", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-ext-rel-neg-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const attBytes = Buffer.from("inline-bytes-for-collision", "utf8");
    const attSha = sha256Hex(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_in_1", "data.bin");

    const existingOut = path.join(workDir, "existing-out");
    mkdirSync(existingOut, { recursive: true });
    writeFileSync(path.join(existingOut, "keep.txt"), "KEEP_ME", "utf8");

    const inlineRec = makeRecord({
      entryId: "ent_inline_ok",
      sequence: 1,
      kind: "attachment",
      role: "standalone",
      attachment: {
        attachmentId: "att_in_1",
        delivery: "inline_bytes",
        originalName: "data.bin",
        byteLength: attBytes.byteLength,
        sha256: attSha,
        relativeExportPath: attRelPath,
      },
    });

    const baseExtRec = makeRecord({
      entryId: "ent_ext_base",
      sequence: 1,
      kind: "attachment",
      role: "standalone",
    });

    const cases = [
      {
        name: "traversal",
        lines: [
          `${JSON.stringify({
            ...baseExtRec,
            entryId: "ent_ext_trav",
            sequence: 1,
            attachment: {
              attachmentId: "att_ext_trav",
              delivery: "external_reference",
              externalUri: "https://example.invalid/trav.bin",
              relativeExportPath: "../../etc/passwd",
            },
          })}\n`,
          `${JSON.stringify(inlineRec)}\n`,
        ],
      },
      {
        name: "dangling-inline-path",
        lines: [
          `${JSON.stringify({
            ...baseExtRec,
            entryId: "ent_ext_dang",
            sequence: 1,
            attachment: {
              attachmentId: "att_ext_dang",
              delivery: "external_reference",
              externalUri: "https://example.invalid/dangling.bin",
              relativeExportPath: "attachments/dangling.bin",
            },
          })}\n`,
          `${JSON.stringify(inlineRec)}\n`,
        ],
      },
      {
        name: "colliding-inline-path",
        lines: [
          `${JSON.stringify(inlineRec)}\n`,
          `${JSON.stringify({
            ...baseExtRec,
            entryId: "ent_ext_col",
            sequence: 2,
            attachment: {
              attachmentId: "att_ext_col",
              delivery: "external_reference",
              externalUri: "https://example.invalid/collide.bin",
              relativeExportPath: attRelPath,
            },
          })}\n`,
          `${JSON.stringify(makeRecord({ entryId: "ent_ext_tail", sequence: 3 }))}\n`,
        ],
      },
    ] as const;

    for (const testCase of cases) {
      let streamCancelled = false;
      let fetchCalled = false;
      await assert.rejects(
        () =>
          deliverExportBundleToDirectory({
            stream: ndjsonStreamFromLines(testCase.lines, {
              onCancel: () => {
                streamCancelled = true;
              },
            }),
            outputDir: existingOut,
            cwd: workDir,
            fetchAttachment: async () => {
              fetchCalled = true;
              return { bytes: attBytes };
            },
          }),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.category === "invalid_response",
        `Expected invalid_response for external_reference case '${testCase.name}'`,
      );
      assert.equal(
        streamCancelled,
        true,
        `Stream must be cancelled on '${testCase.name}'`,
      );
      assert.equal(fetchCalled, false);
      assert.equal(
        existsSync(path.join(existingOut, "transcript.jsonl")),
        false,
      );
      assert.equal(existsSync(path.join(existingOut, "attachments")), false);
      assert.equal(
        readFileSync(path.join(existingOut, "keep.txt"), "utf8"),
        "KEEP_ME",
      );
      assert.deepStrictEqual(
        readdirSync(workDir).filter((name) => name.includes(".star-export")),
        [],
      );
    }
  });

  void it("refuses existing transcript.jsonl or attachments entries (including empty items, unrelated types, symlinks, and FIFOs) on both pre-flight and pre-commit checks, and allows non-conflicting destinations", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-protect-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const attBytes = Buffer.from("protected-att-bytes", "utf8");
    const attSha = sha256Hex(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_p_1", "data.bin");
    const msgRec = makeRecord({ entryId: "ent_p_1", sequence: 1 });
    const attRec = makeRecord({
      entryId: "ent_p_2",
      sequence: 2,
      kind: "attachment",
      role: "standalone",
      attachment: {
        attachmentId: "att_p_1",
        delivery: "inline_bytes",
        originalName: "data.bin",
        byteLength: attBytes.byteLength,
        sha256: attSha,
        relativeExportPath: attRelPath,
      },
    });

    const symlinkTargetDir = path.join(workDir, "sym-target-dir");
    mkdirSync(symlinkTargetDir, { recursive: true });
    writeFileSync(path.join(symlinkTargetDir, "keep.txt"), "TARGET_OK", "utf8");
    const symlinkTargetFile = path.join(workDir, "sym-target-file.txt");
    writeFileSync(symlinkTargetFile, "TARGET_FILE_OK", "utf8");

    type ConflictSetup = {
      readonly name: string;
      readonly prepare: (dir: string) => void;
      readonly verify: (dir: string) => void;
    };

    const conflictSetups: readonly ConflictSetup[] = [
      {
        name: "non-empty-transcript-and-attachments",
        prepare: (dir) => {
          mkdirSync(path.join(dir, "attachments"), { recursive: true });
          writeFileSync(
            path.join(dir, "transcript.jsonl"),
            '{"old":1}\n',
            "utf8",
          );
          writeFileSync(
            path.join(dir, "attachments", "old.bin"),
            "OLD",
            "utf8",
          );
          writeFileSync(path.join(dir, "keep.txt"), "KEEP", "utf8");
        },
        verify: (dir) => {
          assert.equal(
            readFileSync(path.join(dir, "transcript.jsonl"), "utf8"),
            '{"old":1}\n',
          );
          assert.equal(
            readFileSync(path.join(dir, "attachments", "old.bin"), "utf8"),
            "OLD",
          );
          assert.equal(
            readFileSync(path.join(dir, "keep.txt"), "utf8"),
            "KEEP",
          );
        },
      },
      {
        name: "empty-transcript-file",
        prepare: (dir) => {
          writeFileSync(path.join(dir, "transcript.jsonl"), "", "utf8");
          writeFileSync(path.join(dir, "keep.txt"), "KEEP_EMPTY", "utf8");
        },
        verify: (dir) => {
          assert.equal(
            readFileSync(path.join(dir, "transcript.jsonl"), "utf8"),
            "",
          );
          assert.equal(existsSync(path.join(dir, "attachments")), false);
          assert.equal(
            readFileSync(path.join(dir, "keep.txt"), "utf8"),
            "KEEP_EMPTY",
          );
        },
      },
      {
        name: "empty-attachments-dir",
        prepare: (dir) => {
          mkdirSync(path.join(dir, "attachments"), { recursive: true });
        },
        verify: (dir) => {
          assert.equal(existsSync(path.join(dir, "transcript.jsonl")), false);
          assert.deepStrictEqual(
            readdirSync(path.join(dir, "attachments")),
            [],
          );
        },
      },
      {
        name: "unrelated-dir-named-transcript",
        prepare: (dir) => {
          mkdirSync(path.join(dir, "transcript.jsonl"), { recursive: true });
          writeFileSync(
            path.join(dir, "transcript.jsonl", "note.txt"),
            "UNRELATED",
            "utf8",
          );
        },
        verify: (dir) => {
          assert.equal(
            readFileSync(
              path.join(dir, "transcript.jsonl", "note.txt"),
              "utf8",
            ),
            "UNRELATED",
          );
          assert.equal(existsSync(path.join(dir, "attachments")), false);
        },
      },
      {
        name: "unrelated-file-named-attachments",
        prepare: (dir) => {
          writeFileSync(path.join(dir, "attachments"), "PLAIN_FILE", "utf8");
        },
        verify: (dir) => {
          assert.equal(
            readFileSync(path.join(dir, "attachments"), "utf8"),
            "PLAIN_FILE",
          );
          assert.equal(existsSync(path.join(dir, "transcript.jsonl")), false);
        },
      },
      {
        name: "symlink-transcript",
        prepare: (dir) => {
          symlinkSync(symlinkTargetFile, path.join(dir, "transcript.jsonl"));
        },
        verify: () => {
          assert.equal(
            readFileSync(symlinkTargetFile, "utf8"),
            "TARGET_FILE_OK",
          );
        },
      },
      {
        name: "symlink-attachments",
        prepare: (dir) => {
          symlinkSync(symlinkTargetDir, path.join(dir, "attachments"));
        },
        verify: () => {
          assert.equal(
            readFileSync(path.join(symlinkTargetDir, "keep.txt"), "utf8"),
            "TARGET_OK",
          );
        },
      },
      {
        name: "fifo-transcript",
        prepare: (dir) => {
          execFileSync("mkfifo", [path.join(dir, "transcript.jsonl")]);
        },
        verify: (dir) => {
          assert.equal(existsSync(path.join(dir, "attachments")), false);
        },
      },
    ];

    for (const setup of conflictSetups) {
      const dir = path.join(workDir, `conflict-${setup.name}`);
      mkdirSync(dir, { recursive: true });
      setup.prepare(dir);

      assert.throws(
        () => validateExportDirectoryDestination(dir, workDir),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.category === "state_conflict" &&
          err.code === "EXPORT_DESTINATION_EXISTS",
        setup.name,
      );

      for (const emptyMode of [false, true] as const) {
        let streamCancelled = false;
        let fetchCalled = false;
        await assert.rejects(
          () =>
            deliverExportBundleToDirectory({
              stream: ndjsonStreamFromLines(
                emptyMode
                  ? []
                  : [
                      `${JSON.stringify(msgRec)}\n`,
                      `${JSON.stringify(attRec)}\n`,
                    ],
                {
                  onCancel: () => {
                    streamCancelled = true;
                  },
                },
              ),
              outputDir: dir,
              cwd: workDir,
              strict: emptyMode,
              fetchAttachment: async () => {
                fetchCalled = true;
                return { bytes: attBytes };
              },
            }),
          (err: unknown) =>
            err instanceof ExportDeliveryError &&
            err.category === "state_conflict" &&
            err.code === "EXPORT_DESTINATION_EXISTS",
          `${setup.name} emptyMode=${String(emptyMode)}`,
        );
        if (!emptyMode) {
          assert.equal(streamCancelled, true, setup.name);
        }
        assert.equal(fetchCalled, false, setup.name);
        setup.verify(dir);
        assert.deepStrictEqual(
          readdirSync(workDir).filter((name) => name.includes(".star-export")),
          [],
        );
      }
    }

    // Pre-commit TOCTOU re-verification rejects when conflict appears before commit.
    const toctouDir = path.join(workDir, "toctou-dir");
    mkdirSync(toctouDir, { recursive: true });
    writeFileSync(path.join(toctouDir, "keep.txt"), "TOCTOU_KEEP", "utf8");
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([attRec]),
          outputDir: toctouDir,
          cwd: workDir,
          fetchAttachment: async () => {
            writeFileSync(
              path.join(toctouDir, "transcript.jsonl"),
              "CONCURRENT_WRITE\n",
              "utf8",
            );
            return {
              bytes: attBytes,
              byteLength: attBytes.byteLength,
              sha256: attSha,
            };
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.category === "state_conflict" &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );
    assert.equal(
      readFileSync(path.join(toctouDir, "transcript.jsonl"), "utf8"),
      "CONCURRENT_WRITE\n",
    );
    assert.equal(existsSync(path.join(toctouDir, "attachments")), false);
    assert.equal(
      readFileSync(path.join(toctouDir, "keep.txt"), "utf8"),
      "TOCTOU_KEEP",
    );
    assert.deepStrictEqual(
      readdirSync(workDir).filter((name) => name.includes(".star-export")),
      [],
    );

    // Commit failure after moving attachments into existing unrelated dir rolls back attachments cleanly.
    const rollbackDir = path.join(workDir, "commit-rollback-dir");
    mkdirSync(rollbackDir, { recursive: true });
    writeFileSync(path.join(rollbackDir, "keep.txt"), "KEEP_ON_ERR", "utf8");
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([msgRec, attRec]),
          outputDir: rollbackDir,
          cwd: workDir,
          fetchAttachment: async () => ({
            bytes: attBytes,
            byteLength: attBytes.byteLength,
            sha256: attSha,
          }),
          renameSync: (oldPath, newPath) => {
            if (
              path.basename(oldPath) === "transcript.jsonl" &&
              newPath === path.join(rollbackDir, "transcript.jsonl")
            ) {
              throw new Error("simulated transcript rename failure");
            }
            renameSync(oldPath, newPath);
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "WRITE_FAILED",
    );
    assert.equal(existsSync(path.join(rollbackDir, "attachments")), false);
    assert.equal(existsSync(path.join(rollbackDir, "transcript.jsonl")), false);
    assert.equal(
      readFileSync(path.join(rollbackDir, "keep.txt"), "utf8"),
      "KEEP_ON_ERR",
    );
    assert.deepStrictEqual(
      readdirSync(workDir).filter((name) => name.includes(".star-export")),
      [],
    );

    // Even if rollback rename back to staging fails, rmSync fallback removes partial target attachments.
    const rollbackFallbackDir = path.join(workDir, "commit-rollback-fallback");
    mkdirSync(rollbackFallbackDir, { recursive: true });
    writeFileSync(
      path.join(rollbackFallbackDir, "keep.txt"),
      "KEEP_FALLBACK",
      "utf8",
    );
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([msgRec, attRec]),
          outputDir: rollbackFallbackDir,
          cwd: workDir,
          fetchAttachment: async () => ({
            bytes: attBytes,
            byteLength: attBytes.byteLength,
            sha256: attSha,
          }),
          renameSync: (oldPath, newPath) => {
            if (
              path.basename(oldPath) === "transcript.jsonl" &&
              newPath === path.join(rollbackFallbackDir, "transcript.jsonl")
            ) {
              throw new Error("simulated transcript rename failure");
            }
            if (
              oldPath === path.join(rollbackFallbackDir, "attachments") &&
              path.basename(newPath) === "attachments"
            ) {
              throw new Error("simulated rollback rename failure");
            }
            renameSync(oldPath, newPath);
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "WRITE_FAILED",
    );
    assert.equal(
      existsSync(path.join(rollbackFallbackDir, "attachments")),
      false,
    );
    assert.equal(
      existsSync(path.join(rollbackFallbackDir, "transcript.jsonl")),
      false,
    );
    assert.equal(
      readFileSync(path.join(rollbackFallbackDir, "keep.txt"), "utf8"),
      "KEEP_FALLBACK",
    );
    assert.deepStrictEqual(
      readdirSync(workDir).filter((name) => name.includes(".star-export")),
      [],
    );

    // Zero-record export into empty dir (including cwd) and unrelated-only dir succeeds without creating attachments/.
    const emptyTargetDir = path.join(workDir, "empty-target");
    mkdirSync(emptyTargetDir, { recursive: true });
    const emptyAtCwd = await deliverExportBundleToDirectory({
      stream: createNdjsonExportStream([]),
      outputDir: ".",
      cwd: emptyTargetDir,
      strict: true,
      fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
    });
    assert.equal(emptyAtCwd.recordsCount, 0);
    assert.equal(emptyAtCwd.complete, true);
    assert.equal(
      readFileSync(path.join(emptyTargetDir, "transcript.jsonl"), "utf8"),
      "",
    );
    assert.equal(existsSync(path.join(emptyTargetDir, "attachments")), false);

    const siblingEmptyDir = path.join(workDir, "sibling-empty-target");
    mkdirSync(siblingEmptyDir, { recursive: true });
    writeFileSync(path.join(siblingEmptyDir, "notes.txt"), "SIBLING", "utf8");
    const emptySiblingRes = await deliverExportBundleToDirectory({
      stream: createNdjsonExportStream([]),
      outputDir: siblingEmptyDir,
      cwd: workDir,
      strict: true,
      fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
    });
    assert.equal(emptySiblingRes.recordsCount, 0);
    assert.equal(
      readFileSync(path.join(siblingEmptyDir, "transcript.jsonl"), "utf8"),
      "",
    );
    assert.equal(
      readFileSync(path.join(siblingEmptyDir, "notes.txt"), "utf8"),
      "SIBLING",
    );
    assert.equal(existsSync(path.join(siblingEmptyDir, "attachments")), false);
  });

  void it("treats normal unknown-completeness streaming deltas and tool_call start entries as complete under strict export while distinguishing partial_interrupted and real gaps", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-strict-unk-"));
    t.after(() => {
      rmSync(workDir, { recursive: true, force: true });
    });

    const now = "2026-12-14T03:00:00.000Z";
    const deltaRec = makeRecord({
      entryId: "ent_delta_unk",
      sequence: 1,
      kind: "assistant_message",
      role: "delta",
      completeness: "unknown",
    });
    const toolStartRec = makeRecord({
      entryId: "ent_tc_start_unk",
      sequence: 2,
      kind: "tool_call",
      role: "standalone",
      completeness: "unknown",
      toolCall: {
        toolCallId: "tc_ok_1",
        sessionId: "ses_deliv_1",
        turnId: "trn_deliv_1",
        toolName: "read_file",
        status: "completed",
        startedAt: now,
        endedAt: now,
        durationMs: 12,
        inputEntryId: "ent_tc_start_unk",
        completeness: "complete",
      },
    });
    const toolOutUnknownRec = makeRecord({
      entryId: "ent_tc_out_unk",
      sequence: 3,
      kind: "tool_call",
      role: "final",
      completeness: "unknown",
      toolCall: {
        toolCallId: "tc_ok_2",
        sessionId: "ses_deliv_1",
        turnId: "trn_deliv_1",
        toolName: "bash",
        status: "completed",
        startedAt: now,
        endedAt: now,
        durationMs: 15,
        completeness: "unknown",
      },
    });

    const healthyStrictRes = await deliverExportBundleToDirectory({
      stream: createNdjsonExportStream([
        deltaRec,
        toolStartRec,
        toolOutUnknownRec,
      ]),
      outputDir: path.join(workDir, "healthy-strict"),
      cwd: workDir,
      strict: true,
      fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
    });
    assert.equal(healthyStrictRes.recordsCount, 3);
    assert.equal(healthyStrictRes.gapsCount, 0);
    assert.equal(healthyStrictRes.complete, true);

    const partialRec = makeRecord({
      entryId: "ent_partial_1",
      sequence: 1,
      kind: "assistant_message",
      role: "delta",
      completeness: "partial_interrupted",
    });
    const partialNonStrict = await deliverExportBundleToDirectory({
      stream: createNdjsonExportStream([deltaRec, partialRec]),
      outputDir: path.join(workDir, "partial-non-strict"),
      cwd: workDir,
      strict: false,
      fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
    });
    assert.equal(partialNonStrict.gapsCount, 0);
    assert.equal(partialNonStrict.complete, false);

    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream([deltaRec, partialRec]),
          outputDir: path.join(workDir, "partial-strict-fail"),
          cwd: workDir,
          strict: true,
          fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.category === "state_conflict" &&
        err.code === "EXPORT_INCOMPLETE",
    );

    const gapCases = [
      {
        name: "missing_gap",
        record: makeRecord({
          entryId: "ent_gap_missing",
          sequence: 1,
          kind: "gap",
          role: "gap",
          completeness: "missing_gap",
        }),
      },
      {
        name: "truncated_by_harness",
        record: makeRecord({
          entryId: "ent_gap_trunc",
          sequence: 1,
          completeness: "truncated_by_harness",
        }),
      },
      {
        name: "omittedBytes",
        record: makeRecord({
          entryId: "ent_gap_omitted",
          sequence: 1,
          completeness: "complete",
          omittedBytes: 64,
        }),
      },
    ] as const;

    for (const gapCase of gapCases) {
      const nonStrictRes = await deliverExportBundleToDirectory({
        stream: createNdjsonExportStream([gapCase.record]),
        outputDir: path.join(workDir, `gap-non-strict-${gapCase.name}`),
        cwd: workDir,
        strict: false,
        fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
      });
      assert.equal(nonStrictRes.gapsCount, 1, gapCase.name);
      assert.equal(nonStrictRes.complete, false, gapCase.name);

      await assert.rejects(
        () =>
          deliverExportBundleToDirectory({
            stream: createNdjsonExportStream([gapCase.record]),
            outputDir: path.join(workDir, `gap-strict-${gapCase.name}`),
            cwd: workDir,
            strict: true,
            fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
          }),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.category === "state_conflict" &&
          err.code === "EXPORT_INCOMPLETE",
        gapCase.name,
      );
    }

    const otherIncompleteCases = [
      makeRecord({
        entryId: "ent_inc_turn_gap",
        sequence: 1,
        turnHasTranscriptGap: true,
      }),
      makeRecord({
        entryId: "ent_inc_turn_lost",
        sequence: 1,
        turnStatus: "lost",
      }),
      makeRecord({
        entryId: "ent_inc_turn_unk",
        sequence: 1,
        turnStatus: "unknown",
      }),
      makeRecord({
        entryId: "ent_inc_sess_lost",
        sequence: 1,
        sessionSummaryStatus: "lost",
      }),
      makeRecord({
        entryId: "ent_inc_sess_unk",
        sequence: 1,
        sessionSummaryStatus: "unknown",
      }),
      makeRecord({
        entryId: "ent_inc_tool_unk",
        sequence: 1,
        kind: "tool_call",
        role: "standalone",
        completeness: "unknown",
        toolCall: {
          toolCallId: "tc_unk_1",
          sessionId: "ses_deliv_1",
          turnId: "trn_deliv_1",
          toolName: "bash",
          status: "unknown",
          startedAt: now,
          completeness: "unknown",
        },
      }),
      makeRecord({
        entryId: "ent_inc_tool_partial",
        sequence: 1,
        kind: "tool_call",
        role: "final",
        completeness: "complete",
        toolCall: {
          toolCallId: "tc_part_1",
          sessionId: "ses_deliv_1",
          turnId: "trn_deliv_1",
          toolName: "bash",
          status: "interrupted",
          startedAt: now,
          completeness: "partial_interrupted",
        },
      }),
    ];

    for (const rec of otherIncompleteCases) {
      await assert.rejects(
        () =>
          deliverExportBundleToDirectory({
            stream: createNdjsonExportStream([rec]),
            outputDir: path.join(workDir, `inc-${rec.entryId}`),
            cwd: workDir,
            strict: true,
            fetchAttachment: async () => ({ bytes: new Uint8Array(0) }),
          }),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.category === "state_conflict" &&
          err.code === "EXPORT_INCOMPLETE",
        rec.entryId,
      );
    }
  });

  void it("atomically writes validated single attachments and preserves unrelated existing files on failure or abort", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-single-"));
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
      bytes: makeByteStream([payload.subarray(0, 8), payload.subarray(8)]),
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
        err instanceof ExportDeliveryError &&
        err.category === "invalid_argument",
    );

    const symlinkTarget = path.join(workDir, "link.bin");
    symlinkSync(nestedOut, symlinkTarget);
    assert.throws(
      () => validateAttachmentOutputPath(symlinkTarget, workDir),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
        err.category === "invalid_argument",
    );

    // 3. Stream drop, size mismatch, SHA-256 mismatch, and AbortSignal preserve pre-existing target and clean temp files.
    const protectedOut = path.join(workDir, "protected.bin");
    writeFileSync(protectedOut, "ORIGINAL_CONTENT", "utf8");

    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeByteStream([Buffer.from("partial")], {
            failAfterChunk: 1,
          }),
          outputPath: protectedOut,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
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
          bytes: makeByteStream(
            [Buffer.from("chunk-1"), Buffer.from("chunk-2")],
            {
              delayPerChunkMs: 40,
              onCancel: () => {
                midAbortCancelled = true;
              },
            },
          ),
          outputPath: abortTarget,
          cwd: workDir,
          signal: ac.signal,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.category === "aborted",
    );
    assert.equal(midAbortCancelled, true);
    assert.equal(existsSync(abortTarget), false);
    assert.equal(existsSync(path.join(workDir, "new-parent")), false);

    assert.equal(
      readdirSync(workDir).some((name) => name.includes(".tmp-")),
      false,
    );
  });

  void it("rejects intermediate and cwd symlinks outside cwd and os.tmpdir() from the filesystem root", async (t) => {
    const varTmpDir = mkdtempSync(path.join("/var/tmp", "star-proto-vt-"));
    const tmpWorkDir = mkdtempSync(path.join(tmpdir(), "star-proto-cwd-"));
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
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.throws(
      () => validateAttachmentOutputPath("keep.txt", symCwd),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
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
        err instanceof ExportDeliveryError &&
        err.category === "invalid_argument" &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(readFileSync(victimFile, "utf8"), "VICTIM_INTACT");
  });

  void it("cancels source ReadableStream when single-attachment delivery fails or aborts before or after getReader()", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-proto-cancel-"));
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
          bytes: makeByteStream([Buffer.from("payload")], {
            onCancel: () => {
              preAbortedCancelled = true;
            },
          }),
          outputPath: path.join(workDir, "pre-aborted.bin"),
          cwd: workDir,
          signal: preAbortedAc.signal,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "OPERATION_ABORTED",
    );
    assert.equal(preAbortedCancelled, true);

    // 2. Output path validation failure cancels unlocked stream before getReader().
    let invalidPathCancelled = false;
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeByteStream([Buffer.from("payload")], {
            onCancel: () => {
              invalidPathCancelled = true;
            },
          }),
          outputPath: workDir,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "INVALID_OUTPUT_PATH",
    );
    assert.equal(invalidPathCancelled, true);

    // 3. Temp file open failure (WRITE_FAILED before getReader()) cancels unlocked stream.
    let openFailedCancelled = false;
    const longBasename = `${"a".repeat(240)}.bin`;
    await assert.rejects(
      () =>
        deliverSingleAttachmentToFile({
          bytes: makeByteStream([Buffer.from("payload")], {
            onCancel: () => {
              openFailedCancelled = true;
            },
          }),
          outputPath: path.join(workDir, longBasename),
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "WRITE_FAILED",
    );
    assert.equal(openFailedCancelled, true);

    // 4. Read-only parent directory (0o555) WRITE_FAILED cancels stream for both open() and mkdir() failures.
    const roTarget = path.join(roDir, "blocked.bin");
    const roNestedTarget = path.join(roDir, "uncreatable", "blocked.bin");
    if (typeof process.getuid === "function" && process.getuid() === 0) {
      const exportDeliveryUrl = import.meta
        .resolve("@star/protocol/export-delivery");
      const script = `
        import assert from "node:assert/strict";
        const { deliverSingleAttachmentToFile } = await import(${JSON.stringify(exportDeliveryUrl)});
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
        [
          ...(exportDeliveryUrl.endsWith(".ts") ? ["--conditions=source"] : []),
          "--input-type=module",
          "-e",
          script,
        ],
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
              bytes: makeByteStream([Buffer.from("payload")], {
                onCancel: () => {
                  roCancelled = true;
                },
              }),
              outputPath: target,
              cwd: workDir,
            }),
          (err: unknown) =>
            err instanceof ExportDeliveryError && err.code === "WRITE_FAILED",
        );
        assert.equal(roCancelled, true);
      }
    }

    // 5. Already-locked stream propagates original WRITE_FAILED without throwing TypeError in finally.
    const lockedStream = makeByteStream([Buffer.from("locked")]);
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
          err instanceof ExportDeliveryError && err.code === "WRITE_FAILED",
      );
    } finally {
      await heldReader.cancel().catch(() => {});
      heldReader.releaseLock();
    }
  });

  void it("delivers v2 archive.jsonl bundles, enforces all three reserved names, skips external refs, and enforces strict mode", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-archive-delivery-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const attBytes = Buffer.from("archive-inline-bytes", "utf8");
    const attSha = sha256Hex(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_arch_1", "note.txt");
    const now = "2026-12-13T10:00:00.000Z";

    const records: ArchiveExportRecord[] = [
      {
        schemaVersion: 2,
        recordType: "turn",
        turnId: "trn_arch_1",
        sessionId: "ses_arch_1",
        nodeId: "node-a",
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: { harness: "codex", model: "gpt-5" },
        effortSelection: "harness_default",
        hasTranscriptGap: false,
        startedAt: now,
        endedAt: now,
      },
      {
        schemaVersion: 2,
        recordType: "transcript_entry",
        factId: "fct_arch_att",
        nodeId: "node-a",
        entryId: "ent_arch_att",
        sessionId: "ses_arch_1",
        turnId: "trn_arch_1",
        sequence: 1,
        observedAt: now,
        source: "harness",
        kind: "attachment",
        role: "standalone",
        byteLength: attBytes.byteLength,
        completeness: "complete",
        attachment: {
          attachmentId: "att_arch_1",
          delivery: "inline_bytes",
          originalName: "note.txt",
          byteLength: attBytes.byteLength,
          sha256: attSha,
          relativeExportPath: attRelPath,
        },
      },
      {
        schemaVersion: 2,
        recordType: "transcript_entry",
        factId: "fct_arch_ext",
        nodeId: "node-a",
        entryId: "ent_arch_ext",
        sessionId: "ses_arch_1",
        turnId: "trn_arch_1",
        sequence: 2,
        observedAt: now,
        source: "harness",
        kind: "attachment",
        role: "standalone",
        byteLength: 0,
        completeness: "complete",
        attachment: {
          attachmentId: "att_arch_ext",
          delivery: "external_reference",
          externalUri: "https://127.0.0.1:9/never-fetch",
        },
      },
    ];

    // Empty stream produces 0-byte archive.jsonl and succeeds into a fresh directory.
    const emptyDir = path.join(workDir, "empty-archive");
    const emptyRes = await deliverArchiveExportBundleToDirectory({
      stream: createNdjsonExportStream<ArchiveExportRecord>([]),
      outputDir: emptyDir,
      exportKind: "execution_window",
      cwd: workDir,
      strict: true,
      fetchAttachment: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(emptyRes.recordsCount, 0);
    assert.deepStrictEqual(emptyRes.recordCountsByType, {});
    assert.equal(emptyRes.complete, true);
    assert.equal(readFileSync(emptyRes.archivePath, "utf8"), "");

    // Re-exporting over an existing empty archive.jsonl fails with EXPORT_DESTINATION_EXISTS.
    await assert.rejects(
      () =>
        deliverArchiveExportBundleToDirectory({
          stream: createNdjsonExportStream<ArchiveExportRecord>([]),
          outputDir: emptyDir,
          exportKind: "execution_window",
          cwd: workDir,
          fetchAttachment: async () => {
            throw new Error("should not fetch");
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );

    // Local transcript.jsonl export also refuses directories containing archive.jsonl.
    await assert.rejects(
      () =>
        deliverExportBundleToDirectory({
          stream: createNdjsonExportStream<PortableExportRecord>([]),
          outputDir: emptyDir,
          cwd: workDir,
          fetchAttachment: async () => {
            throw new Error("should not fetch");
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );

    // Archive export refuses directories containing transcript.jsonl or dangling attachments symlink.
    const hasTranscriptDir = path.join(workDir, "has-transcript");
    mkdirSync(hasTranscriptDir);
    writeFileSync(path.join(hasTranscriptDir, "transcript.jsonl"), "", "utf8");
    writeFileSync(path.join(hasTranscriptDir, "notes.txt"), "keep", "utf8");
    assert.throws(
      () => validateExportDirectoryDestination(hasTranscriptDir, workDir),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );
    assert.equal(
      readFileSync(path.join(hasTranscriptDir, "notes.txt"), "utf8"),
      "keep",
    );

    const hasDanglingAttDir = path.join(workDir, "has-dangling-att");
    mkdirSync(hasDanglingAttDir);
    symlinkSync(
      path.join(workDir, "nonexistent-target"),
      path.join(hasDanglingAttDir, "attachments"),
    );
    assert.throws(
      () => validateExportDirectoryDestination(hasDanglingAttDir, workDir),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );

    // Populated bundle downloads only inline attachments and records exact counts by type.
    const outDir = path.join(workDir, "populated-archive");
    mkdirSync(outDir);
    writeFileSync(path.join(outDir, "notes.txt"), "keep-me", "utf8");
    const fetchedIds: string[] = [];
    const res = await deliverArchiveExportBundleToDirectory({
      stream: createNdjsonExportStream(records),
      outputDir: outDir,
      exportKind: "execution_window",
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
    assert.deepStrictEqual(fetchedIds, ["att_arch_1"]);
    assert.equal(res.recordsCount, 3);
    assert.deepStrictEqual(res.recordCountsByType, {
      transcript_entry: 2,
      turn: 1,
    });
    assert.equal(res.inlineAttachmentsDownloaded, 1);
    assert.equal(res.externalReferencesCount, 1);
    assert.equal(res.totalAttachmentBytes, attBytes.byteLength);
    assert.equal(
      Buffer.compare(readFileSync(path.join(outDir, attRelPath)), attBytes),
      0,
    );
    assert.equal(
      readFileSync(path.join(outDir, "notes.txt"), "utf8"),
      "keep-me",
    );

    // Embedded usageLedger on transcript_entry is rejected by schema validation.
    const badTxDir = path.join(workDir, "bad-tx-dir");
    await assert.rejects(
      () =>
        deliverArchiveExportBundleToDirectory({
          stream: ndjsonStreamFromLines([
            `${JSON.stringify({ ...records[1]!, usageLedger: [] })}\n`,
          ]),
          outputDir: badTxDir,
          exportKind: "execution_window",
          cwd: workDir,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "INVALID_EXPORT_RECORD",
    );
    assert.equal(existsSync(badTxDir), false);

    // Strict mode rejects incomplete turn_observation without creating outputDir.
    const strictDir = path.join(workDir, "strict-reject-dir");
    await assert.rejects(
      () =>
        deliverArchiveExportBundleToDirectory({
          stream: createNdjsonExportStream<ArchiveExportRecord>([
            {
              schemaVersion: 2,
              recordType: "turn_observation",
              factId: "fct_turn_lost",
              nodeId: "node-a",
              sessionId: "ses_arch_1",
              turnId: "trn_arch_1",
              observedAt: now,
              contentSha256: "d".repeat(64),
              turnSeq: 1,
              status: "lost",
              replyDeliveryStatus: "unknown",
              hasTranscriptGap: false,
            },
          ]),
          outputDir: strictDir,
          exportKind: "execution_window",
          cwd: workDir,
          strict: true,
          fetchAttachment: async () => ({ bytes: attBytes }),
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "EXPORT_INCOMPLETE",
    );
    assert.equal(existsSync(strictDir), false);
  });
});

void describe("deliverTicketArchiveExport and ticket export schemas", () => {
  void it("validates ticket export records, writes archive.jsonl, rejects reserved names, handles empty and --strict exports, and rejects duplicate IDs", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-ticket-exp-deliv-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const obsRecord = ticketGraphObservationExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "ticket_graph_observation",
      factId: "obs_111111111111111111111111",
      observationId: "obs_111111111111111111111111",
      nodeId: "node-a",
      ticketGraphId: "tg_111111111111111111111111",
      observedAt: "2026-12-20T04:00:00.000Z",
      contentSha256: "a".repeat(64),
      operation: "sync",
      replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
      graphConfig: {
        ticketGraphId: "tg_111111111111111111111111",
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      },
      completeness: "complete_manifest",
      manifestTicketIds: ["07"],
    });
    const changeRecord = ticketChangeExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "ticket_change",
      changeId: "tch_111111111111111111111111",
      observationFactId: "obs_111111111111111111111111",
      nodeId: "node-a",
      ticketGraphId: "tg_111111111111111111111111",
      ticketId: "07",
      seq: 1,
      observedAt: "2026-12-20T04:00:00.000Z",
      replica: { copyRoot: "/repo-a", configPath: "star-tickets.json" },
      operation: "sync",
      filePath: "issues/07.md",
      fileState: "observed",
      historyState: "recorded",
      statusAfter: "open",
      blockedByAfter: [],
      markdownText: "---\nid: '07'\nstatus: 'open'\n---\n\n# Ticket 07\n",
    });

    assert.equal(isTicketExportRecordIncomplete(obsRecord), false);
    assert.equal(isTicketExportRecordIncomplete(changeRecord), false);

    // manifestTicketIds must be absent when completeness !== complete_manifest,
    // and complete_manifest is only valid for sync observations.
    assert.equal(
      ticketExportRecordSchema.safeParse({
        ...obsRecord,
        completeness: "incomplete_gap",
        manifestTicketIds: ["07"],
      }).success,
      false,
    );
    assert.equal(
      ticketExportRecordSchema.safeParse({
        ...obsRecord,
        operation: "init",
        completeness: "complete_manifest",
        manifestTicketIds: [],
      }).success,
      false,
    );
    assert.equal(
      ticketExportRecordSchema.safeParse({
        ...obsRecord,
        operation: "init",
        completeness: "partial_write",
        manifestTicketIds: undefined,
        previousTicketGraphId: "tg_999999999999999999999999",
      }).success,
      false,
    );
    // graphConfig is required for sync/init.
    assert.equal(
      ticketExportRecordSchema.safeParse({
        ...obsRecord,
        graphConfig: undefined,
      }).success,
      false,
    );

    const outDir = path.join(workDir, "out-ok");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(path.join(outDir, "notes.txt"), "keep me", "utf8");

    const delivered = await deliverTicketArchiveExport({
      stream: createNdjsonExportStream([obsRecord, changeRecord]),
      outputDir: outDir,
      cwd: workDir,
      strict: true,
    });
    const parsedOut = archiveExportOutputSchema.parse(delivered);
    assert.equal(parsedOut.exportKind, "ticket_window");
    assert.equal(parsedOut.archivePath, path.join(outDir, "archive.jsonl"));
    assert.equal(parsedOut.recordsCount, 2);
    assert.deepStrictEqual(parsedOut.recordCountsByType, {
      ticket_graph_observation: 1,
      ticket_change: 1,
    });
    assert.equal(parsedOut.gapsCount, 0);
    assert.equal(parsedOut.complete, true);
    assert.equal(
      readFileSync(path.join(outDir, "notes.txt"), "utf8"),
      "keep me",
    );

    // All three reserved names (archive.jsonl, transcript.jsonl, attachments) block both export paths.
    for (const reserved of [
      "archive.jsonl",
      "transcript.jsonl",
      "attachments",
    ]) {
      const blockedDir = path.join(workDir, `blocked-${reserved}`);
      mkdirSync(blockedDir, { recursive: true });
      writeFileSync(path.join(blockedDir, "keep.txt"), "safe", "utf8");
      if (reserved === "attachments") {
        mkdirSync(path.join(blockedDir, reserved));
      } else {
        writeFileSync(path.join(blockedDir, reserved), "", "utf8");
      }
      assert.throws(
        () => validateExportDirectoryDestination(blockedDir, workDir),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.code === "EXPORT_DESTINATION_EXISTS",
      );
      await assert.rejects(
        () =>
          deliverTicketArchiveExport({
            stream: createNdjsonExportStream([]),
            outputDir: blockedDir,
            cwd: workDir,
          }),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.code === "EXPORT_DESTINATION_EXISTS",
      );
      assert.equal(
        readFileSync(path.join(blockedDir, "keep.txt"), "utf8"),
        "safe",
      );
    }

    // Zero-record export writes 0-byte archive.jsonl, then refuses re-export.
    const emptyOut = path.join(workDir, "out-empty");
    const emptyRes = await deliverTicketArchiveExport({
      stream: createNdjsonExportStream([]),
      outputDir: emptyOut,
      cwd: workDir,
      strict: true,
    });
    assert.equal(emptyRes.recordsCount, 0);
    assert.deepStrictEqual(emptyRes.recordCountsByType, {});
    assert.equal(
      readFileSync(path.join(emptyOut, "archive.jsonl"), "utf8"),
      "",
    );
    await assert.rejects(
      () =>
        deliverTicketArchiveExport({
          stream: createNdjsonExportStream([]),
          outputDir: emptyOut,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "EXPORT_DESTINATION_EXISTS",
    );

    // --strict blocks incomplete_gap, non-empty gaps, and failed item states without creating outDir.
    const { manifestTicketIds: _omittedManifest, ...obsWithoutManifest } =
      obsRecord;
    const gapObs: TicketExportRecord = {
      ...obsWithoutManifest,
      factId: "obs_222222222222222222222222",
      observationId: "obs_222222222222222222222222",
      completeness: "incomplete_gap",
      gaps: [{ code: "TICKET_STORAGE_ERROR", message: "EACCES" }],
    };
    const strictGapOut = path.join(workDir, "out-strict-gap");
    await assert.rejects(
      () =>
        deliverTicketArchiveExport({
          stream: createNdjsonExportStream([gapObs]),
          outputDir: strictGapOut,
          cwd: workDir,
          strict: true,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "EXPORT_INCOMPLETE",
    );
    assert.equal(existsSync(strictGapOut), false);

    // Non-strict allows incomplete records and reports complete: false, gapsCount: 2.
    const failedChange: TicketExportRecord = {
      ...changeRecord,
      changeId: "tch_222222222222222222222222",
      fileState: "failed",
      historyState: "recorded",
      error: { code: "TICKET_STORAGE_ERROR", message: "disk full" },
    };
    assert.equal(isTicketExportRecordIncomplete(gapObs), true);
    assert.equal(isTicketExportRecordIncomplete(failedChange), true);
    const nonStrictOut = path.join(workDir, "out-non-strict");
    const nonStrictRes = await deliverTicketArchiveExport({
      stream: createNdjsonExportStream([gapObs, failedChange]),
      outputDir: nonStrictOut,
      cwd: workDir,
    });
    assert.equal(nonStrictRes.complete, false);
    assert.equal(nonStrictRes.gapsCount, 2);

    // Duplicate changeId is rejected during staging.
    const dupOut = path.join(workDir, "out-dup");
    await assert.rejects(
      () =>
        deliverTicketArchiveExport({
          stream: createNdjsonExportStream([changeRecord, changeRecord]),
          outputDir: dupOut,
          cwd: workDir,
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError &&
        err.code === "INVALID_EXPORT_RECORD",
    );
    assert.equal(existsSync(dupOut), false);
  });
});

void describe("deliverArchiveExportBundleToDirectory ticket_graph unification", () => {
  void it("accepts unified ticket and execution records, downloads inline attachments, preserves byte-identical distinct records and cross-session toolCallIds, rejects duplicates, and guards missing write turns", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-graph-exp-deliv-"));
    t.after(() => rmSync(workDir, { recursive: true, force: true }));

    const now = "2026-12-20T05:00:00.000Z";
    const graphId = "tg_aaaaaaaaaaaaaaaaaaaaaaaa";
    const attBytes = Buffer.from("graph-inline-attachment", "utf8");
    const attSha = sha256Hex(attBytes);
    const attRelPath = buildSafeAttachmentExportPath("att_g_1", "proof.txt");

    const obsRecord = ticketGraphObservationExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "ticket_graph_observation",
      factId: "obs_g_1",
      observationId: "obs_g_1",
      nodeId: "node-a",
      ticketGraphId: graphId,
      observedAt: now,
      contentSha256: "a".repeat(64),
      operation: "status",
      replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
      graphConfig: {
        ticketGraphId: graphId,
        ticketsDir: "issues",
        completedStatuses: ["done"],
      },
      completeness: "partial_write",
      ticketChangeOrigin: { sessionId: "ses_g_1", turnId: "trn_g_1" },
    });
    const writtenChange = ticketChangeExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "ticket_change",
      changeId: "tch_g_1",
      observationFactId: "obs_g_1",
      nodeId: "node-a",
      ticketGraphId: graphId,
      ticketId: "01",
      seq: 1,
      observedAt: now,
      replica: { copyRoot: "/repo", configPath: "star-tickets.json" },
      operation: "status",
      filePath: "issues/01.md",
      fileState: "written",
      historyState: "recorded",
      statusAfter: "open",
      blockedByAfter: [],
      markdownText: "same body",
      ticketChangeOrigin: { sessionId: "ses_g_1", turnId: "trn_g_1" },
    });
    const writtenChangeSameBody = ticketChangeExportRecordSchema.parse({
      ...writtenChange,
      changeId: "tch_g_2",
      seq: 2,
      ticketId: "02",
      filePath: "issues/02.md",
    });

    assert.equal(
      archiveExportRecordSchema.parse(obsRecord).recordType,
      "ticket_graph_observation",
    );
    assert.equal(
      archiveExportRecordSchema.parse(writtenChange).recordType,
      "ticket_change",
    );
    assert.equal(isArchiveExportRecordIncomplete(obsRecord), false);
    assert.equal(isArchiveExportRecordGap(obsRecord), false);
    assert.equal(isArchiveExportRecordIncomplete(writtenChange), false);
    assert.equal(isArchiveExportRecordGap(writtenChange), false);

    const { ...gapObsBase } = obsRecord;
    const gapObs = archiveExportRecordSchema.parse({
      ...gapObsBase,
      factId: "obs_g_gap",
      observationId: "obs_g_gap",
      completeness: "incomplete_gap",
      gaps: [{ code: "READ_ERR", message: "boom" }],
    });
    assert.equal(isArchiveExportRecordIncomplete(gapObs), true);
    assert.equal(isArchiveExportRecordGap(gapObs), true);

    const failedChange = archiveExportRecordSchema.parse({
      ...writtenChange,
      changeId: "tch_g_failed",
      fileState: "failed",
      error: { code: "EACCES", message: "denied" },
    });
    assert.equal(isArchiveExportRecordIncomplete(failedChange), true);
    assert.equal(isArchiveExportRecordGap(failedChange), true);

    const turnRec: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "turn",
      turnId: "trn_g_1",
      sessionId: "ses_g_1",
      nodeId: "node-a",
      turnSeq: 1,
      status: "completed",
      replyDeliveryStatus: "delivered",
      requestedTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      hasTranscriptGap: false,
      startedAt: now,
      endedAt: now,
    };
    const txInline: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "transcript_entry",
      factId: "fct_g_tx_1",
      nodeId: "node-a",
      entryId: "ent_g_1",
      sessionId: "ses_g_1",
      turnId: "trn_g_1",
      sequence: 1,
      observedAt: now,
      source: "harness",
      kind: "attachment",
      role: "standalone",
      byteLength: attBytes.byteLength,
      completeness: "complete",
      attachment: {
        attachmentId: "att_g_1",
        delivery: "inline_bytes",
        mediaType: "text/plain",
        originalName: "proof.txt",
        byteLength: attBytes.byteLength,
        sha256: attSha,
        relativeExportPath: attRelPath,
      },
    };
    const txExternal: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "transcript_entry",
      factId: "fct_g_tx_2",
      nodeId: "node-a",
      entryId: "ent_g_2",
      sessionId: "ses_g_1",
      turnId: "trn_g_1",
      sequence: 2,
      observedAt: now,
      source: "harness",
      kind: "attachment",
      role: "standalone",
      byteLength: 10,
      completeness: "complete",
      attachment: {
        attachmentId: "att_g_ext",
        delivery: "external_reference",
        externalUri: "https://example.invalid/never-fetch",
      },
    };
    const txSameText1: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "transcript_entry",
      factId: "fct_g_tx_3",
      nodeId: "node-a",
      entryId: "ent_g_3",
      sessionId: "ses_g_1",
      turnId: "trn_g_1",
      sequence: 3,
      observedAt: now,
      source: "harness",
      kind: "assistant_message",
      role: "final",
      byteLength: 4,
      completeness: "complete",
      contentText: "same",
    };
    const txSameText2: ArchiveExportRecord = {
      ...txSameText1,
      factId: "fct_g_tx_4",
      entryId: "ent_g_4",
      sequence: 4,
    };
    const ledger1: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "usage_ledger",
      factId: "fct_g_led_1",
      ledgerId: "led_g_1",
      nodeId: "node-a",
      sessionId: "ses_g_1",
      turnId: "trn_g_1",
      harness: "codex",
      observedAt: now,
    };
    const toolSes1: ArchiveExportRecord = {
      schemaVersion: 2,
      recordType: "tool_call",
      toolCallId: "shared_call",
      sessionId: "ses_g_1",
      turnId: "trn_g_1",
      childToolCallIds: [],
      toolName: "shell",
      status: "completed",
      startedAt: now,
      completeness: "complete",
    };
    const toolSes2: ArchiveExportRecord = {
      ...toolSes1,
      sessionId: "ses_g_2",
      turnId: "trn_g_2",
    };

    const fetchedIds: string[] = [];
    const okDir = path.join(workDir, "graph-ok");
    const okRes = await deliverArchiveExportBundleToDirectory({
      stream: createNdjsonExportStream<ArchiveExportRecord>([
        obsRecord,
        writtenChange,
        writtenChangeSameBody,
        turnRec,
        txInline,
        txExternal,
        txSameText1,
        txSameText2,
        ledger1,
        toolSes1,
        toolSes2,
      ]),
      outputDir: okDir,
      exportKind: "ticket_graph",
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
    assert.equal(okRes.exportKind, "ticket_graph");
    assert.equal(okRes.recordsCount, 11);
    assert.equal(okRes.complete, true);
    assert.equal(okRes.gapsCount, 0);
    assert.deepStrictEqual(fetchedIds, ["att_g_1"]);
    assert.equal(okRes.inlineAttachmentsDownloaded, 1);
    assert.equal(okRes.externalReferencesCount, 1);
    assert.equal(
      Buffer.compare(readFileSync(path.join(okDir, attRelPath)), attBytes),
      0,
    );

    // Duplicate IDs must fail with INVALID_EXPORT_RECORD without writing outDir.
    const dupCases: ReadonlyArray<
      readonly [string, readonly ArchiveExportRecord[]]
    > = [
      ["factId", [obsRecord, obsRecord]],
      ["changeId", [writtenChange, writtenChange]],
      ["entryId", [txSameText1, { ...txSameText1, factId: "fct_g_tx_dup" }]],
      ["ledgerId", [ledger1, { ...ledger1, factId: "fct_g_led_dup" }]],
      [
        "snapshotId",
        [
          {
            schemaVersion: 2,
            recordType: "quota_snapshot",
            factId: "fct_q_1",
            snapshotId: "qsn_1",
            nodeId: "node-a",
            harness: "codex",
            observedAt: now,
            windows: [],
          },
          {
            schemaVersion: 2,
            recordType: "quota_snapshot",
            factId: "fct_q_2",
            snapshotId: "qsn_1",
            nodeId: "node-a",
            harness: "codex",
            observedAt: now,
            windows: [],
          },
        ],
      ],
      [
        "sessionId",
        [
          {
            schemaVersion: 2,
            recordType: "session",
            sessionId: "ses_g_1",
            nodeId: "node-a",
            lifecycle: "open",
            summaryStatus: "created",
            executionTarget: { harness: "codex", model: "gpt-5" },
            effortSelection: "harness_default",
            allowNestedDispatch: false,
            workspace: {
              mode: "inherit",
              requestedCwd: "/repo",
              effectiveCwd: "/repo",
              keepWorktree: false,
              worktreeRetained: false,
            },
            createdAt: now,
            updatedAt: now,
          },
          {
            schemaVersion: 2,
            recordType: "session",
            sessionId: "ses_g_1",
            nodeId: "node-a",
            lifecycle: "open",
            summaryStatus: "created",
            executionTarget: { harness: "codex", model: "gpt-5" },
            effortSelection: "harness_default",
            allowNestedDispatch: false,
            workspace: {
              mode: "inherit",
              requestedCwd: "/repo",
              effectiveCwd: "/repo",
              keepWorktree: false,
              worktreeRetained: false,
            },
            createdAt: now,
            updatedAt: now,
          },
        ],
      ],
      ["turnId", [turnRec, turnRec]],
      ["same-session toolCallId", [toolSes1, toolSes1]],
    ];
    for (const [label, dupRecords] of dupCases) {
      const dupDir = path.join(
        workDir,
        `dup-${label.replaceAll(/\s+/gu, "-")}`,
      );
      await assert.rejects(
        () =>
          deliverArchiveExportBundleToDirectory({
            stream: createNdjsonExportStream(dupRecords),
            outputDir: dupDir,
            exportKind: "ticket_graph",
            cwd: workDir,
            fetchAttachment: async () => ({ bytes: attBytes }),
          }),
        (err: unknown) =>
          err instanceof ExportDeliveryError &&
          err.code === "INVALID_EXPORT_RECORD",
        `Expected duplicate ${label} rejection`,
      );
      assert.equal(existsSync(dupDir), false);
    }

    // Missing write turn referenced by written ticket_change: non-strict succeeds with gap, --strict rejects before fetching attachments or creating outDir.
    const missingTurnNonStrictDir = path.join(
      workDir,
      "missing-turn-nonstrict",
    );
    const nonStrictRes = await deliverArchiveExportBundleToDirectory({
      stream: createNdjsonExportStream<ArchiveExportRecord>([
        obsRecord,
        writtenChange,
        writtenChangeSameBody,
      ]),
      outputDir: missingTurnNonStrictDir,
      exportKind: "ticket_graph",
      cwd: workDir,
      fetchAttachment: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(nonStrictRes.complete, false);
    assert.equal(nonStrictRes.gapsCount, 1);
    assert.equal(nonStrictRes.recordsCount, 3);

    const missingTurnStrictDir = path.join(workDir, "missing-turn-strict");
    let strictFetched = false;
    await assert.rejects(
      () =>
        deliverArchiveExportBundleToDirectory({
          stream: createNdjsonExportStream<ArchiveExportRecord>([
            obsRecord,
            writtenChange,
            txInline,
          ]),
          outputDir: missingTurnStrictDir,
          exportKind: "ticket_graph",
          cwd: workDir,
          strict: true,
          fetchAttachment: async () => {
            strictFetched = true;
            return { bytes: attBytes };
          },
        }),
      (err: unknown) =>
        err instanceof ExportDeliveryError && err.code === "EXPORT_INCOMPLETE",
    );
    assert.equal(strictFetched, false);
    assert.equal(existsSync(missingTurnStrictDir), false);

    // fileState="observed" with ticketChangeOrigin without a turn record must NOT trigger missing-write-turn.
    const observedOnlyDir = path.join(workDir, "observed-no-turn");
    const observedOnlyRes = await deliverArchiveExportBundleToDirectory({
      stream: createNdjsonExportStream<ArchiveExportRecord>([
        {
          ...obsRecord,
          operation: "sync",
          completeness: "complete_manifest",
          manifestTicketIds: ["01"],
        },
        {
          ...writtenChange,
          operation: "sync",
          fileState: "observed",
        },
      ]),
      outputDir: observedOnlyDir,
      exportKind: "ticket_graph",
      cwd: workDir,
      strict: true,
      fetchAttachment: async () => {
        throw new Error("should not fetch");
      },
    });
    assert.equal(observedOnlyRes.complete, true);
    assert.equal(observedOnlyRes.gapsCount, 0);
  });
});
