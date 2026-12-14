import { text } from "@boringparts/cli-contract";
import {
  transcriptRecordSchema,
  type QuotaSnapshot,
  type SessionLedgerResponse,
  type SessionTranscriptResponse,
  type TranscriptAttachmentRef,
  type TranscriptEntryIndex,
  type TranscriptRecord,
  type TranscriptToolCall,
  type UsageLedgerEntry,
} from "@star/protocol";

import type { ExportSessionResult } from "../client/index.ts";
import { toSafeTextLines, toSingleSafeLine } from "./text-helpers.ts";

const KNOWN_TRANSCRIPT_KEYS = new Set<string>(
  Object.keys(transcriptRecordSchema.shape),
);

function classifyThoughtPresentation(
  entry: TranscriptEntryIndex,
  hasText: boolean,
): string {
  if (entry.kind !== "thought" && entry.kind !== "thought_summary") {
    return entry.kind;
  }

  const isThoughtSummary = entry.kind === "thought_summary";
  if (entry.role === "gap" || entry.completeness === "missing_gap") {
    if (!hasText) {
      return `${entry.kind} (missing-gap/no-text)`;
    }
    return isThoughtSummary
      ? "thought_summary (missing-gap/partial-summary)"
      : "thought (missing-gap/partial-text)";
  }

  if (!hasText) {
    if (entry.role === "delta") {
      return `${entry.kind} (delta-fragment/no-text, ${entry.completeness})`;
    }
    if (entry.completeness === "empty") {
      return `${entry.kind} (counts-only/no-text)`;
    }
    return `${entry.kind} (no-text, ${entry.completeness})`;
  }

  if (entry.role === "delta") {
    if (isThoughtSummary) {
      return entry.completeness === "complete"
        ? "thought_summary (delta-fragment/summary-text, complete)"
        : `thought_summary (delta-fragment/partial-summary, ${entry.completeness})`;
    }
    return entry.completeness === "complete"
      ? "thought (delta-fragment/text-available, complete)"
      : `thought (delta-fragment/partial-text, ${entry.completeness})`;
  }

  if (isThoughtSummary) {
    if (entry.completeness === "complete") {
      return "thought_summary (summary-only)";
    }
    if (entry.completeness === "partial_interrupted") {
      return "thought_summary (partial-summary, partial_interrupted)";
    }
    if (entry.completeness === "truncated_by_harness") {
      return "thought_summary (truncated-summary, truncated_by_harness)";
    }
    return `thought_summary (summary-text, ${entry.completeness})`;
  }

  if (entry.completeness === "complete") {
    return "thought (full-text)";
  }
  if (entry.completeness === "partial_interrupted") {
    return "thought (partial-text, partial_interrupted)";
  }
  if (entry.completeness === "truncated_by_harness") {
    return "thought (truncated-text, truncated_by_harness)";
  }
  return `thought (text-available, ${entry.completeness})`;
}

function formatToolCallLine(tc: TranscriptToolCall): string {
  const children =
    tc.childToolCallIds.length > 0 ? tc.childToolCallIds.join(",") : "none";
  return `  ToolCall ${tc.toolCallId} (turn=${tc.turnId} parent=${tc.parentToolCallId ?? "root"} children=${children}): name=${toSingleSafeLine(tc.toolName, "tool")} status=${tc.status} completeness=${tc.completeness} durationMs=${tc.durationMs !== undefined ? String(tc.durationMs) : "-"} inputEntry=${tc.inputEntryId ?? "-"} outputEntry=${tc.outputEntryId ?? "-"}`;
}

export function presentLocalTranscriptText(payload: SessionTranscriptResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `Transcript: session=${payload.sessionId}${turnLabel} entries=${String(payload.items.length)} toolCalls=${String(payload.toolCalls.length)} uniqueBlobs=${String(payload.uniqueBlobCount)} totalBlobBytes=${String(payload.totalBlobBytes)}`,
  ];

  for (const tc of payload.toolCalls) {
    lines.push(formatToolCallLine(tc));
  }

  if (payload.items.length === 0) {
    lines.push("  (no transcript entries recorded yet)");
    return text.lines(lines);
  }

  for (const entry of payload.items) {
    const kindLabel = classifyThoughtPresentation(entry, entry.byteLength > 0);
    const omitted =
      entry.omittedBytes !== undefined
        ? ` omittedBytes=${String(entry.omittedBytes)}`
        : "";
    const tool =
      entry.toolCallId !== undefined
        ? ` toolCall=${entry.toolCallId} parentToolCall=${entry.parentToolCallId ?? "root"}`
        : "";
    const nativeInfo =
      entry.nativeType !== undefined
        ? ` nativeType=${toSingleSafeLine(entry.nativeType, "-")}`
        : "";
    const attInfo =
      entry.attachment !== undefined
        ? ` attachment=${entry.attachment.attachmentId}(${entry.attachment.delivery}${entry.attachment.externalUri !== undefined ? ` uri=${toSingleSafeLine(entry.attachment.externalUri, "-")}` : ""})`
        : "";
    const summaryInfo =
      entry.summary !== undefined
        ? ` summary=${toSingleSafeLine(entry.summary, "-")}`
        : "";
    const replacesInfo =
      entry.replacesEquivalentEntryIds !== undefined &&
      entry.replacesEquivalentEntryIds.length > 0
        ? ` replaces=${entry.replacesEquivalentEntryIds.join(",")}`
        : "";
    lines.push(
      `  [#${String(entry.sequence)}] ${entry.entryId} turn=${entry.turnId ?? "-"} source=${entry.source} harness=${entry.harness ?? "-"}(${entry.harnessVersion ?? "-"}) kind=${kindLabel} role=${entry.role} bytes=${String(entry.byteLength)} completeness=${entry.completeness}${omitted}${nativeInfo}${tool}${attInfo}${replacesInfo}${summaryInfo}`,
    );
  }
  return text.lines(lines);
}

export function presentLocalEntryText(record: TranscriptRecord) {
  const hasText =
    record.contentText !== undefined && record.contentText.length > 0;
  const kindLabel = classifyThoughtPresentation(record, hasText);
  const lines: [string, ...string[]] = [
    `Entry ${record.entryId}: session=${record.sessionId} seq=${String(record.sequence)} turn=${record.turnId ?? "-"} observedAt=${record.observedAt}`,
    `Origin: source=${record.source} harness=${record.harness ?? "-"} version=${record.harnessVersion ?? "-"} kind=${kindLabel} role=${record.role} nativeType=${toSingleSafeLine(record.nativeType, "-")} nativeItemId=${record.nativeItemId ?? "-"}`,
    `Completeness: ${record.completeness} byteLength=${String(record.byteLength)}${record.omittedBytes !== undefined ? ` omittedBytes=${String(record.omittedBytes)}` : ""}`,
  ];
  if (
    record.toolCallId !== undefined ||
    record.parentToolCallId !== undefined
  ) {
    lines.push(
      `ToolCall: id=${record.toolCallId ?? "-"} parent=${record.parentToolCallId ?? "root"}`,
    );
  }
  if (record.replacesEquivalentEntryIds !== undefined) {
    lines.push(
      `ReplacesEquivalentEntries: ${record.replacesEquivalentEntryIds.join(",")}`,
    );
  }
  if (record.attachment !== undefined) {
    const att = record.attachment;
    lines.push(
      `Attachment: id=${att.attachmentId} delivery=${att.delivery} mediaType=${att.mediaType ?? "-"} name=${toSingleSafeLine(att.originalName, "-")} byteLength=${att.byteLength !== undefined ? String(att.byteLength) : "-"} sha256=${att.sha256 ?? "-"} relativeExportPath=${att.relativeExportPath ?? "-"} externalUri=${toSingleSafeLine(att.externalUri, "-")}`,
    );
  }
  if (record.summary !== undefined) {
    lines.push(`Summary: ${toSingleSafeLine(record.summary, "-")}`);
  }
  if (record.contentText !== undefined) {
    for (const line of toSafeTextLines(record.contentText, "(empty content)")) {
      lines.push(`Content: ${line}`);
    }
  } else {
    lines.push("Content: (none)");
  }
  if (record.nativePayload !== undefined) {
    for (const line of toSafeTextLines(
      JSON.stringify(record.nativePayload),
      "{}",
    )) {
      lines.push(`NativePayload: ${line}`);
    }
  }
  const extraEntries = Object.entries(record).filter(
    ([key, val]) => !KNOWN_TRANSCRIPT_KEYS.has(key) && val !== undefined,
  );
  for (const [key, val] of extraEntries) {
    lines.push(
      `Extension[${key}]: ${toSingleSafeLine(JSON.stringify(val), "-")}`,
    );
  }
  return text.lines(lines);
}

export function presentLocalAttachmentText(payload: {
  readonly attachmentId: string;
  readonly outPath: string;
  readonly byteLength: number;
  readonly sha256: string;
}) {
  return text.line(
    toSingleSafeLine(
      `Attachment ${payload.attachmentId} written to ${payload.outPath} (${String(payload.byteLength)} bytes, sha256=${payload.sha256}).`,
      "Attachment written.",
    ),
  );
}

export function presentLocalAttachmentFailureText(payload: {
  readonly code: string;
  readonly message: string;
  readonly reason?: string | undefined;
  readonly attachment?: TranscriptAttachmentRef | undefined;
}) {
  const lines: [string, ...string[]] = [
    toSingleSafeLine(`[${payload.code}] ${payload.message}`, "Request failed."),
  ];
  if (payload.attachment !== undefined) {
    const att = payload.attachment;
    lines.push(
      toSingleSafeLine(
        `Reference: attachmentId=${att.attachmentId} delivery=${att.delivery} mediaType=${att.mediaType ?? "-"} name=${att.originalName ?? "-"} externalUri=${att.externalUri ?? "-"} reason=${payload.reason ?? "-"}`,
        `Reference: attachmentId=${att.attachmentId}`,
      ),
    );
  }
  return text.lines(lines);
}

function formatUsageEntryLine(u: UsageLedgerEntry): string {
  const t = u.tokens;
  const tokenSummary =
    t !== undefined
      ? `in=${t.inputTokens !== undefined ? String(t.inputTokens) : "-"} cached=${t.cachedInputTokens !== undefined ? String(t.cachedInputTokens) : "-"} cacheWrite=${t.cacheWriteInputTokens !== undefined ? String(t.cacheWriteInputTokens) : "-"} out=${t.outputTokens !== undefined ? String(t.outputTokens) : "-"} reasoning=${t.reasoningOutputTokens !== undefined ? String(t.reasoningOutputTokens) : "-"} total=${t.totalTokens !== undefined ? String(t.totalTokens) : "-"}`
      : "none";
  const costSummary =
    u.cost !== undefined
      ? `${String(u.cost.rawAmount)} ${u.cost.currency} (${u.cost.source})`
      : "-";
  const stepPart =
    u.nativeStepId !== undefined ? ` nativeStep=${u.nativeStepId}` : "";
  return `  Usage ${u.ledgerId} (turn=${u.turnId}): observedAt=${u.observedAt} harness=${u.harness} version=${u.harnessVersion ?? "-"} provider=${u.provider ?? "-"} model=${u.model ?? "-"}${stepPart} tokens=[${tokenSummary}] incomplete=${u.usageIncomplete !== undefined ? String(u.usageIncomplete) : "-"} cost=${costSummary} quotaSnapshot=${u.quotaSnapshotId ?? "-"}`;
}

function formatLinkedQuotaSnapshotLines(snapshot: QuotaSnapshot): string[] {
  const auth =
    snapshot.authError !== undefined
      ? ` authError=${toSingleSafeLine(snapshot.authError, "")}`
      : "";
  const rate =
    snapshot.rateLimitError !== undefined
      ? ` rateLimitError=${toSingleSafeLine(snapshot.rateLimitError, "")}`
      : "";
  const lines: string[] = [
    `  QuotaSnapshot ${snapshot.snapshotId}: harness=${snapshot.harness} observedAt=${snapshot.observedAt}${auth}${rate}`,
  ];
  if (snapshot.windows.length === 0) {
    lines.push("    (no quota windows reported)");
    return lines;
  }
  for (const w of snapshot.windows) {
    const parts: string[] = [
      `scope=${w.scope}`,
      `window=${w.windowKey}`,
      ...(w.provider !== undefined ? [`provider=${w.provider}`] : []),
      ...(w.pool !== undefined ? [`pool=${w.pool}`] : []),
      ...(w.windowDurationMins !== undefined
        ? [`durationMins=${String(w.windowDurationMins)}`]
        : []),
      ...(w.usedPercent !== undefined
        ? [`used=${String(w.usedPercent)}%`]
        : []),
      ...(w.remainingPercent !== undefined
        ? [`remaining=${String(w.remainingPercent)}%`]
        : []),
      ...(w.limited !== undefined ? [`limited=${String(w.limited)}`] : []),
      ...(w.resetsAt !== undefined ? [`resetsAt=${w.resetsAt}`] : []),
    ];
    lines.push(`    Window: ${parts.join(" ")}`);
  }
  return lines;
}

export function presentLocalLedgerText(payload: SessionLedgerResponse) {
  const lines: [string, ...string[]] = [
    `UsageLedger: session=${payload.sessionId} entries=${String(payload.items.length)} linkedQuotaSnapshots=${String(payload.quotaSnapshots.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no usage ledger entries recorded)");
    return text.lines(lines);
  }
  for (const entry of payload.items) {
    lines.push(formatUsageEntryLine(entry));
    if (entry.nativeUsage !== undefined) {
      lines.push(
        `    NativeUsage: ${toSingleSafeLine(JSON.stringify(entry.nativeUsage), "{}")}`,
      );
    }
  }
  for (const snapshot of payload.quotaSnapshots) {
    lines.push(...formatLinkedQuotaSnapshotLines(snapshot));
  }
  return text.lines(lines);
}

export function presentLocalExportText(payload: ExportSessionResult) {
  const lines: [string, ...string[]] = [
    `Export completed: session=${payload.sessionId} outDir=${toSingleSafeLine(payload.outDir, ".")}`,
    `Transcript: ${toSingleSafeLine(payload.transcriptPath, "transcript.jsonl")} records=${String(payload.recordsCount)} gaps=${String(payload.gapsCount)} complete=${String(payload.complete)}`,
    `Attachments: downloaded=${String(payload.inlineAttachmentsDownloaded)} externalReferences=${String(payload.externalReferencesCount)} totalBytes=${String(payload.totalAttachmentBytes)}`,
  ];
  for (const relPath of payload.attachmentPaths) {
    lines.push(`  File: ${toSingleSafeLine(relPath, "-")}`);
  }
  return text.lines(lines);
}
