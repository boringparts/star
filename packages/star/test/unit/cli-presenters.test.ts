import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { TranscriptRecord } from "@star/protocol";

import { presentLocalEntryText } from "../../src/cli/presenters.ts";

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
});
