import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { text } from "@boringparts/cli-contract";
import type { TranscriptPageResponse, TranscriptRecord } from "@star/protocol";

import {
  formatTicketFailureText,
  presentLocalEntryText,
  presentLocalExportText,
  presentLocalTranscriptText,
  presentModelsText,
  presentTicketsDepsText,
  presentTicketsHistoryText,
  presentTicketsStatusText,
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

void describe("CLI ticket write result presenters", () => {
  const graphId = "tg_0123456789abcdef01234567";
  const queuedArchive = {
    archiveMode: "hub" as const,
    archiveHubUrl: "https://hub.example.com",
    state: "queued" as const,
    queued: true,
    factId: "obs_0123456789abcdef01234567",
    observedAt: "2026-12-20T00:00:00.000Z",
  };
  const failedArchive = {
    archiveMode: "hub" as const,
    archiveHubUrl: "https://hub.example.com",
    state: "failed" as const,
    queued: false,
    factId: "obs_0123456789abcdef01234567",
    observedAt: "2026-12-20T00:00:00.000Z",
    error: "outbox write failed",
  };
  const conflictNotice = {
    code: "ARCHIVE_DESTINATION_CONFLICT" as const,
    queued: false as const,
    message: "Caller Hub URL conflicts with configured node Hub URL.",
    callerHubUrl: "https://hub-b.example.com",
    nodeHubUrl: "https://hub-a.example.com",
  };
  const historyGap = {
    code: "TICKET_HISTORY_UNAVAILABLE",
    message: "tickets.sqlite is unreadable",
  };

  void it("renders concise status updates on normal success with queued archive factId summary", () => {
    const output = presentTicketsStatusText({
      ticketGraphId: graphId,
      configPath: "/repo/star-tickets.json",
      status: "in_progress",
      historyRecorded: true,
      archiveStatus: queuedArchive,
      items: [
        {
          ticketId: "01",
          filePath: "/repo/issues/01.md",
          statusBefore: "open",
          statusAfter: "in_progress",
          completed: false,
          fileWritten: true,
          fileState: "written",
          historyState: "recorded",
        },
        {
          ticketId: "02",
          filePath: "/repo/issues/02.md",
          statusBefore: "in_progress",
          statusAfter: "in_progress",
          completed: false,
          fileWritten: false,
          fileState: "unchanged",
          historyState: "recorded",
        },
        {
          ticketId: "03",
          filePath: "/repo/issues/03.md",
          statusBefore: "review",
          statusAfter: "resolved",
          completed: true,
          fileWritten: true,
          fileState: "written",
          historyState: "recorded",
        },
      ],
    }).lines.join("\n");

    assert.equal(
      output,
      [
        `TicketGraph: ${graphId}`,
        "  01  open -> in_progress",
        "  02  in_progress (unchanged)",
        "  03  review -> resolved",
        "Archive: queued target=https://hub.example.com factId=obs_0123456789abcdef01234567",
      ].join("\n"),
    );
    for (const forbidden of [
      "fileWritten=",
      "fileState=",
      "historyState=",
      "completed=",
      "file=",
    ]) {
      assert.equal(output.includes(forbidden), false);
    }
  });

  void it("keeps history gap, queued archive alongside a history gap, archive failure, and destination conflict visible for status and deps", () => {
    const statusGapAndQueued = presentTicketsStatusText({
      ticketGraphId: graphId,
      configPath: "/repo/star-tickets.json",
      status: "in_progress",
      historyRecorded: false,
      historyGap,
      archiveStatus: queuedArchive,
      items: [
        {
          ticketId: "01",
          filePath: "/repo/issues/01.md",
          statusBefore: "open",
          statusAfter: "in_progress",
          completed: false,
          fileWritten: true,
          fileState: "written",
          historyState: "failed",
          historyGap,
        },
      ],
    }).lines.join("\n");

    assert.equal(
      statusGapAndQueued,
      [
        `TicketGraph: ${graphId}`,
        "  01  open -> in_progress",
        "HistoryRecorded: false",
        "HistoryGap: [TICKET_HISTORY_UNAVAILABLE] tickets.sqlite is unreadable",
        "Archive: queued target=https://hub.example.com factId=obs_0123456789abcdef01234567",
      ].join("\n"),
    );

    const depsWritten = presentTicketsDepsText({
      ticketGraphId: graphId,
      configPath: "/repo/star-tickets.json",
      ticketId: "02",
      filePath: "/repo/issues/02.md",
      blockedByBefore: [],
      blockedByAfter: ["01", "03"],
      fileWritten: true,
      fileState: "written",
      historyRecorded: true,
      archiveStatus: queuedArchive,
    }).lines.join("\n");
    assert.equal(
      depsWritten,
      [
        `TicketGraph: ${graphId}`,
        "  02  blocked_by: none -> 01, 03",
        "Archive: queued target=https://hub.example.com factId=obs_0123456789abcdef01234567",
      ].join("\n"),
    );

    const depsUnchangedConflict = presentTicketsDepsText({
      ticketGraphId: graphId,
      configPath: "/repo/star-tickets.json",
      ticketId: "02",
      filePath: "/repo/issues/02.md",
      blockedByBefore: ["01", "03"],
      blockedByAfter: ["01", "03"],
      fileWritten: false,
      fileState: "unchanged",
      historyRecorded: true,
      archiveStatus: {
        archiveMode: "local_only",
        state: "local_only",
        queued: false,
        observedAt: "2026-12-20T00:00:00.000Z",
      },
      archiveNotice: conflictNotice,
    }).lines.join("\n");
    assert.equal(
      depsUnchangedConflict,
      [
        `TicketGraph: ${graphId}`,
        "  02  blocked_by: 01, 03 (unchanged)",
        "ArchiveNotice: [ARCHIVE_DESTINATION_CONFLICT] queued=false Caller Hub URL conflicts with configured node Hub URL.",
      ].join("\n"),
    );

    const depsArchiveFailed = presentTicketsDepsText({
      ticketGraphId: graphId,
      configPath: "/repo/star-tickets.json",
      ticketId: "02",
      filePath: "/repo/issues/02.md",
      blockedByBefore: ["01"],
      blockedByAfter: [],
      fileWritten: true,
      fileState: "written",
      historyRecorded: true,
      archiveStatus: failedArchive,
    }).lines.join("\n");
    assert.equal(
      depsArchiveFailed,
      [
        `TicketGraph: ${graphId}`,
        "  02  blocked_by: 01 -> none",
        "Archive: failed target=https://hub.example.com outbox write failed",
      ].join("\n"),
    );
  });

  void it("renders pre-check rejection cleanly and shows all four item states with status transitions on mid-batch failure", () => {
    const precheckDoc = formatTicketFailureText(
      `[TICKET_NOT_FOUND] Ticket '99' not found in graph '${graphId}'.`,
      {},
    );
    assert.deepStrictEqual(
      precheckDoc,
      text.line(
        `[TICKET_NOT_FOUND] Ticket '99' not found in graph '${graphId}'.`,
      ),
    );

    const partialDoc = formatTicketFailureText(
      "[TICKET_STORAGE_ERROR] Failed to write ticket file '/repo/issues/03.md'.",
      {
        historyRecorded: false,
        historyGap,
        archiveStatus: queuedArchive,
        items: [
          {
            ticketId: "01",
            filePath: "/repo/issues/01.md",
            statusBefore: "in_progress",
            statusAfter: "in_progress",
            fileState: "unchanged",
            historyState: "failed",
            historyGap,
          },
          {
            ticketId: "02",
            filePath: "/repo/issues/02.md",
            statusBefore: "open",
            statusAfter: "in_progress",
            fileState: "written",
            historyState: "failed",
            historyGap,
          },
          {
            ticketId: "03",
            filePath: "/repo/issues/03.md",
            statusBefore: "open",
            statusAfter: "in_progress",
            fileState: "failed",
            historyState: "failed",
            error: {
              code: "TICKET_STORAGE_ERROR",
              message: "permission denied",
            },
            historyGap,
          },
          {
            ticketId: "04",
            filePath: "/repo/issues/04.md",
            statusBefore: "open",
            statusAfter: "in_progress",
            fileState: "not_attempted",
            historyState: "not_attempted",
          },
        ],
      },
    );
    assert.deepStrictEqual(
      partialDoc,
      text.lines([
        "[TICKET_STORAGE_ERROR] Failed to write ticket file '/repo/issues/03.md'.",
        "HistoryRecorded: false",
        "HistoryGap: [TICKET_HISTORY_UNAVAILABLE] tickets.sqlite is unreadable",
        "Archive: queued target=https://hub.example.com factId=obs_0123456789abcdef01234567",
        "  01  in_progress (unchanged)  fileState=unchanged  historyState=failed  historyGap=[TICKET_HISTORY_UNAVAILABLE]  file=/repo/issues/01.md",
        "  02  open -> in_progress  fileState=written  historyState=failed  historyGap=[TICKET_HISTORY_UNAVAILABLE]  file=/repo/issues/02.md",
        "  03  open -> in_progress  fileState=failed  historyState=failed  error=[TICKET_STORAGE_ERROR]  historyGap=[TICKET_HISTORY_UNAVAILABLE]  file=/repo/issues/03.md",
        "  04  open (not_attempted)  fileState=not_attempted  historyState=not_attempted  file=/repo/issues/04.md",
      ]),
    );
  });

  void it("renders observed sync snapshots without none -> transitions and isolates --include-content blocks", () => {
    const output = presentTicketsHistoryText({
      ticketGraphId: graphId,
      items: [
        {
          factId: "obs_0123456789abcdef01234567",
          ticketGraphId: graphId,
          operation: "sync",
          copyRoot: "/repo",
          configPath: "/repo/star-tickets.json",
          observedAt: "2026-12-20T00:00:00.000Z",
          completeness: "complete",
          archiveMode: "local_only",
          resultStatus: "succeeded",
          items: [
            {
              seq: 0,
              ticketId: "01",
              filePath: "/repo/issues/01.md",
              fileState: "observed",
              historyState: "recorded",
              statusAfter: "open",
              blockedByAfter: ["00"],
              content: '---\nid: "01"\nstatus: "open"\n---\n\n# Snapshot\n',
            },
          ],
        },
      ],
    }).lines.join("\n");

    assert.equal(output.includes("status=open"), true);
    assert.equal(output.includes("blockedBy=00"), true);
    assert.equal(output.includes("status=none -> open"), false);
    assert.equal(output.includes("blockedBy=none -> 00"), false);
    assert.equal(output.split("\n").includes("      ---"), false);
    assert.equal(
      output.includes(
        [
          "      Content:",
          "        ---",
          '        id: "01"',
          '        status: "open"',
          "        ---",
          "",
          "        # Snapshot",
        ].join("\n"),
      ),
      true,
    );
  });
});

void describe("CLI models text presenter", () => {
  void it("prints defaultEffort and only marks disabled models without repeating enabled=true", () => {
    const output = presentModelsText({
      nodeId: "node-1",
      observedAt: "2026-12-20T00:00:00.000Z",
      observedCwd: "/repo",
      archiveMode: "local_only",
      harnesses: [
        {
          harness: "agy",
          status: "ready",
          version: "1.5.30",
          observedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      models: [
        {
          harness: "agy",
          model: "gemini-4-neon",
          provider: "google",
          supportedEfforts: ["low", "high"],
          defaultEffort: "low",
          enabled: true,
          observedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          harness: "mcode",
          model: "local/plain",
          supportedEfforts: [],
          enabled: true,
          observedAt: "2026-12-20T00:00:00.000Z",
        },
        {
          harness: "agy",
          model: "gemini-old",
          supportedEfforts: ["medium", "high"],
          defaultEffort: "high",
          enabled: false,
          observedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    }).lines.join("\n");

    assert.equal(output.includes("enabled=true"), false);
    assert.ok(
      output.includes(
        "  agy  gemini-4-neon provider=google  efforts=[low,high] defaultEffort=low",
      ),
    );
    assert.ok(
      output.includes("  mcode  local/plain  efforts=[harness-default]"),
    );
    assert.ok(
      output.includes(
        "  agy  gemini-old  efforts=[medium,high] defaultEffort=high enabled=false",
      ),
    );
  });
});
