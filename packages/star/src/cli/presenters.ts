import { text } from "@boringparts/cli-contract";
import {
  transcriptRecordSchema,
  type ArchiveNotice,
  type BatchCreateTicketsResult,
  type CheckTicketGraphResult,
  type CreateTicketResult,
  type DoctorResponse,
  type ForkTicketGraphIdResult,
  type InitTicketGraphResult,
  type LedgerPageResponse,
  type ListTicketHistoryResult,
  type ListTicketsResult,
  type MilestoneEvent,
  type ModelsResponse,
  type QuotaResponse,
  type QuotaSnapshot,
  type QuotaWindow,
  type ShowTicketResult,
  type SyncTicketGraphResult,
  type TicketArchiveStatus,
  type TicketBatchIssue,
  type TicketHistoryError,
  type TicketHistoryGap,
  type ToolCallDetailResponse,
  type ToolCallSection,
  type ToolsPageResponse,
  type TranscriptAttachmentRef,
  type TranscriptEntryIndex,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TranscriptToolCall,
  type TurnsPageResponse,
  type UpdateTicketDepsResult,
  type UpdateTicketStatusResult,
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
  return `  ToolCall ${toSingleSafeLine(tc.toolCallId, "tool")} (turn=${tc.turnId} parent=${tc.parentToolCallId !== undefined ? toSingleSafeLine(tc.parentToolCallId, "root") : "root"} children=${toSingleSafeLine(children, "none")}): name=${toSingleSafeLine(tc.toolName, "tool")} status=${tc.status} completeness=${tc.completeness} durationMs=${tc.durationMs !== undefined ? String(tc.durationMs) : "-"} inputEntry=${tc.inputEntryId ?? "-"} outputEntry=${tc.outputEntryId ?? "-"}`;
}

function formatToolCallSectionLines(
  label: "Input" | "Output",
  section: ToolCallSection,
): string[] {
  const metaParts: string[] = [`state=${section.state}`];
  if (section.entryId !== undefined) {
    metaParts.push(`entryId=${section.entryId}`);
  }
  if (section.sequence !== undefined) {
    metaParts.push(`seq=${String(section.sequence)}`);
  }
  if (section.kind !== undefined) {
    metaParts.push(`kind=${section.kind}`);
  }
  if (section.role !== undefined) {
    metaParts.push(`role=${section.role}`);
  }
  if (section.completeness !== undefined) {
    metaParts.push(`completeness=${section.completeness}`);
  }
  if (section.byteLength !== undefined) {
    metaParts.push(`bytes=${String(section.byteLength)}`);
  }
  if (section.omittedBytes !== undefined) {
    metaParts.push(`omittedBytes=${String(section.omittedBytes)}`);
  }
  if (section.summary !== undefined) {
    metaParts.push(`summary=${toSingleSafeLine(section.summary, "-")}`);
  }
  if (section.attachment !== undefined) {
    metaParts.push(
      `attachment=${section.attachment.attachmentId}(${section.attachment.delivery})`,
    );
  }
  const suffix =
    section.state === "entry_not_found"
      ? " (referenced entry not present in this store)"
      : "";
  const lines: string[] = [`${label}: ${metaParts.join(" ")}${suffix}`];
  if (section.contentText !== undefined) {
    if (section.contentText.length === 0) {
      lines.push(`  ${label}Content: (empty string)`);
    } else {
      for (const line of toSafeTextLines(
        section.contentText,
        "(empty string)",
      )) {
        lines.push(`  ${label}Content: ${line}`);
      }
    }
  }
  if (section.nativePayload !== undefined) {
    for (const line of toSafeTextLines(
      JSON.stringify(section.nativePayload),
      "{}",
    )) {
      lines.push(`  ${label}NativePayload: ${line}`);
    }
  }
  return lines;
}

export function presentLocalToolsText(payload: ToolsPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `Tools: session=${payload.sessionId}${turnLabel} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no tool calls recorded)");
  } else {
    for (const tc of payload.items) {
      lines.push(formatToolCallLine(tc));
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentLocalToolDetailText(payload: ToolCallDetailResponse) {
  const tc = payload.toolCall;
  const children =
    tc.childToolCallIds.length > 0 ? tc.childToolCallIds.join(",") : "none";
  const lines: [string, ...string[]] = [
    `ToolCall ${toSingleSafeLine(tc.toolCallId, "tool")}: session=${payload.sessionId} turn=${payload.turnId} name=${toSingleSafeLine(tc.toolName, "tool")} status=${payload.result.status} completeness=${payload.result.completeness}`,
    `Links: parent=${tc.parentToolCallId !== undefined ? toSingleSafeLine(tc.parentToolCallId, "root") : "root"} children=${toSingleSafeLine(children, "none")} startedAt=${payload.result.startedAt} endedAt=${payload.result.endedAt ?? "-"} durationMs=${payload.result.durationMs !== undefined ? String(payload.result.durationMs) : "-"} hasKnownGap=${String(payload.result.hasKnownGap)} hasTruncation=${String(payload.result.hasTruncation)}`,
  ];
  lines.push(...formatToolCallSectionLines("Input", payload.input));
  lines.push(...formatToolCallSectionLines("Output", payload.output));
  lines.push(
    `TranscriptEntryIds: ${payload.transcriptEntryIds.length > 0 ? payload.transcriptEntryIds.join(",") : "(none)"}`,
  );
  for (const entry of payload.relatedEntries) {
    const omitted =
      entry.omittedBytes !== undefined
        ? ` omittedBytes=${String(entry.omittedBytes)}`
        : "";
    const summaryInfo =
      entry.summary !== undefined
        ? ` summary=${toSingleSafeLine(entry.summary, "-")}`
        : "";
    lines.push(
      `  RelatedEntry [#${String(entry.sequence)}] ${entry.entryId}: kind=${entry.kind} role=${entry.role} bytes=${String(entry.byteLength)} completeness=${entry.completeness}${omitted}${summaryInfo}`,
    );
  }
  return text.lines(lines);
}

export function presentLocalTranscriptText(payload: TranscriptPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `Transcript: session=${payload.sessionId}${turnLabel} count=${String(payload.items.length)}`,
  ];

  if (payload.items.length === 0) {
    lines.push("  (no transcript entries recorded yet)");
  } else {
    for (const entry of payload.items) {
      const kindLabel = classifyThoughtPresentation(
        entry,
        entry.byteLength > 0,
      );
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
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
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
  lines.push(
    payload.attachment?.externalUri !== undefined
      ? toSingleSafeLine(
          `Next: Fetch the referenced resource from '${payload.attachment.externalUri}' directly if accessible, or inspect the parent entry via 'star transcript <id>' and 'star entry <entryId>'.`,
          "Next: Inspect the parent entry via 'star entry <entryId>'.",
        )
      : "Next: Inspect the parent entry via 'star transcript <id>' and 'star entry <entryId>' to check attachment metadata.",
  );
  return text.lines(lines);
}

function formatOptionalTokenCount(value: number | undefined): string {
  return value !== undefined ? String(value) : "unknown";
}

function formatUsageEntryLine(u: UsageLedgerEntry): string {
  const t = u.tokens;
  const tokenPart =
    t !== undefined
      ? `tokens=[in=${formatOptionalTokenCount(t.inputTokens)} cached=${formatOptionalTokenCount(t.cachedInputTokens)} cacheWrite=${formatOptionalTokenCount(t.cacheWriteInputTokens)} out=${formatOptionalTokenCount(t.outputTokens)} reasoning=${formatOptionalTokenCount(t.reasoningOutputTokens)} total=${formatOptionalTokenCount(t.totalTokens)}]`
      : "tokens=unknown";
  const costSummary =
    u.cost !== undefined
      ? `${String(u.cost.rawAmount)} ${toSingleSafeLine(u.cost.currency, "unknown")} (${u.cost.source})`
      : "unknown";
  const stepPart =
    u.nativeStepId !== undefined
      ? ` nativeStep=${toSingleSafeLine(u.nativeStepId, "unknown")}`
      : "";
  const version =
    u.harnessVersion !== undefined
      ? toSingleSafeLine(u.harnessVersion, "unknown")
      : "unknown";
  const provider =
    u.provider !== undefined
      ? toSingleSafeLine(u.provider, "unknown")
      : "unknown";
  const model =
    u.model !== undefined ? toSingleSafeLine(u.model, "unknown") : "unknown";
  return `  Usage ${u.ledgerId} (turn=${u.turnId}): observedAt=${u.observedAt} harness=${u.harness} version=${version} provider=${provider} model=${model}${stepPart} ${tokenPart} incomplete=${u.usageIncomplete !== undefined ? String(u.usageIncomplete) : "unknown"} cost=${costSummary} quotaSnapshot=${u.quotaSnapshotId ?? "none"}`;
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

export function presentLocalLedgerText(payload: LedgerPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `UsageLedger: session=${payload.sessionId}${turnLabel} entries=${String(payload.items.length)} linkedQuotaSnapshots=${String(payload.quotaSnapshots.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no usage ledger entries recorded)");
  } else {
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
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

function formatQuotaWindowLine(win: QuotaWindow): string {
  const parts: string[] = [`  window=${win.windowKey}`, `scope=${win.scope}`];
  if (win.provider !== undefined) {
    parts.push(`provider=${win.provider}`);
  }
  if (win.pool !== undefined) {
    parts.push(`pool=${win.pool}`);
  }
  if (win.windowDurationMins !== undefined) {
    parts.push(`durationMins=${String(win.windowDurationMins)}`);
  }
  if (win.usedPercent !== undefined) {
    parts.push(`used=${String(win.usedPercent)}%`);
  }
  if (win.remainingPercent !== undefined) {
    parts.push(`remaining=${String(win.remainingPercent)}%`);
  }
  if (win.limited !== undefined) {
    parts.push(`limited=${String(win.limited)}`);
  }
  if (win.resetsAt !== undefined) {
    parts.push(`resetsAt=${win.resetsAt}`);
  }
  return parts.join(" ");
}

export function presentModelsText(payload: ModelsResponse) {
  const archiveText =
    payload.archiveMode === "hub"
      ? `hub (${payload.archiveHubUrl ?? "configured"})`
      : payload.archiveConfigError !== undefined
        ? `local-only (${toSingleSafeLine(payload.archiveConfigError, "invalid STAR_HUB_INGEST_URL")})`
        : "local-only (no Hub configured)";
  const lines: [string, ...string[]] = [
    `Node: ${payload.nodeId} | Archive: ${archiveText}`,
    `ObservedCwd: ${payload.observedCwd} observedAt=${payload.observedAt}`,
  ];
  if (payload.nodeReportedCwd !== undefined) {
    lines.push(
      `NodeReportedCwd: ${payload.nodeReportedCwd}${payload.nodeReportedAt !== undefined ? ` observedAt=${payload.nodeReportedAt}` : ""}`,
    );
  }
  for (const h of payload.harnesses) {
    const ver = h.version !== undefined ? ` (${h.version})` : "";
    const msg =
      h.message !== undefined ? ` - ${toSingleSafeLine(h.message, "")}` : "";
    lines.push(`Harness ${h.harness}${ver}: ${h.status}${msg}`);
  }
  if (payload.models.length === 0) {
    lines.push("No enabled models discovered.");
  } else {
    for (const m of payload.models) {
      const efforts =
        m.supportedEfforts.length > 0
          ? m.supportedEfforts.join(",")
          : "harness-default";
      const prov = m.provider !== undefined ? ` provider=${m.provider}` : "";
      lines.push(
        `  ${m.harness}  ${m.model}${prov}  efforts=[${efforts}] enabled=${String(m.enabled)}`,
      );
    }
  }
  return text.lines(lines);
}

function quotaWindowsEqual(
  left: readonly QuotaWindow[] | undefined,
  right: readonly QuotaWindow[] | undefined,
): boolean {
  if (
    left === undefined ||
    right === undefined ||
    left.length !== right.length
  ) {
    return false;
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

export function presentQuotaText(payload: QuotaResponse) {
  const lines: [string, ...string[]] = [
    `Quota: node=${payload.nodeId} observed=${payload.observedAt} refreshed=${String(payload.refreshed)} snapshots=${String(payload.snapshots.length)} states=${String(payload.harnessStates.length)}`,
  ];
  const snapshotsByHarness = new Map<string, QuotaSnapshot[]>();
  for (const snap of payload.snapshots) {
    const group = snapshotsByHarness.get(snap.harness) ?? [];
    group.push(snap);
    snapshotsByHarness.set(snap.harness, group);
  }
  const renderedHarnesses = new Set<string>();

  const appendSnapshotLines = (
    snap: QuotaSnapshot,
    sourceLabel?: string,
  ): void => {
    const errParts: string[] = [];
    if (snap.authError !== undefined) {
      errParts.push(
        `authError=${toSingleSafeLine(snap.authError, snap.authError)}`,
      );
    }
    if (snap.rateLimitError !== undefined) {
      errParts.push(
        `rateLimitError=${toSingleSafeLine(snap.rateLimitError, snap.rateLimitError)}`,
      );
    }
    const errSuffix = errParts.length > 0 ? ` ${errParts.join(" ")}` : "";
    const tag = sourceLabel !== undefined ? ` (${sourceLabel})` : "";
    lines.push(
      `Harness ${snap.harness}: snapshot=${snap.snapshotId} observed=${snap.observedAt}${errSuffix}${tag}`,
    );
    for (const win of snap.windows) {
      lines.push(formatQuotaWindowLine(win));
    }
  };

  for (const st of payload.harnessStates) {
    renderedHarnesses.add(st.harness);
    const matchingSnaps = snapshotsByHarness.get(st.harness) ?? [];
    const latestSnap = matchingSnaps[0];
    const parts = [
      `HarnessState ${st.harness}:`,
      ...(st.lastRefreshOutcome !== undefined
        ? [`outcome=${st.lastRefreshOutcome}`]
        : ["outcome=none"]),
      ...(st.lastRefreshAt !== undefined
        ? [`lastRefreshAt=${st.lastRefreshAt}`]
        : []),
      ...(st.lastRefreshError !== undefined
        ? [
            `refreshError=${toSingleSafeLine(st.lastRefreshError, st.lastRefreshError)}`,
          ]
        : []),
      ...(st.lastValidObservedAt !== undefined
        ? [`lastValidAt=${st.lastValidObservedAt}`]
        : []),
      ...(st.rateLimitError !== undefined
        ? [
            `rateLimitError=${toSingleSafeLine(st.rateLimitError, st.rateLimitError)}`,
          ]
        : []),
      ...(st.authError !== undefined
        ? [`authError=${toSingleSafeLine(st.authError, st.authError)}`]
        : []),
    ];
    lines.push(parts.join(" "));

    if (st.lastRefreshOutcome === "probe_failed") {
      const reason =
        st.lastRefreshError ??
        st.rateLimitError ??
        st.authError ??
        "refresh probe failed";
      const hasHistorical =
        (st.lastValidWindows?.length ?? 0) > 0 ||
        matchingSnaps.some((snap) => snap.windows.length > 0);
      const collectedAt =
        st.lastValidObservedAt ?? latestSnap?.observedAt ?? "unknown";
      const sourceRef =
        latestSnap !== undefined && latestSnap.windows.length > 0
          ? ` snapshot=${latestSnap.snapshotId}`
          : "";
      lines.push(
        `  WARNING: probe_failed for ${st.harness} (${toSingleSafeLine(reason, reason)}); ${hasHistorical ? `falling back to historical valid windows (collectedAt=${collectedAt}${sourceRef})` : "no historical valid windows available"}.`,
      );
    }

    const validMatchedBySnapshot =
      st.lastValidWindows !== undefined &&
      matchingSnaps.some((snap) =>
        quotaWindowsEqual(snap.windows, st.lastValidWindows),
      );

    for (const snap of matchingSnaps) {
      const isFallbackSource =
        st.lastRefreshOutcome === "probe_failed" &&
        snap.windows.length > 0 &&
        quotaWindowsEqual(snap.windows, st.lastValidWindows);
      appendSnapshotLines(
        snap,
        isFallbackSource ? "historical fallback source" : undefined,
      );
    }

    if (
      st.lastValidWindows !== undefined &&
      st.lastValidWindows.length > 0 &&
      !validMatchedBySnapshot
    ) {
      lines.push(
        `  HistoricalValidWindows (${st.harness}, collectedAt=${st.lastValidObservedAt ?? "unknown"}):`,
      );
      for (const win of st.lastValidWindows) {
        lines.push(formatQuotaWindowLine(win));
      }
    }
  }

  for (const snap of payload.snapshots) {
    if (!renderedHarnesses.has(snap.harness)) {
      appendSnapshotLines(snap);
    }
  }
  return text.lines(lines);
}

export function presentDoctorText(payload: DoctorResponse) {
  const { ok, diagnostics } = payload;
  const nodeLabel =
    payload.node?.nodeId ?? diagnostics?.nodeId ?? "uninitialized";
  const isDaemonRunning = payload.daemonRunning ?? diagnostics !== undefined;
  const livePid = isDaemonRunning
    ? (payload.node?.pid ?? diagnostics?.pid)
    : undefined;
  const pidPart = livePid !== undefined ? ` pid=${String(livePid)}` : "";
  const daemonRunningLabel = String(isDaemonRunning);
  const overallLabel = payload.overallStatus ?? (ok ? "ready" : "unhealthy");
  const snapshotStatusLabel = payload.snapshotStatus ?? "live";
  const lines: [string, ...string[]] = [
    `Doctor: overallStatus=${overallLabel} ok=${String(ok)} daemonRunning=${daemonRunningLabel} snapshotStatus=${snapshotStatusLabel} node=${nodeLabel}${pidPart} tracing=${String(diagnostics?.tracingEnabled ?? false)}`,
  ];
  const observationParts: string[] = [];
  if (payload.snapshotAvailable === false) {
    observationParts.push("snapshotAvailable=false");
  }
  if (payload.observedCwd !== undefined) {
    observationParts.push(`observedCwd=${payload.observedCwd}`);
  }
  if (payload.observedAt !== undefined) {
    observationParts.push(`observedAt=${payload.observedAt}`);
  }
  if (
    payload.nodeReportedCwd !== undefined &&
    payload.nodeReportedCwd !== payload.observedCwd
  ) {
    observationParts.push(`nodeReportedCwd=${payload.nodeReportedCwd}`);
  }
  if (observationParts.length > 0) {
    lines.push(`Observation: ${observationParts.join(" ")}`);
  }
  if (payload.snapshotMessage !== undefined) {
    lines.push(
      `SnapshotNote: ${toSingleSafeLine(payload.snapshotMessage, payload.snapshotMessage)}`,
    );
  } else if (overallLabel === "unknown") {
    lines.push(
      "SnapshotNote: Harnesses have not been probed for this directory yet; run 'star doctor' to probe harnesses or 'star models' to refresh the model catalog.",
    );
  }
  if (payload.harnessesSummary !== undefined) {
    const hs = payload.harnessesSummary;
    lines.push(
      `HarnessesSummary: probeTriggered=${String(hs.probeTriggered)} ready=${String(hs.readyCount)}/${String(hs.totalCount)} unavailable=${String(hs.unavailableCount)} canDispatch=${String(hs.canDispatch)}`,
    );
  }
  if (isDaemonRunning && diagnostics !== undefined) {
    const timings = Object.entries(diagnostics.phaseTimingsMs)
      .map(([k, v]) => `${k}=${String(v)}ms`)
      .join(" ");
    lines.push(
      `WorkerPool: hits=${String(diagnostics.workerPool.hits)} misses=${String(diagnostics.workerPool.misses)} evictions=${String(diagnostics.workerPool.evictions)} managed=${String(diagnostics.workerPool.managedProcesses.length)}`,
    );
    lines.push(`PhaseTimings: ${timings || "none"}`);
    const diskAvail =
      diagnostics.storage.availableDiskBytes !== undefined
        ? ` availableDiskBytes=${String(diagnostics.storage.availableDiskBytes)}`
        : "";
    lines.push(
      `Storage: dbBytes=${String(diagnostics.storage.dbBytes)} blobBytes=${String(diagnostics.storage.blobBytes)}${diskAvail} capacityBlocked=${String(diagnostics.storage.capacityBlocked)} gaps=${String(diagnostics.transcriptGapsCount)}`,
    );
  } else {
    if (diagnostics !== undefined) {
      lines.push(
        `PersistedSnapshot (historical, daemon stopped): snapshotObservedAt=${diagnostics.observedAt} recordedGaps=${String(diagnostics.transcriptGapsCount)}`,
      );
      lines.push(
        `PersistedWorkerPool (historical, daemon stopped): hits=${String(diagnostics.workerPool.hits)} misses=${String(diagnostics.workerPool.misses)} evictions=${String(diagnostics.workerPool.evictions)} recordedManaged=${String(diagnostics.workerPool.managedProcesses.length)}`,
      );
    }
    if (payload.storageCheck !== undefined) {
      const sc = payload.storageCheck;
      lines.push(
        `Storage: dbExists=${String(sc.dbExists)} dbBytes=${String(sc.dbBytes)} blobBytes=${String(sc.blobBytes)} capacityBlocked=${String(sc.capacityBlocked)}`,
      );
    } else if (diagnostics !== undefined) {
      const diskAvail =
        diagnostics.storage.availableDiskBytes !== undefined
          ? ` availableDiskBytes=${String(diagnostics.storage.availableDiskBytes)}`
          : "";
      lines.push(
        `PersistedStorage (historical, daemon stopped): dbBytes=${String(diagnostics.storage.dbBytes)} blobBytes=${String(diagnostics.storage.blobBytes)}${diskAvail} capacityBlocked=${String(diagnostics.storage.capacityBlocked)} gaps=${String(diagnostics.transcriptGapsCount)}`,
      );
    }
  }
  if (payload.storageCheck !== undefined) {
    const sc = payload.storageCheck;
    lines.push(
      `Worktrees: dir=${sc.worktreesDir} ownership=${sc.worktreeOwnershipStatus}${sc.worktreeOwnershipError !== undefined ? ` error=${toSingleSafeLine(sc.worktreeOwnershipError, sc.worktreeOwnershipError)}` : ""}`,
    );
    if (sc.configPermissionsTooBroad || sc.identityPermissionsTooBroad) {
      lines.push(
        `Permissions: configTooBroad=${String(sc.configPermissionsTooBroad)}${sc.configPermissionsMode !== undefined ? ` configMode=${sc.configPermissionsMode}` : ""} identityTooBroad=${String(sc.identityPermissionsTooBroad)}${sc.identityPermissionsMode !== undefined ? ` identityMode=${sc.identityPermissionsMode}` : ""}`,
      );
    } else {
      lines.push(
        `Permissions: ok (config=${sc.configPermissionsMode ?? "-"}, identity=${sc.identityPermissionsMode ?? "-"})`,
      );
    }
    for (const warning of sc.warnings) {
      lines.push(`Warning: ${toSingleSafeLine(warning, warning)}`);
    }
  }
  if (payload.configReport !== undefined) {
    const cr = payload.configReport;
    lines.push(
      `ConfigPersisted: state=${cr.persisted.state} mode=${cr.persisted.archiveMode}${cr.persisted.hubUrl !== undefined ? ` hub=${cr.persisted.hubUrl}` : ""} paused=${String(cr.persisted.paused ?? false)}${cr.persisted.error !== undefined ? ` error=${toSingleSafeLine(cr.persisted.error, cr.persisted.error)}` : ""}`,
    );
    lines.push(
      `ConfigCallerEnv: mode=${cr.callerEnv.archiveMode}${cr.callerEnv.hubUrl !== undefined ? ` hub=${cr.callerEnv.hubUrl}` : ""} hasIngestToken=${String(cr.callerEnv.hasIngestToken)} differsFromEffective=${String(cr.callerEnv.differsFromEffective)}${cr.callerEnv.diffReasons.length > 0 ? ` reasons=${toSingleSafeLine(cr.callerEnv.diffReasons.join("; "), "")}` : ""}`,
    );
    lines.push(
      `ConfigEffective: source=${cr.effective.source} mode=${cr.effective.archiveMode}${cr.effective.archiveHubUrl !== undefined ? ` hub=${cr.effective.archiveHubUrl}` : ""} paused=${String(cr.effective.paused ?? false)} pendingChanges=${String(cr.hasPendingConfigChanges)}`,
    );
  }
  const outboxPaused =
    diagnostics?.outbox.paused ?? payload.archiveSummary?.paused ?? false;
  if (diagnostics !== undefined) {
    const outboxHub =
      diagnostics.outbox.configuredHubUrl !== undefined
        ? ` hub=${diagnostics.outbox.configuredHubUrl}`
        : " hub=local_only";
    const outboxSynced =
      diagnostics.outbox.lastSyncAt !== undefined
        ? ` lastSyncAt=${diagnostics.outbox.lastSyncAt}`
        : "";
    const outboxErr =
      diagnostics.outbox.lastSyncError !== undefined
        ? ` lastSyncError=${toSingleSafeLine(diagnostics.outbox.lastSyncError, diagnostics.outbox.lastSyncError)}`
        : "";
    const outboxPrefix = isDaemonRunning
      ? "Outbox:"
      : "Outbox (persisted snapshot):";
    lines.push(
      `${outboxPrefix}${outboxHub} paused=${String(outboxPaused)} pendingCount=${String(diagnostics.outbox.pendingCount)} pendingBytes=${String(diagnostics.outbox.pendingBytes)} ackedCount=${String(diagnostics.outbox.ackedCount)}${outboxSynced}${outboxErr}`,
    );
  } else {
    const hubLabel = payload.archiveSummary?.hubUrl ?? "local_only";
    lines.push(
      `Outbox: hub=${hubLabel} paused=${String(outboxPaused)} pendingCount=0`,
    );
  }
  const sync = payload.archiveSummary?.sync ?? diagnostics?.outbox.sync;
  if (sync !== undefined) {
    const factAckPart =
      sync.lastFactAckAt !== undefined
        ? ` lastFactAckAt=${sync.lastFactAckAt}`
        : "";
    const heartbeatPart =
      sync.lastHeartbeatAt !== undefined
        ? ` lastHeartbeatAt=${sync.lastHeartbeatAt}`
        : "";
    const hubErrPart =
      sync.lastSyncError !== undefined
        ? ` lastSyncError=${toSingleSafeLine(sync.lastSyncError, sync.lastSyncError)}`
        : "";
    lines.push(
      `OutboxSync: url=${sync.hubUrl} auth=${sync.authState} pendingCount=${String(sync.pendingCount)} pendingBytes=${String(sync.pendingBytes)} ackedCount=${String(sync.ackedCount)}${factAckPart}${heartbeatPart}${hubErrPart}`,
    );
  }
  if (sync !== undefined && payload.archiveSummary?.scopeNote !== undefined) {
    lines.push(
      `ArchiveScope: ${toSingleSafeLine(payload.archiveSummary.scopeNote, payload.archiveSummary.scopeNote)}`,
    );
  }
  if (isDaemonRunning) {
    for (const proc of diagnostics?.workerPool.managedProcesses ?? []) {
      lines.push(
        `WorkerProcess: harness=${proc.harness} pid=${String(proc.pid)} activeSessions=${String(proc.activeSessions)}${proc.idleSince !== undefined ? ` idleSince=${proc.idleSince}` : ""}`,
      );
    }
  }
  const harnesses =
    payload.harnessesSummary?.harnesses ?? diagnostics?.harnesses ?? [];
  for (const h of harnesses) {
    const ver = h.version !== undefined ? ` (${h.version})` : "";
    const msg =
      h.message !== undefined
        ? ` - ${toSingleSafeLine(h.message, h.message)}`
        : "";
    lines.push(`Harness ${h.harness}${ver}: ${h.status}${msg}`);
  }
  return text.lines(lines);
}

export function presentMilestoneLine(event: MilestoneEvent) {
  return text.line(
    toSingleSafeLine(
      `[seq=${String(event.sequence)}] ${event.observedAt} ${event.kind}: ${event.summary}`,
      `[seq=${String(event.sequence)}] ${event.kind}`,
    ),
  );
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

/** Formats a paginated turn summary list without prompt/result bodies. */
export function presentLocalTurnsText(payload: TurnsPageResponse) {
  const lines: [string, ...string[]] = [
    `Turns: session=${payload.sessionId} count=${String(payload.items.length)}${payload.archiveSync !== undefined ? ` archiveSync=${payload.archiveSync.state}(pending=${String(payload.archiveSync.pendingCount)})` : ""}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No turns recorded for this session.");
  } else {
    for (const t of payload.items) {
      const parts: string[] = [
        `#${String(t.turnSeq)} ${t.turnId}`,
        `status=${t.status}`,
        `startedAt=${t.startedAt}`,
        `endedAt=${t.endedAt ?? "-"}`,
        `gap=${String(t.hasTranscriptGap)}`,
        `prompt=${t.hasPromptText ? "yes" : "no"}`,
        `result=${t.hasResultText ? "yes" : "no"}`,
      ];
      if (t.dispatchOrigin !== undefined) {
        const originLabel =
          t.dispatchOrigin.turnId !== undefined
            ? `${t.dispatchOrigin.sessionId}/${t.dispatchOrigin.turnId}`
            : t.dispatchOrigin.sessionId;
        parts.push(`origin=${originLabel}`);
      }
      if (t.targetDivergence !== undefined) {
        const obs = t.targetDivergence.observed;
        const obsParts = [
          ...(obs.model !== undefined ? [`model=${obs.model}`] : []),
          ...(obs.effort !== undefined ? [`effort=${obs.effort}`] : []),
        ];
        const divDetail = `${t.targetDivergence.reason ?? "target_diverged"}:${obsParts.join(",") || "observed"}`;
        parts.push(
          `divergence=${toSingleSafeLine(divDetail, "target_diverged")}`,
        );
      }
      if (t.error !== undefined) {
        parts.push(
          `error=${t.error.code}:${toSingleSafeLine(t.error.message, t.error.code)}`,
        );
      }
      lines.push(parts.join("  "));
      lines.push(
        `  ReplyDelivery: ${t.replyDeliveryStatus}${t.replyDeliveryDetail !== undefined ? ` - ${toSingleSafeLine(t.replyDeliveryDetail, t.replyDeliveryDetail)}` : ""}`,
      );
      if (t.observationGaps !== undefined && t.observationGaps.length > 0) {
        lines.push(
          `  ObservationGaps: ${t.observationGaps.map((g) => `${g.scope}:${g.code}(${toSingleSafeLine(g.message, g.code)}${g.omittedBytes !== undefined ? `, omittedBytes=${String(g.omittedBytes)}` : ""})`).join("; ")}`,
        );
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

function appendTicketArchiveStatusLine(
  lines: string[],
  archiveStatus: TicketArchiveStatus | undefined,
  includeQueued: boolean,
): void {
  if (archiveStatus === undefined) {
    return;
  }
  if (includeQueued && archiveStatus.state === "queued") {
    const target = archiveStatus.archiveHubUrl ?? "-";
    const factPart =
      archiveStatus.factId !== undefined
        ? ` factId=${archiveStatus.factId}`
        : "";
    lines.push(
      `Archive: queued target=${toSingleSafeLine(target, "-")}${factPart}`,
    );
  } else if (archiveStatus.state === "failed") {
    const target = archiveStatus.archiveHubUrl ?? "-";
    const errPart =
      archiveStatus.error !== undefined
        ? ` ${toSingleSafeLine(archiveStatus.error, "-")}`
        : "";
    lines.push(
      `Archive: failed target=${toSingleSafeLine(target, "-")}${errPart}`,
    );
  }
}

function appendTicketHistoryStatusLines(
  lines: string[],
  historyRecorded: boolean,
  historyGap?: TicketHistoryGap,
  archiveStatus?: TicketArchiveStatus,
  archiveNotice?: ArchiveNotice,
): void {
  if (!historyRecorded || historyGap !== undefined) {
    lines.push(`HistoryRecorded: ${String(historyRecorded)}`);
  }
  if (historyGap !== undefined) {
    lines.push(
      `HistoryGap: [${toSingleSafeLine(historyGap.code, "HISTORY_GAP")}] ${toSingleSafeLine(historyGap.message, "-")}`,
    );
  }
  if (archiveNotice !== undefined) {
    lines.push(
      `ArchiveNotice: [${archiveNotice.code}] queued=${String(archiveNotice.queued)} ${toSingleSafeLine(archiveNotice.message, "-")}`,
    );
  }
  appendTicketArchiveStatusLine(lines, archiveStatus, true);
}

// Keep routine Hub queueing silent on successful status/deps text output so
// exceptions (history gaps, enqueue failures, conflicts) stand out immediately.
// When a local history gap occurs, still surface a queued archive line so
// callers can distinguish a local history gap from an archive enqueue failure.
function appendTicketExceptionLines(
  lines: string[],
  historyRecorded: boolean,
  historyGap?: TicketHistoryGap,
  archiveStatus?: TicketArchiveStatus,
  archiveNotice?: ArchiveNotice,
): void {
  const hasHistoryException = !historyRecorded || historyGap !== undefined;
  if (hasHistoryException) {
    lines.push(`HistoryRecorded: ${String(historyRecorded)}`);
  }
  if (historyGap !== undefined) {
    lines.push(
      `HistoryGap: [${toSingleSafeLine(historyGap.code, "HISTORY_GAP")}] ${toSingleSafeLine(historyGap.message, "-")}`,
    );
  }
  if (hasHistoryException) {
    appendTicketArchiveStatusLine(lines, archiveStatus, true);
  }
  if (archiveNotice !== undefined) {
    lines.push(
      `ArchiveNotice: [${archiveNotice.code}] queued=${String(archiveNotice.queued)} ${toSingleSafeLine(archiveNotice.message, "-")}`,
    );
  }
  if (!hasHistoryException) {
    appendTicketArchiveStatusLine(lines, archiveStatus, false);
  }
}

function formatTicketStatusItemSummary(item: {
  readonly fileState: string;
  readonly beforeStatus?: string | undefined;
  readonly afterStatus?: string | undefined;
}): string | undefined {
  if (item.beforeStatus === undefined && item.afterStatus === undefined) {
    return undefined;
  }
  const before = toSingleSafeLine(item.beforeStatus ?? "-", "-");
  const after = toSingleSafeLine(item.afterStatus ?? "-", "-");
  if (item.fileState === "unchanged") {
    return `${toSingleSafeLine(item.afterStatus ?? item.beforeStatus ?? "-", "-")} (unchanged)`;
  }
  if (item.fileState === "not_attempted") {
    return `${before} (not_attempted)`;
  }
  return `${before} -> ${after}`;
}

export function presentTicketsInitText(payload: InitTicketGraphResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
    `TicketsDir: ${toSingleSafeLine(payload.ticketsDir, "issues")}`,
    `CompletedStatuses: ${payload.completedStatuses.map((status) => toSingleSafeLine(status, "-")).join(", ")}`,
  ];
  appendTicketHistoryStatusLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function presentTicketsCreateText(payload: CreateTicketResult) {
  const blocked =
    payload.ticket.blockedBy.length > 0
      ? payload.ticket.blockedBy.join(", ")
      : "none";
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `Ticket: ${payload.ticket.id} status=${toSingleSafeLine(payload.ticket.status, "-")} completed=${String(payload.ticket.completed)}`,
    `BlockedBy: ${toSingleSafeLine(blocked, "none")}`,
    `File: ${toSingleSafeLine(payload.ticket.filePath, "-")}`,
  ];
  appendTicketHistoryStatusLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function presentTicketsBatchText(payload: BatchCreateTicketsResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId} count=${String(payload.items.length)}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
  ];
  const refEntries = Object.entries(payload.refToTicketId);
  if (refEntries.length > 0) {
    lines.push(
      `RefToTicketId: ${refEntries.map(([ref, id]) => `${toSingleSafeLine(ref, "-")}=${id}`).join(", ")}`,
    );
  }
  for (const item of payload.items) {
    const refPart =
      item.ref !== undefined ? `  ref=${toSingleSafeLine(item.ref, "-")}` : "";
    const filePart =
      item.filePath !== undefined
        ? `  file=${toSingleSafeLine(item.filePath, "-")}`
        : "";
    const gapPart =
      item.historyGap !== undefined
        ? `  historyGap=[${toSingleSafeLine(item.historyGap.code, "HISTORY_GAP")}]`
        : "";
    lines.push(
      `  ${item.ticketId}${refPart}  fileState=${item.fileState}  historyState=${item.historyState}${gapPart}${filePart}`,
    );
  }
  appendTicketHistoryStatusLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function formatTicketFailureText(
  headline: string,
  payload: {
    readonly historyRecorded?: boolean | undefined;
    readonly historyGap?: TicketHistoryGap | undefined;
    readonly archiveStatus?: TicketArchiveStatus | undefined;
    readonly archiveNotice?: ArchiveNotice | undefined;
    readonly refToTicketId?: Readonly<Record<string, string>> | undefined;
    readonly issues?: readonly TicketBatchIssue[] | undefined;
    readonly items?:
      | ReadonlyArray<{
          readonly ref?: string | undefined;
          readonly ticketId: string;
          readonly filePath?: string | undefined;
          readonly beforeStatus?: string | undefined;
          readonly afterStatus?: string | undefined;
          readonly fileState: string;
          readonly historyState: string;
          readonly error?: TicketHistoryError | undefined;
          readonly historyGap?: TicketHistoryGap | undefined;
        }>
      | undefined;
  },
) {
  const lines: [string, ...string[]] = [headline];
  if (payload.refToTicketId !== undefined) {
    const refEntries = Object.entries(payload.refToTicketId);
    if (refEntries.length > 0) {
      lines.push(
        `RefToTicketId: ${refEntries.map(([ref, id]) => `${toSingleSafeLine(ref, "-")}=${id}`).join(", ")}`,
      );
    }
  }
  if (payload.historyRecorded === false || payload.historyGap !== undefined) {
    lines.push(`HistoryRecorded: ${String(payload.historyRecorded ?? false)}`);
  }
  if (payload.historyGap !== undefined) {
    lines.push(
      `HistoryGap: [${toSingleSafeLine(payload.historyGap.code, "HISTORY_GAP")}] ${toSingleSafeLine(payload.historyGap.message, "-")}`,
    );
  }
  if (payload.archiveNotice !== undefined) {
    lines.push(
      `ArchiveNotice: [${payload.archiveNotice.code}] queued=${String(payload.archiveNotice.queued)} ${toSingleSafeLine(payload.archiveNotice.message, "-")}`,
    );
  }
  appendTicketArchiveStatusLine(lines, payload.archiveStatus, true);
  if (payload.issues !== undefined) {
    for (const issue of payload.issues) {
      const locParts: string[] = [];
      if (issue.index !== undefined) {
        locParts.push(`index=${String(issue.index)}`);
      }
      if (issue.ref !== undefined) {
        locParts.push(`ref=${toSingleSafeLine(issue.ref, "-")}`);
      }
      if (issue.ticketId !== undefined) {
        locParts.push(`ticket=${toSingleSafeLine(issue.ticketId, "-")}`);
      }
      if (issue.field !== undefined) {
        locParts.push(`field=${toSingleSafeLine(issue.field, "-")}`);
      }
      if (issue.cyclePath !== undefined && issue.cyclePath.length > 0) {
        locParts.push(
          `cycle=${toSingleSafeLine(issue.cyclePath.join(" -> "), "-")}`,
        );
      }
      if (issue.filePath !== undefined) {
        locParts.push(`file=${toSingleSafeLine(issue.filePath, "-")}`);
      }
      const loc = locParts.length > 0 ? ` (${locParts.join(" ")})` : "";
      lines.push(
        `  [${issue.code}]${loc} ${toSingleSafeLine(issue.message, "-")}`,
      );
    }
  }
  if (payload.items !== undefined) {
    for (const item of payload.items) {
      const refPart =
        item.ref !== undefined
          ? `  ref=${toSingleSafeLine(item.ref, "-")}`
          : "";
      const statusSummary = formatTicketStatusItemSummary(item);
      const statusPart =
        statusSummary !== undefined ? `  ${statusSummary}` : "";
      const errPart =
        item.error !== undefined
          ? `  error=[${toSingleSafeLine(item.error.code, "ERROR")}]`
          : "";
      const gapPart =
        item.historyGap !== undefined
          ? `  historyGap=[${toSingleSafeLine(item.historyGap.code, "HISTORY_GAP")}]`
          : "";
      const filePart =
        item.filePath !== undefined
          ? `  file=${toSingleSafeLine(item.filePath, "-")}`
          : "";
      lines.push(
        `  ${item.ticketId}${refPart}${statusPart}  fileState=${item.fileState}  historyState=${item.historyState}${errPart}${gapPart}${filePart}`,
      );
    }
  }
  return lines.length === 1 ? text.line(headline) : text.lines(lines);
}

export function presentTicketsCheckText(payload: CheckTicketGraphResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId} ok=${String(payload.ok)} tickets=${String(payload.ticketCount)} issues=${String(payload.issues.length)}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
  ];
  if (payload.issues.length === 0) {
    lines.push("  No issues found.");
  } else {
    for (const issue of payload.issues) {
      const locParts: string[] = [];
      if (issue.ticketId !== undefined) {
        locParts.push(`ticket=${toSingleSafeLine(issue.ticketId, "-")}`);
      }
      if (issue.field !== undefined) {
        locParts.push(`field=${toSingleSafeLine(issue.field, "-")}`);
      }
      if (issue.cyclePath !== undefined && issue.cyclePath.length > 0) {
        locParts.push(
          `cycle=${toSingleSafeLine(issue.cyclePath.join(" -> "), "-")}`,
        );
      }
      if (issue.filePath !== undefined) {
        locParts.push(`file=${toSingleSafeLine(issue.filePath, "-")}`);
      }
      const loc = locParts.length > 0 ? ` (${locParts.join(" ")})` : "";
      lines.push(
        `  [${issue.code}]${loc} ${toSingleSafeLine(issue.message, "-")}`,
      );
    }
  }
  return text.lines(lines);
}

export function presentTicketsShowText(payload: ShowTicketResult) {
  const blocked =
    payload.ticket.blockedBy.length > 0
      ? payload.ticket.blockedBy.join(", ")
      : "none";
  const unfinished =
    payload.ticket.unfinishedDirectPrerequisites.length > 0
      ? payload.ticket.unfinishedDirectPrerequisites.join(", ")
      : "none";
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `Ticket: ${payload.ticket.id} status=${toSingleSafeLine(payload.ticket.status, "-")} completed=${String(payload.ticket.completed)}`,
    `BlockedBy: ${toSingleSafeLine(blocked, "none")}`,
    `UnfinishedDirectPrerequisites: ${toSingleSafeLine(unfinished, "none")}`,
    `File: ${toSingleSafeLine(payload.ticket.filePath, "-")}`,
  ];
  if (payload.ticket.title !== undefined) {
    lines.push(`Title: ${toSingleSafeLine(payload.ticket.title, "-")}`);
  }
  if (payload.ticket.body.length > 0) {
    lines.push("");
    lines.push(...toSafeTextLines(payload.ticket.body, ""));
  }
  return text.lines(lines);
}

export function presentTicketsListText(payload: ListTicketsResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId} count=${String(payload.items.length)}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
    `CompletedStatuses: ${payload.completedStatuses.map((status) => toSingleSafeLine(status, "-")).join(", ")}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No tickets found.");
  } else {
    for (const item of payload.items) {
      const blocked =
        item.blockedBy.length > 0 ? item.blockedBy.join(",") : "none";
      const unfinished =
        item.unfinishedDirectPrerequisites.length > 0
          ? item.unfinishedDirectPrerequisites.join(",")
          : "none";
      const titlePart =
        item.title !== undefined
          ? `  title=${toSingleSafeLine(item.title, "-")}`
          : "";
      lines.push(
        `  ${item.id}  status=${toSingleSafeLine(item.status, "-")}  completed=${String(item.completed)}  blockedBy=${toSingleSafeLine(blocked, "none")}  unfinishedDirectPrerequisites=${toSingleSafeLine(unfinished, "none")}${titlePart}  file=${toSingleSafeLine(item.filePath, "-")}`,
      );
    }
  }
  return text.lines(lines);
}

export function presentTicketsStatusText(payload: UpdateTicketStatusResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
  ];
  for (const item of payload.items) {
    const statusSummary =
      formatTicketStatusItemSummary(item) ??
      toSingleSafeLine(item.afterStatus, "-");
    if (item.fileState === "written" || item.fileState === "unchanged") {
      lines.push(`  ${item.ticketId}  ${statusSummary}`);
      continue;
    }
    const errSuffix =
      item.error !== undefined
        ? `  error=[${toSingleSafeLine(item.error.code, "ERROR")}]`
        : "";
    const gapSuffix =
      item.historyGap !== undefined
        ? `  historyGap=[${toSingleSafeLine(item.historyGap.code, "HISTORY_GAP")}]`
        : "";
    lines.push(
      `  ${item.ticketId}  ${statusSummary}  fileState=${item.fileState}  historyState=${item.historyState}${errSuffix}${gapSuffix}`,
    );
  }
  appendTicketExceptionLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function presentTicketsDepsText(payload: UpdateTicketDepsResult) {
  const before =
    payload.beforeBlockedBy.length > 0
      ? payload.beforeBlockedBy.join(", ")
      : "none";
  const after =
    payload.afterBlockedBy.length > 0
      ? payload.afterBlockedBy.join(", ")
      : "none";
  const changeSummary =
    payload.fileState === "unchanged"
      ? `${toSingleSafeLine(after, "none")} (unchanged)`
      : `${toSingleSafeLine(before, "none")} -> ${toSingleSafeLine(after, "none")}`;
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `  ${payload.ticketId}  blocked_by: ${changeSummary}`,
  ];
  appendTicketExceptionLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function presentTicketsHistoryText(payload: ListTicketHistoryResult) {
  const scopeParts: string[] = [];
  if (payload.ticketGraphId !== undefined) {
    scopeParts.push(`graph=${payload.ticketGraphId}`);
  }
  if (payload.turnId !== undefined) {
    scopeParts.push(`turn=${toSingleSafeLine(payload.turnId, "-")}`);
  }
  if (payload.copyRoot !== undefined) {
    scopeParts.push(`replica=${toSingleSafeLine(payload.copyRoot, "-")}`);
  }
  if (payload.ticketId !== undefined) {
    scopeParts.push(`ticket=${toSingleSafeLine(payload.ticketId, "-")}`);
  }
  scopeParts.push(`count=${String(payload.items.length)}`);
  const lines: [string, ...string[]] = [
    `TicketHistory: ${scopeParts.join(" ")}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No history observations found.");
  } else {
    for (const obs of payload.items) {
      lines.push(
        `  ${obs.observationId}  ${obs.observedAt}  op=${obs.operation}  result=${obs.resultStatus}  completeness=${obs.completeness}  archive=${obs.archiveMode}`,
      );
      lines.push(
        `    CopyRoot: ${toSingleSafeLine(obs.copyRoot, "-")}  Config: ${toSingleSafeLine(obs.configPath, "-")}`,
      );
      if (obs.originSessionId !== undefined || obs.originTurnId !== undefined) {
        const originParts: string[] = [];
        if (obs.originSessionId !== undefined) {
          originParts.push(
            `session=${toSingleSafeLine(obs.originSessionId, "-")}`,
          );
        }
        if (obs.originTurnId !== undefined) {
          originParts.push(`turn=${toSingleSafeLine(obs.originTurnId, "-")}`);
        }
        lines.push(`    Origin: ${originParts.join(" ")}`);
      }
      if (obs.details?.previousTicketGraphId !== undefined) {
        lines.push(
          `    PreviousTicketGraph: ${obs.details.previousTicketGraphId}`,
        );
      }
      if (obs.details?.manifestTicketIds !== undefined) {
        const manifestText =
          obs.details.manifestTicketIds.length > 0
            ? obs.details.manifestTicketIds.join(", ")
            : "empty";
        lines.push(`    Manifest: ${toSingleSafeLine(manifestText, "empty")}`);
      }
      if (obs.gaps !== undefined && obs.gaps.length > 0) {
        for (const gap of obs.gaps) {
          const locationParts: string[] = [];
          if (gap.ticketId !== undefined) {
            locationParts.push(`ticket=${toSingleSafeLine(gap.ticketId, "-")}`);
          }
          if (gap.filePath !== undefined) {
            locationParts.push(`file=${toSingleSafeLine(gap.filePath, "-")}`);
          }
          const loc =
            locationParts.length > 0 ? ` (${locationParts.join(" ")})` : "";
          lines.push(
            `    Gap: [${toSingleSafeLine(gap.code, "GAP")}]${loc} ${toSingleSafeLine(gap.message, "-")}`,
          );
        }
      }
      if (obs.details?.error !== undefined) {
        lines.push(
          `    Error: [${toSingleSafeLine(obs.details.error.code, "ERROR")}] ${toSingleSafeLine(obs.details.error.message, "-")}`,
        );
      }
      for (const item of obs.items) {
        const changes: string[] = [];
        if (item.statusBefore !== undefined || item.statusAfter !== undefined) {
          changes.push(
            `status=${toSingleSafeLine(item.statusBefore ?? "none", "none")} -> ${toSingleSafeLine(item.statusAfter ?? "none", "none")}`,
          );
        }
        if (
          item.blockedByBefore !== undefined ||
          item.blockedByAfter !== undefined
        ) {
          const before =
            item.blockedByBefore !== undefined &&
            item.blockedByBefore.length > 0
              ? item.blockedByBefore.join(",")
              : "none";
          const after =
            item.blockedByAfter !== undefined && item.blockedByAfter.length > 0
              ? item.blockedByAfter.join(",")
              : "none";
          changes.push(
            `blockedBy=${toSingleSafeLine(before, "none")} -> ${toSingleSafeLine(after, "none")}`,
          );
        }
        const changeText = changes.length > 0 ? `  ${changes.join("  ")}` : "";
        lines.push(
          `    - ${item.ticketId}  fileState=${item.fileState}  historyState=${item.historyState}${changeText}`,
        );
        if (item.error !== undefined) {
          lines.push(
            `      Error: [${toSingleSafeLine(item.error.code, "ERROR")}] ${toSingleSafeLine(item.error.message, "-")}`,
          );
        }
        if (item.content !== undefined && item.content.length > 0) {
          lines.push("      ---");
          for (const contentLine of toSafeTextLines(item.content, "")) {
            lines.push(`      ${contentLine}`);
          }
        }
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTicketsForkIdText(payload: ForkTicketGraphIdResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `PreviousTicketGraph: ${payload.previousTicketGraphId}`,
    `CopyRoot: ${toSingleSafeLine(payload.copyRoot, "-")}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
    `ObservedAt: ${payload.observedAt}`,
  ];
  if (payload.observationId !== undefined) {
    lines.push(`Observation: ${payload.observationId}`);
  }
  appendTicketHistoryStatusLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}

export function presentTicketsSyncText(payload: SyncTicketGraphResult) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId}`,
    `CopyRoot: ${toSingleSafeLine(payload.copyRoot, "-")}`,
    `Config: ${toSingleSafeLine(payload.configPath, "star-tickets.json")}`,
    `ObservedAt: ${payload.observedAt}`,
    `Completeness: ${payload.completeness} (complete=${String(payload.complete)})`,
  ];
  if (payload.observationId !== undefined) {
    lines.push(`Observation: ${payload.observationId}`);
  }
  if (payload.manifestTicketIds !== undefined) {
    const manifestText =
      payload.manifestTicketIds.length > 0
        ? payload.manifestTicketIds.join(", ")
        : "empty";
    lines.push(`Manifest: ${toSingleSafeLine(manifestText, "empty")}`);
  }
  if (payload.ticketIds.length > 0) {
    lines.push(
      `ObservedTickets: ${toSingleSafeLine(payload.ticketIds.join(", "), "none")}`,
    );
  }
  for (const gap of payload.gaps) {
    const locationParts: string[] = [];
    if (gap.ticketId !== undefined) {
      locationParts.push(`ticket=${toSingleSafeLine(gap.ticketId, "-")}`);
    }
    if (gap.filePath !== undefined) {
      locationParts.push(`file=${toSingleSafeLine(gap.filePath, "-")}`);
    }
    const loc = locationParts.length > 0 ? ` (${locationParts.join(" ")})` : "";
    lines.push(
      `Gap: [${toSingleSafeLine(gap.code, "GAP")}]${loc} ${toSingleSafeLine(gap.message, "-")}`,
    );
  }
  appendTicketHistoryStatusLines(
    lines,
    payload.historyRecorded,
    payload.historyGap,
    payload.archiveStatus,
    payload.archiveNotice,
  );
  return text.lines(lines);
}
