import { text } from "@boringparts/cli-contract";
import {
  transcriptRecordSchema,
  type ArchiveExportOutput,
  type DispatchOrigin,
  type HarnessHealth,
  type HubDiagnostics,
  type HubDispatchedPageResponse,
  type HubExecutionEventsPageResponse,
  type HubGraphTicketsPageResponse,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodesResponse,
  type HubOriginTicketChangesPageResponse,
  type HubQuotasResponse,
  type HubSessionDetailResponse,
  type HubSessionHistoryPageResponse,
  type HubSessionsResponse,
  type HubTicketGraphsPageResponse,
  type HubTicketHistoryPageResponse,
  type HubTicketObservationDetailResponse,
  type HubTicketObservationsPageResponse,
  type HubToolCallHistoryPageResponse,
  type HubTurnDetailResponse,
  type HubTurnHistoryPageResponse,
  type LedgerPageResponse,
  type MilestoneEvent,
  type QuotaSnapshot,
  type ToolCallDetailResponse,
  type ToolCallSection,
  type ToolsPageResponse,
  type TranscriptEntryIndex,
  type TranscriptPageResponse,
  type TranscriptRecord,
  type TranscriptToolCall,
  type Turn,
  type TurnSummary,
  type TurnsPageResponse,
  type UsageLedgerEntry,
  type Workspace,
} from "@star/protocol";

import { toSafeTextLines, toSingleSafeLine } from "./text-helpers.ts";

const KNOWN_TRANSCRIPT_KEYS = new Set<string>(
  Object.keys(transcriptRecordSchema.shape),
);

function formatHarnessLine(harness: HarnessHealth): string {
  const version =
    harness.version !== undefined ? ` version=${harness.version}` : "";
  const msg =
    harness.message !== undefined
      ? ` message=${toSingleSafeLine(harness.message, "")}`
      : "";
  return `  Harness ${harness.harness}: status=${harness.status}${version} observedAt=${harness.observedAt}${msg}`;
}

const MAX_NODE_DETAIL_SESSIONS = 10;

function formatQuotaSnapshotLines(
  snapshot: QuotaSnapshot,
  options?: {
    readonly compact?: boolean | undefined;
    readonly includeNodeId?: boolean | undefined;
  },
): string[] {
  const nodePart =
    options?.includeNodeId === true ? ` node=${snapshot.nodeId}` : "";
  const auth =
    snapshot.authError !== undefined
      ? ` authError=${toSingleSafeLine(snapshot.authError, "")}`
      : "";
  const rate =
    snapshot.rateLimitError !== undefined
      ? ` rateLimitError=${toSingleSafeLine(snapshot.rateLimitError, "")}`
      : "";
  const advisory =
    options?.compact === true
      ? ""
      : " [advisory only; does not imply dispatch permission]";
  const lines: string[] = [
    `  Quota ${snapshot.harness} (${snapshot.snapshotId}):${nodePart} observedAt=${snapshot.observedAt}${auth}${rate}${advisory}`,
  ];
  if (snapshot.windows.length === 0) {
    if (options?.compact !== true || auth.length > 0 || rate.length > 0) {
      lines.push("    (no quota windows reported)");
    }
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

function formatWorkspaceLines(ws: Workspace): string[] {
  const lines: string[] = [
    `Workspace: mode=${ws.mode} effectiveCwd=${toSingleSafeLine(ws.effectiveCwd, "-")} worktreeRetained=${String(ws.worktreeRetained)} keepWorktree=${String(ws.keepWorktree)}`,
  ];
  if (ws.worktreePath !== undefined) {
    lines.push(`WorktreePath: ${toSingleSafeLine(ws.worktreePath, "-")}`);
  }
  if (ws.baseCommit !== undefined) {
    lines.push(`BaseCommit: ${ws.baseCommit}`);
  }
  if (ws.worktreeRetained && ws.worktreeRetainedReason !== undefined) {
    lines.push(`WorktreeRetainedReason: ${ws.worktreeRetainedReason}`);
  }
  if (ws.worktreeRetained && ws.worktreeRetainedDetail !== undefined) {
    lines.push(
      `WorktreeRetainedDetail: ${toSingleSafeLine(ws.worktreeRetainedDetail, "-")}`,
    );
  }
  if (ws.reclamation !== undefined) {
    lines.push(
      `ReclamationHistory (historical worktree reclamation evidence, not live Git state): reclaimedAt=${ws.reclamation.reclaimedAt} commitHash=${ws.reclamation.commitHash} preservedGitRef=${toSingleSafeLine(ws.reclamation.preservedGitRef, "-")}`,
    );
  }
  return lines;
}

function formatTurnTargetAndErrorLines(
  turn: Turn | TurnSummary,
  indent: string,
): string[] {
  const obs = turn.observedTarget;
  const reqTarget = `${turn.requestedTarget.harness}/${turn.requestedTarget.model}${turn.requestedTarget.effort !== undefined ? ` effort=${turn.requestedTarget.effort}` : ""}`;
  const obsTarget =
    obs !== undefined
      ? `provider=${obs.provider ?? "-"} model=${obs.model ?? "-"} effort=${obs.effort ?? "-"} version=${obs.harnessVersion ?? "-"} nativeSession=${obs.nativeSessionId ?? "-"}`
      : "(none reported)";
  const lines: string[] = [
    `${indent}DaemonVersion: ${turn.daemonVersion ?? "-"}`,
    `${indent}RequestedTarget: ${toSingleSafeLine(reqTarget, "-")} (${turn.effortSelection})`,
    `${indent}ObservedTarget: ${toSingleSafeLine(obsTarget, "-")}`,
  ];
  if (turn.targetDivergence !== undefined) {
    const divObs = turn.targetDivergence.observed;
    const divDetail = `${turn.targetDivergence.reason ?? "target_diverged"}:model=${divObs.model ?? "-"},effort=${divObs.effort ?? "-"}`;
    lines.push(
      `${indent}TargetDivergence: ${toSingleSafeLine(divDetail, "target_diverged")}`,
    );
  }
  if (turn.status === "unknown") {
    lines.push(
      `${indent}StatusNote: turn stop state is unconfirmed (unknown).`,
    );
  } else if (turn.status === "lost") {
    lines.push(
      `${indent}StatusNote: turn execution stopped but output was lost (lost).`,
    );
  }
  if (turn.error !== undefined) {
    lines.push(
      `${indent}Error: code=${turn.error.code} message=${toSingleSafeLine(turn.error.message, "error")}`,
    );
  }
  return lines;
}

function formatDispatchOriginLine(
  origin: DispatchOrigin | undefined,
): string[] {
  if (origin === undefined) {
    return [];
  }
  const turnLabel =
    origin.turnId !== undefined
      ? `turn=${toSingleSafeLine(origin.turnId, origin.turnId)}`
      : "(turn unknown)";
  return [
    `DispatchOrigin: session=${toSingleSafeLine(origin.sessionId, origin.sessionId)} ${turnLabel} (nested dispatch source; distinct from ticketChangeOrigin)`,
  ];
}

function formatTurnDetailLines(turn: Turn): string[] {
  const lines = [
    `DaemonVersion: ${turn.daemonVersion !== undefined ? toSingleSafeLine(turn.daemonVersion, "-") : "unknown"}`,
    `ReplyDelivery: ${turn.replyDeliveryStatus}${turn.replyDeliveryDetail !== undefined ? ` - ${toSingleSafeLine(turn.replyDeliveryDetail, turn.replyDeliveryDetail)}` : ""}`,
    ...formatDispatchOriginLine(turn.dispatchOrigin),
    ...formatTurnTargetAndErrorLines(turn, ""),
  ];
  if (turn.observationGaps !== undefined && turn.observationGaps.length > 0) {
    lines.push(
      `ObservationGaps: ${turn.observationGaps.map((g) => `${g.scope}:${g.code}(${toSingleSafeLine(g.message, g.code)})`).join("; ")}`,
    );
  }
  if (turn.promptText !== undefined) {
    for (const line of toSafeTextLines(turn.promptText, "(empty prompt)")) {
      lines.push(`Prompt: ${line}`);
    }
  }
  if (turn.resultText !== undefined) {
    for (const line of toSafeTextLines(turn.resultText, "(empty result)")) {
      lines.push(`Result: ${line}`);
    }
  }
  return lines;
}

function formatLatestTurnSummaryLines(turn: TurnSummary): string[] {
  return [
    `LatestTurn: #${String(turn.turnSeq)} ${turn.turnId} status=${turn.status} gap=${String(turn.hasTranscriptGap)} prompt=${turn.hasPromptText ? "yes" : "no"} result=${turn.hasResultText ? "yes" : "no"} startedAt=${turn.startedAt} endedAt=${turn.endedAt ?? "-"}`,
    `  ReplyDelivery: ${turn.replyDeliveryStatus}${turn.replyDeliveryDetail !== undefined ? ` - ${toSingleSafeLine(turn.replyDeliveryDetail, turn.replyDeliveryDetail)}` : ""}`,
    ...formatTurnTargetAndErrorLines(turn, "  "),
  ];
}

function formatPagedToolCallLine(tc: TranscriptToolCall): string {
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

function formatTranscriptEntryLine(entry: TranscriptEntryIndex): string {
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
  return `  [#${String(entry.sequence)}] ${entry.entryId} turn=${entry.turnId ?? "-"} source=${entry.source} harness=${entry.harness ?? "-"}(${entry.harnessVersion ?? "-"}) kind=${kindLabel} role=${entry.role} bytes=${String(entry.byteLength)} completeness=${entry.completeness}${omitted}${nativeInfo}${tool}${attInfo}${replacesInfo}${summaryInfo}`;
}

const HUB_FAILURE_NEXT_STEPS: Readonly<Record<string, string>> = {
  MISSING_HUB_URL:
    "Pass '--hub-url <url>' or set 'STAR_HUB_READ_URL' (and '--token' or 'STAR_HUB_READ_TOKEN').",
  INVALID_HUB_URL:
    "Provide a valid http:// or https:// base URL without credentials, query, or fragment via '--hub-url' or 'STAR_HUB_READ_URL'.",
  HUB_UNREACHABLE:
    "Verify the Hub server is running and reachable at '--hub-url' or 'STAR_HUB_READ_URL'.",
  UNAUTHORIZED:
    "Provide a valid read-only bearer token via '--token' or 'STAR_HUB_READ_TOKEN'.",
  FORBIDDEN:
    "Use a read-only token via '--token' or 'STAR_HUB_READ_TOKEN' (node ingest tokens are rejected).",
  PROTOCOL_INCOMPATIBLE:
    "Verify '--hub-url' or 'STAR_HUB_READ_URL' points to a Star Hub serving archive protocol v3 ('X-Star-Archive-Protocol: 3'), and upgrade the Hub if needed.",
  TOOL_CALL_TURN_MISMATCH:
    "Query with the matching turn ID from 'star-hub tools <sessionId>' or inspect the session via 'star-hub tool <sessionId> <toolCallId>'.",
  CONFLICT:
    "Verify target IDs and scope with 'star-hub sessions', 'star-hub turns <sessionId>', or 'star-hub tools <id>'.",
  EXPORT_DESTINATION_EXISTS:
    "Choose a new '--out' directory or remove existing 'archive.jsonl', 'transcript.jsonl', and 'attachments' first.",
  EXPORT_INCOMPLETE:
    "Inspect gaps via 'star-hub session <sessionId>' and 'star-hub transcript <sessionId>', or re-run without '--strict'.",
  UNPROCESSABLE_ENTITY:
    "Fetch the external resource from 'attachment.externalUri' via 'star-hub entry <entryId>' or inspect on the originating node.",
  WRITE_FAILED:
    "Ensure '--out' points to a writable non-symlink path and retry.",
  EXPORT_FAILED:
    "Check Hub connectivity and ensure '--out' is a writable non-symlink path, then retry.",
  ABORTED: "Re-run the command to retry the Hub query.",
};

function resolveHubFailureNextStep(payload: {
  readonly code: string;
  readonly message: string;
}): string {
  const mapped = HUB_FAILURE_NEXT_STEPS[payload.code];
  if (mapped !== undefined) {
    return mapped;
  }
  if (payload.code === "NOT_FOUND") {
    if (/^Node\b/iu.test(payload.message)) {
      return "Run 'star-hub nodes' to list archived nodes.";
    }
    if (/^Tool call\b/iu.test(payload.message)) {
      return "Run 'star-hub tools <id>' to list archived tool calls in that session or turn.";
    }
    if (/^Transcript entry\b/iu.test(payload.message)) {
      return "Run 'star-hub transcript <id>' to list archived transcript entry IDs.";
    }
    if (/^Attachment\b/iu.test(payload.message)) {
      return "Run 'star-hub transcript <id>' or 'star-hub entry <entryId>' to locate archived attachment IDs.";
    }
    if (/^Turn\b/iu.test(payload.message)) {
      return "Run 'star-hub turns <sessionId>' or 'star-hub sessions' to locate archived turns.";
    }
    if (/^Ticket graph\b/iu.test(payload.message)) {
      return "Run 'star-hub tickets graphs' to list archived ticket graphs.";
    }
    return "Run 'star-hub sessions' or 'star-hub nodes' to list archived records (local_only or unuploaded sessions do not appear on the Hub).";
  }
  if (payload.code === "BAD_REQUEST") {
    if (/cursor/iu.test(payload.message)) {
      return "Re-run without '--cursor' to start from page 1, or pass an exact 'nextCursor' returned for this command and target.";
    }
    return "Check option constraints via '--help' or '--schema=input' (such as '--limit 1..1000' or timezone offsets on '--from'/'--to').";
  }
  return "Verify Hub connection and options via '--help' or 'star-hub diagnostics'.";
}
export function formatFailureLine(payload: {
  readonly code: string;
  readonly message: string;
}): ReturnType<typeof text.line> {
  const nextStep = /\bNext:/u.test(payload.message)
    ? ""
    : ` Next: ${resolveHubFailureNextStep(payload)}`;
  return text.line(
    toSingleSafeLine(
      `[${payload.code}] ${payload.message}${nextStep}`,
      "Command failed.",
    ),
  );
}

export function presentNodesText(payload: HubNodesResponse) {
  const queriedAt = new Date().toISOString();
  const lines: [string, ...string[]] = [
    `Nodes (query observedAt=${queriedAt}): count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  let hasQuota = false;
  if (payload.items.length === 0) {
    lines.push("No matching nodes found.");
  } else {
    for (const node of payload.items) {
      const cap =
        node.capacityBlocked !== undefined
          ? ` capacityBlocked=${String(node.capacityBlocked)}`
          : "";
      lines.push(
        `Node ${node.nodeId}: lastHeartbeatAt=${node.lastHeartbeatAt} catalogObservedAt=${node.catalogObservedAt ?? "-"} diagnosticsObservedAt=${node.diagnosticsObservedAt ?? "-"} sessions=${String(node.sessionsCount)} models=${String(node.modelsCount)} gaps=${String(node.transcriptGapsCount)}${cap}`,
      );
      for (const h of node.harnesses) {
        lines.push(formatHarnessLine(h));
      }
      if (node.quotaSnapshots.length > 0) {
        hasQuota = true;
      }
      for (const q of node.quotaSnapshots) {
        lines.push(...formatQuotaSnapshotLines(q, { compact: true }));
      }
    }
  }
  if (hasQuota) {
    lines.push(
      "QuotaNote: Quota snapshots are advisory only; does not imply dispatch permission.",
    );
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentNodeDetailText(payload: HubNodeDetailResponse) {
  const queriedAt = new Date().toISOString();
  const modelsSuffix =
    payload.catalog !== undefined
      ? ` models=${String(payload.catalog.models.length)}`
      : "";
  const lines: [string, ...string[]] = [
    `Node ${payload.nodeId} (query observedAt=${queriedAt}): sessions=${String(payload.sessionsCount)}${modelsSuffix}`,
    `  Timestamps: lastHeartbeatAt=${payload.lastHeartbeatAt} catalogObservedAt=${payload.catalogObservedAt ?? "-"} diagnosticsObservedAt=${payload.diagnosticsObservedAt ?? "-"}`,
  ];
  for (const h of payload.harnesses) {
    lines.push(formatHarnessLine(h));
  }
  for (const q of payload.quotaSnapshots) {
    lines.push(...formatQuotaSnapshotLines(q, { compact: true }));
  }
  if (payload.quotaSnapshots.length > 0) {
    lines.push(
      "QuotaNote: Quota snapshots are advisory only; does not imply dispatch permission.",
    );
  }
  if (payload.sessions.length > 0) {
    const preview = payload.sessions.slice(0, MAX_NODE_DETAIL_SESSIONS);
    lines.push(
      `SessionsPreview (${String(preview.length)}/${String(payload.sessions.length)}):`,
    );
    for (const s of preview) {
      lines.push(
        `  Session ${s.sessionId}: status=${s.summaryStatus} target=${toSingleSafeLine(`${s.executionTarget.harness}/${s.executionTarget.model}`, "-")} turns=${String(s.turnCount)}`,
      );
    }
    if (payload.sessions.length > preview.length) {
      lines.push(
        `  ... (${String(payload.sessions.length - preview.length)} more sessions; run 'star-hub sessions --node ${payload.nodeId}')`,
      );
    }
  }
  return text.lines(lines);
}

export function presentModelsText(payload: HubModelsResponse) {
  const lines: [string, ...string[]] = [
    `Models: count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("No matching models found.");
  } else {
    for (const item of payload.items) {
      const efforts =
        item.supportedEfforts.length > 0
          ? item.supportedEfforts.join(",")
          : "harness-default";
      lines.push(
        `  node=${item.nodeId} harness=${item.harness} model=${toSingleSafeLine(item.model, "-")} provider=${item.provider ?? "-"} efforts=[${efforts}] defaultEffort=${item.defaultEffort ?? "-"} enabled=${String(item.enabled)} observedAt=${item.observedAt}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

/** Formats paginated historical quota snapshots as advisory-only evidence. */
export function presentQuotasText(payload: HubQuotasResponse) {
  const lines: [string, ...string[]] = [
    `QuotaSnapshots: count=${String(payload.items.length)} [advisory only; does not imply dispatch permission]`,
  ];
  if (payload.items.length === 0) {
    lines.push("No matching quota snapshots found.");
  } else {
    for (const snapshot of payload.items) {
      lines.push(
        ...formatQuotaSnapshotLines(snapshot, {
          compact: true,
          includeNodeId: true,
        }),
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentSessionsText(payload: HubSessionsResponse) {
  const lines: [string, ...string[]] = [
    `Sessions: count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("No matching sessions found.");
  } else {
    for (const s of payload.items) {
      const obs = s.observedTarget;
      const turnPart =
        s.latestTurnId !== undefined ? ` turn=${s.latestTurnId}` : "";
      lines.push(
        `  ${s.sessionId} node=${s.nodeId} summary=${s.summaryStatus} latestTurn=${s.latestTurnStatus ?? "none"}${turnPart} lifecycle=${s.lifecycle} target=${toSingleSafeLine(`${s.executionTarget.harness}/${s.executionTarget.model}`, "-")} effort=${s.executionTarget.effort ?? s.effortSelection} observedProvider=${obs?.provider ?? "-"} observedModel=${toSingleSafeLine(obs?.model, "-")} observedEffort=${obs?.effort ?? "-"} turns=${String(s.turnCount)} gaps=${String(s.transcriptGapsCount)} updatedAt=${s.updatedAt}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

/** Formats a paginated archived turn summary list without prompt/result bodies. */
export function presentTurnsText(payload: TurnsPageResponse) {
  const lines: [string, ...string[]] = [
    `Turns (archived on Hub; excludes unconfirmed node-local state): session=${payload.sessionId} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived turns found for this session.");
  } else {
    for (const t of payload.items) {
      const reqTarget = `${t.requestedTarget.harness}/${t.requestedTarget.model}${t.requestedTarget.effort !== undefined ? ` effort=${t.requestedTarget.effort}` : ""}`;
      const obs = t.observedTarget;
      const obsTarget =
        obs !== undefined
          ? `provider=${obs.provider ?? "-"} model=${obs.model ?? "-"} effort=${obs.effort ?? "-"} version=${obs.harnessVersion ?? "-"} nativeSession=${obs.nativeSessionId ?? "-"}`
          : "(none reported)";
      const parts: string[] = [
        `#${String(t.turnSeq)} ${t.turnId}`,
        `status=${t.status}`,
        `daemonVersion=${t.daemonVersion !== undefined ? toSingleSafeLine(t.daemonVersion, "-") : "-"}`,
        `ReplyDelivery: ${t.replyDeliveryStatus}`,
        `requestedTarget=${toSingleSafeLine(reqTarget, "-")}(${t.effortSelection})`,
        `observedTarget=[${toSingleSafeLine(obsTarget, "-")}]`,
        `startedAt=${t.startedAt}`,
        `endedAt=${t.endedAt ?? "-"}`,
        `gap=${String(t.hasTranscriptGap)}`,
        `prompt=${t.hasPromptText ? "yes" : "no"}`,
        `result=${t.hasResultText ? "yes" : "no"}`,
      ];
      if (t.observationGaps !== undefined && t.observationGaps.length > 0) {
        parts.push(
          `observationGaps=[${t.observationGaps.map((g) => `${g.scope}:${g.code}`).join(",")}]`,
        );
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
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentSessionDetailText(payload: HubSessionDetailResponse) {
  const s = payload.session;
  const obs = s.observedTarget;
  const lines: [string, ...string[]] = [
    `Session ${s.sessionId}: node=${s.nodeId} summary=${s.summaryStatus} (lifecycle=${s.lifecycle}) recoverable=${String(s.nativeContextRecoverable)} turns=${String(payload.turnsCount)} reportedTurns=${String(s.turnCount)} latestTurn=${s.latestTurnId ?? "none"}(${s.latestTurnStatus ?? "none"})`,
    `Archive: mode=${s.archiveMode}${s.archiveHubUrl !== undefined ? ` hub=${toSingleSafeLine(s.archiveHubUrl, "-")}` : ""} nodeLastHeartbeatAt=${payload.nodeLastHeartbeatAt ?? "-"} createdAt=${s.createdAt} updatedAt=${s.updatedAt}${s.closedAt !== undefined ? ` closedAt=${s.closedAt}` : ""}`,
    `RequestedTarget: ${toSingleSafeLine(`${s.executionTarget.harness}/${s.executionTarget.model}`, "-")} effort=${s.executionTarget.effort ?? "-"} (${s.effortSelection})`,
    `ObservedTarget: provider=${obs?.provider ?? "-"} model=${toSingleSafeLine(obs?.model, "-")} effort=${obs?.effort ?? "-"} version=${obs?.harnessVersion ?? "-"} nativeSession=${obs?.nativeSessionId ?? "-"}`,
  ];
  lines.push(...formatDispatchOriginLine(s.dispatchOrigin));
  lines.push(...formatWorkspaceLines(s.workspace));
  lines.push(
    `Counts: turns=${String(payload.turnsCount)} toolCalls=${String(payload.toolCallsCount)} transcriptEntries=${String(payload.transcriptEntriesCount)} transcriptGaps=${String(payload.transcriptGapsCount)} milestones=${String(payload.milestonesCount)} usageLedger=${String(payload.usageLedgerCount)}`,
  );
  if (payload.latestTurn !== undefined) {
    lines.push(...formatLatestTurnSummaryLines(payload.latestTurn));
  } else {
    lines.push(
      "LatestTurn: none (no archived turns recorded for this session)",
    );
  }
  const inspectTargets = [
    `star-hub session-history ${s.sessionId}`,
    `star-hub dispatched ${s.sessionId}`,
    `star-hub turns ${s.sessionId}`,
    ...(payload.latestTurn !== undefined
      ? [`star-hub turn ${payload.latestTurn.turnId}`]
      : s.latestTurnId !== undefined
        ? [`star-hub turn ${s.latestTurnId}`]
        : []),
    `star-hub logs ${s.sessionId}`,
    `star-hub ledger ${s.sessionId}`,
    `star-hub tools ${s.sessionId}`,
    `star-hub transcript ${s.sessionId}`,
    `star-hub ticket-changes ${s.sessionId}`,
  ];
  lines.push(`InspectMore: ${inspectTargets.join(" | ")}`);
  return text.lines(lines);
}

/** Formats paginated `session_state` and `worktree_reclamation` archive facts for a session. */
export function presentSessionHistoryText(
  payload: HubSessionHistoryPageResponse,
) {
  const lines: [string, ...string[]] = [
    `SessionHistory: session=${payload.sessionId} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no session history facts recorded)");
  } else {
    for (const item of payload.items) {
      lines.push(
        `  [${item.factType}] ${item.factId} node=${item.nodeId} observedAt=${item.observedAt} sha256=${item.contentSha256}`,
      );
      if (item.factType === "session_state") {
        const s = item.payload;
        const ws = s.workspace;
        lines.push(
          `    lifecycle=${s.lifecycle} summary=${s.summaryStatus} turns=${String(s.turnCount)} latestTurn=${s.latestTurnId ?? "none"}(${s.latestTurnStatus ?? "none"}) updatedAt=${s.updatedAt}${s.closedAt !== undefined ? ` closedAt=${s.closedAt}` : ""}`,
        );
        lines.push(
          `    workspace mode=${ws.mode} worktreeRetained=${String(ws.worktreeRetained)} keepWorktree=${String(ws.keepWorktree)}${ws.worktreePath !== undefined ? ` path=${toSingleSafeLine(ws.worktreePath, "-")}` : ""}${ws.worktreeRetainedReason !== undefined ? ` reason=${ws.worktreeRetainedReason}` : ""}${ws.reclamation !== undefined ? ` reclaimedAt=${ws.reclamation.reclaimedAt} commit=${ws.reclamation.commitHash} ref=${toSingleSafeLine(ws.reclamation.preservedGitRef, "-")}` : ""}`,
        );
        if (ws.worktreeRetainedDetail !== undefined) {
          lines.push(
            `    detail=${toSingleSafeLine(ws.worktreeRetainedDetail, "-")}`,
          );
        }
      } else {
        const p = item.payload;
        lines.push(
          `    outcome=${p.outcome} worktreePath=${toSingleSafeLine(p.worktreePath, "-")}${p.repoRoot !== undefined ? ` repoRoot=${toSingleSafeLine(p.repoRoot, "-")}` : ""}${p.baseCommit !== undefined ? ` baseCommit=${p.baseCommit}` : ""}`,
        );
        if (p.outcome === "reclaimed") {
          lines.push(
            `    reclaimedAt=${p.reclamation.reclaimedAt} commitHash=${p.reclamation.commitHash} preservedGitRef=${toSingleSafeLine(p.reclamation.preservedGitRef, "-")}`,
          );
        } else {
          lines.push(
            `    retentionReason=${p.retentionReason} retentionDetail=${toSingleSafeLine(p.retentionDetail, "-")}`,
          );
        }
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTurnDetailText(payload: HubTurnDetailResponse) {
  const ctx = payload.sessionContext;
  const t = payload.turn;
  const lines: [string, ...string[]] = [
    `Turn #${String(t.turnSeq)} (${t.turnId}): session=${ctx.sessionId} node=${ctx.nodeId} lifecycle=${ctx.lifecycle} status=${t.status} gap=${String(t.hasTranscriptGap)}`,
    `Archive (acknowledged on Hub; excludes unconfirmed node-local state): mode=${ctx.archiveMode}${ctx.archiveHubUrl !== undefined ? ` hub=${toSingleSafeLine(ctx.archiveHubUrl, "-")}` : ""} nodeLastHeartbeatAt=${payload.nodeLastHeartbeatAt ?? "-"} startedAt=${t.startedAt} endedAt=${t.endedAt ?? "-"}`,
    `SessionTarget: ${toSingleSafeLine(`${ctx.executionTarget.harness}/${ctx.executionTarget.model}`, "-")} effort=${ctx.executionTarget.effort ?? "-"} (${ctx.effortSelection})`,
  ];
  lines.push(...formatWorkspaceLines(ctx.workspace));
  lines.push(...formatTurnDetailLines(t));
  lines.push(
    `Counts: toolCalls=${String(payload.toolCallsCount)} transcriptEntries=${String(payload.transcriptEntriesCount)} transcriptGaps=${String(payload.transcriptGapsCount)} milestones=${String(payload.milestonesCount)} usageLedger=${String(payload.usageLedgerCount)}`,
  );
  lines.push(
    `InspectMore: star-hub turn-history ${t.turnId} | star-hub dispatched ${t.turnId} | star-hub logs ${t.turnId} | star-hub ledger ${t.turnId} | star-hub tools ${t.turnId} | star-hub transcript ${t.turnId} | star-hub ticket-changes ${t.turnId} | star-hub session ${ctx.sessionId}`,
  );
  return text.lines(lines);
}

/** Formats paginated reverse nested-dispatch entries for a parent session or turn. */
export function presentDispatchedText(payload: HubDispatchedPageResponse) {
  const lines: [string, ...string[]] = [
    `Dispatched (scope=${payload.scope} id=${payload.scopeId} count=${String(payload.items.length)}):`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No nested dispatches recorded for this parent.");
  } else {
    for (const item of payload.items) {
      const childTurnPart =
        item.childTurnId !== undefined ? ` childTurn=${item.childTurnId}` : "";
      const parentTurnPart =
        item.parentTurnId !== undefined
          ? ` parentTurn=${item.parentTurnId}`
          : " parentTurn=unknown";
      lines.push(
        `  child=${item.childSessionId}${childTurnPart} parent=${item.parentSessionId}${parentTurnPart} node=${item.nodeId} observedAt=${item.observedAt} fact=${item.sourceFactId} childArchived=${String(item.childArchived)}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

/** Formats paginated append-only archived observations for a single turn. */
export function presentTurnHistoryText(payload: HubTurnHistoryPageResponse) {
  const lines: [string, ...string[]] = [
    `TurnHistory (archived observations on Hub; excludes unconfirmed node-local state): turn=${payload.turnId} session=${payload.sessionId} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived turn observations found for this turn.");
  } else {
    for (const item of payload.items) {
      const obs = item.observedTarget;
      const obsPart =
        obs !== undefined
          ? ` observedTarget=[provider=${obs.provider ?? "-"} model=${toSingleSafeLine(obs.model, "-")} effort=${obs.effort ?? "-"} version=${obs.harnessVersion ?? "-"} nativeSession=${obs.nativeSessionId ?? "-"}]`
          : "";
      const detailPart =
        item.replyDeliveryDetail !== undefined
          ? ` (${toSingleSafeLine(item.replyDeliveryDetail, item.replyDeliveryDetail)})`
          : "";
      const errPart =
        item.error !== undefined
          ? ` error=${item.error.code}:${toSingleSafeLine(item.error.message, item.error.code)}`
          : "";
      const gapsPart =
        item.observationGaps !== undefined && item.observationGaps.length > 0
          ? ` observationGaps=[${item.observationGaps.map((g) => `${g.scope}:${g.code}(${toSingleSafeLine(g.message, g.code)})`).join("; ")}]`
          : "";
      lines.push(
        `  ${item.factId} node=${item.nodeId} observedAt=${item.observedAt} #${String(item.turnSeq)} status=${item.status} daemonVersion=${item.daemonVersion !== undefined ? toSingleSafeLine(item.daemonVersion, "-") : "-"} ReplyDelivery: ${item.replyDeliveryStatus}${detailPart} gap=${String(item.hasTranscriptGap)} startedAt=${item.startedAt} endedAt=${item.endedAt ?? "-"} sha256=${item.contentSha256}${obsPart}${errPart}${gapsPart}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

function formatOptionalTokenCount(value: number | undefined): string {
  return value !== undefined ? String(value) : "unknown";
}

function formatPagedUsageEntryLine(u: UsageLedgerEntry): string {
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

export function presentLedgerText(payload: LedgerPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `UsageLedger: session=${payload.sessionId}${turnLabel} entries=${String(payload.items.length)} linkedQuotaSnapshots=${String(payload.quotaSnapshots.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no usage ledger entries recorded)");
  } else {
    for (const entry of payload.items) {
      lines.push(formatPagedUsageEntryLine(entry));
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

export function presentMilestoneLine(event: MilestoneEvent) {
  return text.line(
    toSingleSafeLine(
      `[seq=${String(event.sequence)}] ${event.observedAt} ${event.kind}: ${event.summary}`,
      `[seq=${String(event.sequence)}] ${event.kind}`,
    ),
  );
}

export function presentToolsText(payload: ToolsPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `Tools: session=${payload.sessionId}${turnLabel} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no tool calls recorded)");
  } else {
    for (const tc of payload.items) {
      lines.push(formatPagedToolCallLine(tc));
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentToolDetailText(payload: ToolCallDetailResponse) {
  const tc = payload.toolCall;
  const children =
    tc.childToolCallIds.length > 0 ? tc.childToolCallIds.join(",") : "none";
  const observationsPart =
    payload.observationsCount !== undefined
      ? ` observationsCount=${String(payload.observationsCount)}`
      : "";
  const lines: [string, ...string[]] = [
    `ToolCall ${toSingleSafeLine(tc.toolCallId, "tool")}: session=${payload.sessionId} turn=${payload.turnId} name=${toSingleSafeLine(tc.toolName, "tool")} status=${payload.result.status} completeness=${payload.result.completeness}${observationsPart}`,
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

export function presentToolHistoryText(
  payload: HubToolCallHistoryPageResponse,
) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `ToolCallHistory: session=${payload.sessionId}${turnLabel} toolCall=${toSingleSafeLine(payload.toolCallId, "tool")} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no tool call observations recorded)");
  } else {
    for (const item of payload.items) {
      const tc = item.toolCall;
      lines.push(
        `  Observation ${item.factId}: observedAt=${item.observedAt} status=${item.status} completeness=${tc.completeness} turn=${item.turnId} parent=${tc.parentToolCallId !== undefined ? toSingleSafeLine(tc.parentToolCallId, "root") : "root"} endedAt=${tc.endedAt ?? "-"} durationMs=${tc.durationMs !== undefined ? String(tc.durationMs) : "-"} inputEntry=${tc.inputEntryId ?? "-"} outputEntry=${tc.outputEntryId ?? "-"}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTranscriptText(payload: TranscriptPageResponse) {
  const turnLabel =
    payload.turnId !== undefined ? ` turn=${payload.turnId}` : "";
  const lines: [string, ...string[]] = [
    `Transcript: session=${payload.sessionId}${turnLabel} count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  (no transcript entries recorded yet)");
  } else {
    for (const entry of payload.items) {
      lines.push(formatTranscriptEntryLine(entry));
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentEntryDetailText(record: TranscriptRecord) {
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

export function presentDiagnosticsText(payload: HubDiagnostics) {
  const s = payload.storage;
  const lines: [string, ...string[]] = [
    `HubDiagnostics: observedAt=${payload.observedAt} nodes=${String(payload.nodes.length)}`,
    `HubStorage: dbBytes=${String(s.dbBytes)} blobBytes=${String(s.blobBytes)} compressedBlobBytes=${s.compressedBlobBytes !== undefined ? String(s.compressedBlobBytes) : "-"} attachmentBytes=${String(s.attachmentBytes)} sessions=${String(s.sessionsCount)} turns=${String(s.turnsCount)} entries=${String(s.transcriptEntriesCount)} gaps=${String(s.transcriptGapsCount)} usageLedger=${s.usageLedgerCount !== undefined ? String(s.usageLedgerCount) : "-"}`,
  ];
  for (const node of payload.nodes) {
    lines.push(
      `Node ${node.nodeId}: lastHeartbeatAt=${node.lastHeartbeatAt} diagnosticsObservedAt=${node.diagnosticsObservedAt ?? "-"} catalogObservedAt=${node.catalogObservedAt ?? "-"}`,
    );
    const diag = node.diagnostics;
    if (diag === undefined) {
      lines.push("  (no node diagnostics reported yet)");
      continue;
    }
    lines.push(
      `  WorkerPool: hits=${String(diag.workerPool.hits)} misses=${String(diag.workerPool.misses)} evictions=${String(diag.workerPool.evictions)} managedProcesses=${String(diag.workerPool.managedProcesses.length)}`,
    );
    for (const proc of diag.workerPool.managedProcesses) {
      lines.push(
        `    Process pid=${String(proc.pid)} harness=${proc.harness} activeSessions=${String(proc.activeSessions)} idleSince=${proc.idleSince ?? "-"}`,
      );
    }
    const timings = Object.entries(diag.phaseTimingsMs)
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(", ");
    lines.push(`  PhaseTimingsMs: ${timings || "(none)"}`);
    lines.push(
      `  NodeStorage: dbBytes=${String(diag.storage.dbBytes)} blobBytes=${String(diag.storage.blobBytes)} availableDiskBytes=${diag.storage.availableDiskBytes !== undefined ? String(diag.storage.availableDiskBytes) : "-"} capacityBlocked=${String(diag.storage.capacityBlocked)} transcriptGaps=${String(diag.transcriptGapsCount)}`,
    );
    lines.push(
      `  Outbox: pendingCount=${String(diag.outbox.pendingCount)} pendingBytes=${String(diag.outbox.pendingBytes)} ackedCount=${String(diag.outbox.ackedCount)} configuredHubUrl=${toSingleSafeLine(diag.outbox.configuredHubUrl, "-")} lastSyncAt=${diag.outbox.lastSyncAt ?? "-"} lastSyncError=${toSingleSafeLine(diag.outbox.lastSyncError, "-")}`,
    );
    for (const h of diag.harnesses) {
      lines.push(formatHarnessLine(h));
    }
  }
  return text.lines(lines);
}

/** Formats paginated execution-side archive facts ordered by original observation time. */
export function presentExecutionEventsText(
  payload: HubExecutionEventsPageResponse,
) {
  const lines: [string, ...string[]] = [
    `ExecutionEvents: count=${String(payload.items.length)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No matching execution events found.");
  } else {
    for (const item of payload.items) {
      lines.push(
        `  [${item.factType}] ${item.factId} node=${item.nodeId} session=${item.sessionId ?? "-"} turn=${item.turnId ?? "-"} observedAt=${item.observedAt} receivedAt=${item.receivedAt} sha256=${item.contentSha256}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentExportText(payload: ArchiveExportOutput) {
  const countsEntries = Object.entries(payload.recordCountsByType)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, count]) => `${key}=${String(count)}`)
    .join(" ");
  const lines: [string, ...string[]] = [
    `Export completed: kind=${payload.exportKind} outDir=${toSingleSafeLine(payload.outDir, ".")}`,
    `Archive: ${toSingleSafeLine(payload.archivePath, "archive.jsonl")} records=${String(payload.recordsCount)} gaps=${String(payload.gapsCount)} complete=${String(payload.complete)}`,
    ...(countsEntries.length > 0 ? [`RecordCounts: ${countsEntries}`] : []),
    `Attachments: downloaded=${String(payload.inlineAttachmentsDownloaded)} externalReferences=${String(payload.externalReferencesCount)} totalBytes=${String(payload.totalAttachmentBytes)}`,
  ];
  for (const relPath of payload.attachmentPaths) {
    lines.push(`  File: ${toSingleSafeLine(relPath, "-")}`);
  }
  return text.lines(lines);
}

export function presentTicketsGraphsText(payload: HubTicketGraphsPageResponse) {
  const lines: [string, ...string[]] = [
    `TicketGraphs: count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived ticket graphs found.");
  } else {
    for (const graph of payload.items) {
      lines.push(
        `  ${graph.ticketGraphId}  observations=${String(graph.observationsCount)}  tickets=${String(graph.ticketsCount)}  first=${graph.firstObservedAt}  latest=${graph.latestObservedAt}`,
      );
      for (const replica of graph.replicas) {
        lines.push(
          `    replica node=${replica.nodeId}  copyRoot=${toSingleSafeLine(replica.copyRoot, "-")}  config=${toSingleSafeLine(replica.configPath, "-")}  op=${replica.latestOperation}  completeness=${replica.latestCompleteness}  obs=${String(replica.observationsCount)}  tickets=${String(replica.ticketsCount)}  latest=${replica.latestObservedAt}`,
        );
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTicketsListText(payload: HubGraphTicketsPageResponse) {
  const lines: [string, ...string[]] = [
    `TicketGraph: ${payload.ticketGraphId} count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived tickets found.");
  } else {
    for (const item of payload.items) {
      const blocked =
        item.blockedBy !== undefined && item.blockedBy.length > 0
          ? item.blockedBy.join(",")
          : "none";
      const absentPart = item.absentInLatestManifest
        ? "  absentInLatestManifest=true"
        : "";
      lines.push(
        `  ${item.ticketId}  node=${item.nodeId}  copyRoot=${toSingleSafeLine(item.copyRoot, "-")}  status=${toSingleSafeLine(item.status, "-")}  fileState=${item.fileState}  historyState=${item.historyState}  blockedBy=${toSingleSafeLine(blocked, "none")}${absentPart}  observedAt=${item.latestObservedAt}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTicketsHistoryText(
  payload: HubTicketHistoryPageResponse,
) {
  const lines: [string, ...string[]] = [
    `TicketHistory: graph=${payload.ticketGraphId} ticket=${payload.ticketId} count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived history items found.");
  } else {
    for (const item of payload.items) {
      const refPart =
        item.ref !== undefined
          ? `  ref=${toSingleSafeLine(item.ref, "-")}`
          : "";
      const statusPart =
        item.statusBefore !== undefined || item.statusAfter !== undefined
          ? `  status=${toSingleSafeLine(item.statusBefore ?? "none", "none")} -> ${toSingleSafeLine(item.statusAfter ?? "none", "none")}`
          : "";
      const originPart =
        item.ticketChangeOrigin !== undefined
          ? `  ticketChangeOrigin=${item.ticketChangeOrigin.sessionId}/${item.ticketChangeOrigin.turnId}`
          : "";
      lines.push(
        `  ${item.changeId}  ${item.observedAt}  node=${item.nodeId}  op=${item.operation}  completeness=${item.completeness}  fileState=${item.fileState}  historyState=${item.historyState}${refPart}${statusPart}${originPart}`,
      );
      if (item.error !== undefined) {
        lines.push(
          `    Error: [${toSingleSafeLine(item.error.code, "ERROR")}] ${toSingleSafeLine(item.error.message, "-")}`,
        );
      }
      if (item.content !== undefined && item.content.length > 0) {
        lines.push("    ---");
        for (const contentLine of toSafeTextLines(item.content, "")) {
          lines.push(`    ${contentLine}`);
        }
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTicketsObservationsText(
  payload: HubTicketObservationsPageResponse,
) {
  const lines: [string, ...string[]] = [
    `TicketObservations: count=${String(payload.items.length)} total=${String(payload.totalCount)}`,
  ];
  if (payload.items.length === 0) {
    lines.push("  No archived ticket observations found.");
  } else {
    for (const obs of payload.items) {
      const manifestPart =
        obs.manifestTicketIdsCount !== undefined
          ? `  manifest=${String(obs.manifestTicketIdsCount)}`
          : "";
      const originPart =
        obs.ticketChangeOrigin !== undefined
          ? `  ticketChangeOrigin=${obs.ticketChangeOrigin.sessionId}/${obs.ticketChangeOrigin.turnId}`
          : "";
      lines.push(
        `  ${obs.factId}  ${obs.observedAt}  graph=${obs.ticketGraphId}  node=${obs.nodeId}  op=${obs.operation}  completeness=${obs.completeness}  items=${String(obs.itemsCount)}  gaps=${String(obs.gapsCount)}${manifestPart}${originPart}`,
      );
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

export function presentTicketsObservationDetailText(
  payload: HubTicketObservationDetailResponse,
) {
  const lines: [string, ...string[]] = [
    `TicketObservation: ${payload.factId}  obs=${payload.observationId}`,
    `Graph: ${payload.ticketGraphId}  node=${payload.nodeId}  op=${payload.operation}  completeness=${payload.completeness}`,
    `Replica: copyRoot=${toSingleSafeLine(payload.replica.copyRoot, "-")}  config=${toSingleSafeLine(payload.replica.configPath, "-")}`,
    `ObservedAt: ${payload.observedAt}  ReceivedAt: ${payload.receivedAt}`,
  ];
  if (payload.ticketChangeOrigin !== undefined) {
    lines.push(
      `TicketChangeOrigin: session=${payload.ticketChangeOrigin.sessionId} turn=${payload.ticketChangeOrigin.turnId} (confirmed ticket write source; distinct from dispatchOrigin)`,
    );
    lines.push(
      `InspectMore: star-hub ticket-changes ${payload.ticketChangeOrigin.turnId} | star-hub turn ${payload.ticketChangeOrigin.turnId} | star-hub session ${payload.ticketChangeOrigin.sessionId}`,
    );
  }
  if (payload.manifestTicketIds !== undefined) {
    const manifestText =
      payload.manifestTicketIds.length > 0
        ? payload.manifestTicketIds.join(", ")
        : "empty";
    lines.push(`Manifest: ${toSingleSafeLine(manifestText, "empty")}`);
  }
  if (payload.gaps !== undefined) {
    for (const gap of payload.gaps) {
      lines.push(
        `Gap: [${toSingleSafeLine(gap.code, "GAP")}] ${toSingleSafeLine(gap.message, "-")}`,
      );
    }
  }
  for (const item of payload.items) {
    const refPart =
      item.ref !== undefined ? `  ref=${toSingleSafeLine(item.ref, "-")}` : "";
    const statusPart =
      item.statusBefore !== undefined || item.statusAfter !== undefined
        ? `  status=${toSingleSafeLine(item.statusBefore ?? "none", "none")} -> ${toSingleSafeLine(item.statusAfter ?? "none", "none")}`
        : "";
    lines.push(
      `  ${item.seq}. ${item.ticketId}${refPart}  fileState=${item.fileState}  historyState=${item.historyState}${statusPart}`,
    );
    if (item.error !== undefined) {
      lines.push(
        `    Error: [${toSingleSafeLine(item.error.code, "ERROR")}] ${toSingleSafeLine(item.error.message, "-")}`,
      );
    }
    if (item.content !== undefined && item.content.length > 0) {
      lines.push("    ---");
      for (const contentLine of toSafeTextLines(item.content, "")) {
        lines.push(`    ${contentLine}`);
      }
    }
  }
  return text.lines(lines);
}

/**
 * Formats paginated confirmed written ticket changes (`file_state = 'written'`)
 * attributed to a turn or session via `ticketChangeOrigin`.
 */
export function presentTicketChangesText(
  payload: HubOriginTicketChangesPageResponse,
) {
  const lines: [string, ...string[]] = [
    `TicketChanges: scope=${payload.scope} id=${payload.scopeId} count=${String(payload.items.length)} total=${String(payload.totalCount)} (confirmed written changes via ticketChangeOrigin; distinct from dispatchOrigin)`,
  ];
  if (payload.items.length === 0) {
    lines.push(
      `  No confirmed written ticket changes found for this ${payload.scope}.`,
    );
  } else {
    for (const item of payload.items) {
      const statusPart =
        item.statusBefore !== undefined || item.statusAfter !== undefined
          ? `  status=${toSingleSafeLine(item.statusBefore ?? "none", "none")} -> ${toSingleSafeLine(item.statusAfter ?? "none", "none")}`
          : "";
      const depsPart =
        item.blockedByBefore !== undefined || item.blockedByAfter !== undefined
          ? `  blockedBy=${toSingleSafeLine(item.blockedByBefore?.join(",") ?? "none", "none")} -> ${toSingleSafeLine(item.blockedByAfter?.join(",") ?? "none", "none")}`
          : "";
      lines.push(
        `  ${item.changeId}  ${item.observedAt}  graph=${item.ticketGraphId}  ticket=${item.ticketId}  op=${item.operation}  node=${item.nodeId}  obs=${item.observationFactId}  fileState=${item.fileState}  historyState=${item.historyState}${statusPart}${depsPart}  ticketChangeOrigin=${item.ticketChangeOrigin.sessionId}/${item.ticketChangeOrigin.turnId}`,
      );
      if (item.content !== undefined && item.content.length > 0) {
        lines.push("    ---");
        for (const contentLine of toSafeTextLines(item.content, "")) {
          lines.push(`    ${contentLine}`);
        }
      }
    }
  }
  if (payload.nextCursor !== undefined) {
    lines.push(`NextCursor: ${payload.nextCursor}`);
  }
  return text.lines(lines);
}

/** Formats a summary of a completed `star-hub tickets export` run. */
export function presentTicketsExportText(payload: ArchiveExportOutput) {
  const counts = Object.entries(payload.recordCountsByType)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([recordType, count]) => `${recordType}=${String(count)}`)
    .join(", ");
  const lines: [string, ...string[]] = [
    `Ticket export completed: outDir=${toSingleSafeLine(payload.outDir, ".")}`,
    `Archive: ${toSingleSafeLine(payload.archivePath, "archive.jsonl")} records=${String(payload.recordsCount)} gaps=${String(payload.gapsCount)} complete=${String(payload.complete)}`,
    ...(counts.length > 0 ? [`RecordCounts: ${counts}`] : []),
  ];
  return text.lines(lines);
}
