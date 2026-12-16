import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TranscriptPageResponse, TranscriptRecord } from "@star/protocol";

import {
  presentLocalEntryText,
  presentLocalExportText,
  presentLocalTranscriptText,
} from "../../src/cli/presenters.ts";

function renderEntry(record: TranscriptRecord): string {
  return presentLocalEntryText(record).lines.join("\n");
}

void describe("CLI local transcript presenters", () => {
  void it("never mislabels thought_summary, delta, truncated, empty, gap, or partial_interrupted thoughts as full-text", () => {
    const base = {
      entryId: "ent_1",
      sessionId: "ses_1",
      sequence: 1,
      turnId: "trn_1",
      observedAt: "2026-12-14T00:00:00.000Z",
      source: "harness" as const,
      harness: "codex" as const,
      harnessVersion: "0.177.0",
    };

    const fullThought = renderEntry({
      ...base,
      kind: "thought",
      role: "final",
      byteLength: 10,
      completeness: "complete",
      contentText: "Full thought",
    });
    assert.ok(fullThought.includes("thought (full-text)"));

    const summaryOnly = renderEntry({
      ...base,
      kind: "thought_summary",
      role: "final",
      byteLength: 12,
      completeness: "complete",
      contentText: "Summary only",
    });
    assert.ok(summaryOnly.includes("thought_summary (summary-only)"));
    assert.equal(summaryOnly.includes("full-text"), false);

    const partialInterrupted = renderEntry({
      ...base,
      kind: "thought",
      role: "final",
      byteLength: 15,
      completeness: "partial_interrupted",
      contentText: "Cut off thought",
    });
    assert.ok(
      partialInterrupted.includes(
        "thought (partial-text, partial_interrupted)",
      ),
    );
    assert.equal(partialInterrupted.includes("full-text"), false);

    const deltaInterrupted = renderEntry({
      ...base,
      kind: "thought",
      role: "delta",
      byteLength: 8,
      completeness: "partial_interrupted",
      contentText: "Fragment",
    });
    assert.ok(
      deltaInterrupted.includes(
        "thought (delta-fragment/partial-text, partial_interrupted)",
      ),
    );
    assert.equal(deltaInterrupted.includes("full-text"), false);

    const truncatedThought = renderEntry({
      ...base,
      kind: "thought",
      role: "final",
      byteLength: 8,
      completeness: "truncated_by_harness",
      contentText: "Truncated",
    });
    assert.ok(
      truncatedThought.includes(
        "thought (truncated-text, truncated_by_harness)",
      ),
    );
    assert.equal(truncatedThought.includes("full-text"), false);

    const emptyCounts = renderEntry({
      ...base,
      kind: "thought",
      role: "final",
      byteLength: 0,
      completeness: "empty",
    });
    assert.ok(emptyCounts.includes("thought (counts-only/no-text)"));
    assert.ok(emptyCounts.includes("Content: (none)"));
    assert.equal(emptyCounts.includes("full-text"), false);

    const missingGap = renderEntry({
      ...base,
      kind: "thought",
      role: "gap",
      byteLength: 0,
      completeness: "missing_gap",
      omittedBytes: 256,
    });
    assert.ok(missingGap.includes("thought (missing-gap/no-text)"));
    assert.ok(missingGap.includes("omittedBytes=256"));
    assert.ok(missingGap.includes("Content: (none)"));
    assert.equal(missingGap.includes("full-text"), false);
  });

  void it("renders portable local export summary with attachment paths cleanly", () => {
    const output = presentLocalExportText({
      sessionId: "ses_1",
      outDir: "/tmp/export-out",
      transcriptPath: "/tmp/export-out/transcript.jsonl",
      recordsCount: 3,
      gapsCount: 0,
      complete: true,
      inlineAttachmentsDownloaded: 1,
      externalReferencesCount: 1,
      totalAttachmentBytes: 42,
      attachmentPaths: ["attachments/att_1-deadbeef-note.txt"],
    }).lines.join("\n");

    assert.ok(output.includes("session=ses_1"));
    assert.ok(output.includes("records=3 gaps=0 complete=true"));
    assert.ok(
      output.includes("downloaded=1 externalReferences=1 totalBytes=42"),
    );
    assert.ok(output.includes("attachments/att_1-deadbeef-note.txt"));
  });

  void it("renders paginated transcript index with locator fields and NextCursor without bundled arrays", () => {
    const base = {
      sessionId: "ses_1",
      turnId: "trn_1",
      observedAt: "2026-12-16T00:00:00.000Z",
      source: "harness" as const,
      harness: "codex" as const,
      harnessVersion: "0.177.0",
    };
    const page: TranscriptPageResponse = {
      sessionId: "ses_1",
      turnId: "trn_1",
      items: [
        {
          ...base,
          entryId: "ent_1",
          sequence: 1,
          kind: "assistant_message",
          role: "delta",
          byteLength: 5,
          completeness: "unknown",
        },
        {
          ...base,
          entryId: "ent_2",
          sequence: 2,
          kind: "assistant_message",
          role: "final",
          replacesEquivalentEntryIds: ["ent_1"],
          byteLength: 5,
          completeness: "complete",
          toolCallId: "tc_1",
          attachment: {
            attachmentId: "att_1",
            delivery: "inline_bytes",
          },
          summary: "Final with locator metadata",
        },
      ],
      nextCursor: "cur_next_page",
    };
    const textOut = presentLocalTranscriptText(page).lines.join("\n");
    assert.ok(textOut.includes("[#1] ent_1"));
    assert.ok(textOut.includes("[#2] ent_2"));
    assert.ok(textOut.includes("turn=trn_1"));
    assert.ok(textOut.includes("replaces=ent_1"));
    assert.ok(textOut.includes("toolCall=tc_1"));
    assert.ok(textOut.includes("attachment=att_1(inline_bytes)"));
    assert.ok(textOut.includes("summary=Final with locator metadata"));
    assert.ok(textOut.includes("NextCursor: cur_next_page"));

    const emptyOut = presentLocalTranscriptText({
      sessionId: "ses_empty",
      items: [],
    }).lines.join("\n");
    assert.ok(emptyOut.includes("no transcript entries"));
    assert.equal(emptyOut.includes("NextCursor:"), false);
  });
});
