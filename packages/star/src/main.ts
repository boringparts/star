import {
  CliWriteError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  schemaCapability,
  text,
  versionCapability,
  type WriteCliOutput,
} from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";
import {
  archiveNoticeSchema,
  DEFAULT_MILESTONES_TAIL,
  formatManagedSubagentCliFailure,
  isTerminalTurnStatus,
  MAX_MILESTONES_TAIL,
  ticketArchiveStatusSchema,
  type AgentSession,
  type ArchiveNotice,
  type DaemonStatusResult,
  type DaemonStopBlocker,
  type DaemonStopResult,
  type DispatchOrigin,
  type ExecutionTarget,
  type ObservationGap,
  type ObservedTarget,
  type ReplyDeliveryStatus,
  type SessionArchiveSyncStatus,
  type TargetDivergence,
  type Turn,
  type TurnError,
  type TurnStatus,
  type Workspace,
  type WorktreeReclamationEvidence,
} from "@star/protocol";

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  executeAttachmentCommand,
  executeCloseCommand,
  executeCreateCommand,
  executeDaemonRestartCommand,
  executeDaemonStartCommand,
  executeDaemonStatusCommand,
  executeDaemonStopCommand,
  executeDoctorCommand,
  executeEntryCommand,
  executeExportCommand,
  executeGcCommand,
  executeInterruptCommand,
  executeInvokeCommand,
  executeLedgerCommand,
  executeListCommand,
  executeQuotaCommand,
  executeSendCommand,
  executeSetupCommand,
  executeStatusCommand,
  executeTicketsBatchCommand,
  executeTicketsCheckCommand,
  executeTicketsCreateCommand,
  executeTicketsDepsCommand,
  executeTicketsForkIdCommand,
  executeTicketsHistoryCommand,
  executeTicketsInitCommand,
  executeTicketsListCommand,
  executeTicketsShowCommand,
  executeTicketsStatusCommand,
  executeTicketsSyncCommand,
  executeToolCommand,
  executeToolsCommand,
  executeTranscriptCommand,
  executeTurnsCommand,
  executeWaitCommand,
  fetchModelsCatalog,
  streamSessionMilestones,
  type DaemonCommandResult,
  type InvokeCommandResult,
  type SetupCommandResult,
  type StarCliDependencies,
  type TicketsCliFailure,
} from "./cli/handlers.ts";
import {
  formatTicketFailureText,
  presentDoctorText,
  presentLocalAttachmentFailureText,
  presentLocalAttachmentText,
  presentLocalEntryText,
  presentLocalExportText,
  presentLocalLedgerText,
  presentLocalToolDetailText,
  presentLocalToolsText,
  presentLocalTranscriptText,
  presentLocalTurnsText,
  presentMilestoneLine,
  presentModelsText,
  presentQuotaText,
  presentTicketsBatchText,
  presentTicketsCheckText,
  presentTicketsCreateText,
  presentTicketsDepsText,
  presentTicketsForkIdText,
  presentTicketsHistoryText,
  presentTicketsInitText,
  presentTicketsListText,
  presentTicketsShowText,
  presentTicketsStatusText,
  presentTicketsSyncText,
} from "./cli/presenters.ts";
import {
  attachmentFailurePayloadSchema,
  attachmentInputSchema,
  attachmentOutputSchema,
  cliFailurePayloadSchema,
  closeInputSchema,
  closeOutputSchema,
  createInputSchema,
  createOutputSchema,
  daemonFailurePayloadSchema,
  daemonRestartInputSchema,
  daemonStartInputSchema,
  daemonStatusInputSchema,
  daemonStatusOutputSchema,
  daemonStopInputSchema,
  daemonStopOutputSchema,
  doctorInputSchema,
  doctorOutputSchema,
  entryInputSchema,
  entryOutputSchema,
  exportInputSchema,
  exportOutputSchema,
  gcInputSchema,
  gcOutputSchema,
  interruptInputSchema,
  interruptOutputSchema,
  invokeAcceptedOutputSchema,
  invokeCompletedOutputSchema,
  invokeInputSchema,
  killInputSchema,
  ledgerInputSchema,
  ledgerOutputSchema,
  listInputSchema,
  listOutputSchema,
  logsInputSchema,
  milestoneControlRecordSchema,
  milestoneRecordSchema,
  modelsInputSchema,
  modelsOutputSchema,
  notFoundFailurePayloadSchema,
  quotaInputSchema,
  quotaOutputSchema,
  sendInputSchema,
  sessionStatusOutputSchema,
  setupFailurePayloadSchema,
  setupInputSchema,
  setupOutputSchema,
  statusInputSchema,
  ticketBatchFailurePayloadSchema,
  ticketFailurePayloadSchema,
  ticketsBatchInputSchema,
  ticketsBatchOutputSchema,
  ticketsCheckInputSchema,
  ticketsCheckOutputSchema,
  ticketsCreateInputSchema,
  ticketsCreateOutputSchema,
  ticketsDepsInputSchema,
  ticketsDepsOutputSchema,
  ticketsForkIdInputSchema,
  ticketsForkIdOutputSchema,
  ticketsHistoryInputSchema,
  ticketsHistoryOutputSchema,
  ticketsInitInputSchema,
  ticketsInitOutputSchema,
  ticketsListInputSchema,
  ticketsListOutputSchema,
  ticketsShowInputSchema,
  ticketsShowOutputSchema,
  ticketsStatusInputSchema,
  ticketsStatusOutputSchema,
  ticketsSyncInputSchema,
  ticketsSyncOutputSchema,
  toolInputSchema,
  toolOutputSchema,
  toolsInputSchema,
  toolsOutputSchema,
  transcriptInputSchema,
  transcriptOutputSchema,
  turnStatusOutputSchema,
  turnsInputSchema,
  turnsOutputSchema,
  waitInputSchema,
  waitOutputSchema,
} from "./cli/schemas.ts";
import { toSafeTextLines, toSingleSafeLine } from "./cli/text-helpers.ts";
import {
  isStarClientError,
  type NodeSetupResult,
  type StarClientError,
} from "./client/index.ts";
import { inspectManagedCallerEnv } from "./shared/env.ts";

function formatDispatchOriginLabel(origin: DispatchOrigin): string {
  return origin.turnId !== undefined
    ? `${origin.sessionId}/${origin.turnId}`
    : `${origin.sessionId} (turn unknown)`;
}

function formatDispatchOriginLines(
  origin: DispatchOrigin | undefined,
  label = "DispatchOrigin",
): string[] {
  return origin !== undefined
    ? [`${label}: ${formatDispatchOriginLabel(origin)}`]
    : [];
}

function extractTopLevelCommandToken(
  args: readonly string[],
): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") {
      return args[i + 1];
    }
    if (token === "--output") {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      continue;
    }
    return token;
  }
  return undefined;
}

function isRestrictedManagedCommand(command: string): boolean {
  return (
    command === "setup" || command === "daemon" || /^daemon[A-Z]/u.test(command)
  );
}

function isTicketsCommandId(command: string): boolean {
  return command === "tickets" || /^tickets[A-Z]/u.test(command);
}

function formatRequestedTargetSummary(
  target: ExecutionTarget,
  effortSelection: string,
): string {
  const effortLabel =
    target.effort !== undefined ? `effort=${target.effort}` : "effort=default";
  return `${target.harness}/${target.model} ${effortLabel} (effortSelection=${effortSelection})`;
}

function formatSessionFollowUpLine(session: AgentSession): string {
  const isOpen = session.lifecycle === "open";
  const hasActiveTurn =
    session.latestTurnStatus !== undefined &&
    !isTerminalTurnStatus(session.latestTurnStatus);
  const activeTurnLabel = hasActiveTurn
    ? `${session.latestTurnStatus!}(${session.latestTurnId ?? "-"})`
    : "none";

  if (!isOpen) {
    const recLabel =
      session.turnCount > 0 ? String(session.nativeContextRecoverable) : "n/a";
    return `FollowUp: unavailable (open=false, lifecycle=${session.lifecycle}, activeTurn=${activeTurnLabel}, latestTurnStatus=${session.latestTurnStatus ?? "none"}, nativeContextRecoverable=${recLabel}, turnCount=${String(session.turnCount)}; start a new session with 'star invoke' or 'star create')`;
  }
  if (session.turnCount === 0) {
    return `FollowUp: ready_for_first_turn (open=true, activeTurn=none, turnCount=0, nativeContextRecoverable=n/a; session has not started yet — send the first turn with 'star send ${session.sessionId}')`;
  }
  if (hasActiveTurn) {
    return `FollowUp: blocked_active_turn (open=true, activeTurn=${activeTurnLabel}, nativeContextRecoverable=${String(session.nativeContextRecoverable)}; wait with 'star wait ${session.latestTurnId ?? session.sessionId}' before sending another turn)`;
  }
  if (session.nativeContextRecoverable) {
    return `FollowUp: recoverable (open=true, activeTurn=none, latestTurnStatus=${session.latestTurnStatus ?? "none"}, nativeContextRecoverable=true; ready for follow-up with 'star send ${session.sessionId}')`;
  }
  return `FollowUp: unrecoverable (open=true, activeTurn=none, latestTurnStatus=${session.latestTurnStatus ?? "none"}, nativeContextRecoverable=false; native context cannot be recovered for 'star send', start a new session with 'star invoke' or 'star create')`;
}

function formatObservedTargetLabel(observed: ObservedTarget): string {
  const parts: string[] = [];
  if (observed.provider !== undefined) {
    parts.push(`provider=${observed.provider}`);
  }
  if (observed.model !== undefined) {
    parts.push(`model=${observed.model}`);
  }
  parts.push(`effort=${observed.effort ?? "unobserved"}`);
  if (observed.harnessVersion !== undefined) {
    parts.push(`version=${observed.harnessVersion}`);
  }
  if (observed.nativeSessionId !== undefined && parts.length === 1) {
    parts.push(`nativeSessionId=${observed.nativeSessionId}`);
  }
  return parts.join(" ");
}

function formatTargetObservationLines(options: {
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly showUnobservedWhenMissing?: boolean | undefined;
}): string[] {
  const lines: string[] = [];
  const effectiveObserved =
    options.observedTarget ?? options.targetDivergence?.observed;
  if (effectiveObserved !== undefined) {
    const label = formatObservedTargetLabel(effectiveObserved);
    if (label.length > 0) {
      lines.push(`ObservedTarget: ${toSingleSafeLine(label, label)}`);
    }
  } else if (options.showUnobservedWhenMissing) {
    lines.push("ObservedTarget: unobserved");
  }
  if (options.targetDivergence !== undefined) {
    const { requested, observed, reason } = options.targetDivergence;
    const reqEffort =
      requested.effort !== undefined ? ` effort=${requested.effort}` : "";
    const obsLabel = formatObservedTargetLabel(observed);
    const reasonTag = reason !== undefined ? ` (${reason})` : "";
    lines.push(
      toSingleSafeLine(
        `WARNING: Target diverged${reasonTag}: requested=${requested.harness}/${requested.model}${reqEffort} observed=${obsLabel}`,
        "WARNING: Harness diverged from requested target.",
      ),
    );
  }
  return lines;
}

const STAR_NOT_FOUND_HINTS = {
  sessionOrTurn:
    "Run 'star list' (for sessions) or 'star turns <sessionId>' (for turns) to inspect valid IDs.",
  session: "Run 'star list' to inspect valid session IDs on this node.",
  toolCall:
    "Run 'star tools <id>' to inspect valid tool call IDs for the session or turn.",
  transcriptEntry:
    "Run 'star transcript <id>' to inspect valid transcript entry IDs.",
  attachment:
    "Run 'star transcript <id>' or 'star entry <entryId>' to inspect attachment IDs.",
} as const;

const STAR_FAILURE_NEXT_STEPS: Readonly<Record<string, string>> = {
  NODE_CONFIG_MISSING:
    "Run 'star setup --hub-url <url> --token-stdin' (or 'star setup --node-name <name>' / 'star setup --no-hub') to initialize config.json.",
  NODE_CONFIG_CORRUPT:
    "Fix or re-write config.json via 'star setup --hub-url <url> --token-stdin' (or '--no-hub'), then run 'star setup --apply'.",
  HUB_SWITCH_BLOCKED:
    "Close all open archived sessions, reclaim retained archived worktrees, and resume/drain pending archive uploads to the original Hub before switching (or update the token for the original Hub directly).",
  UNAPPLIED_NODE_CONFIG:
    "Run 'star setup --apply' or 'star daemon restart' to activate the updated config.json.",
  NODE_ALREADY_INITIALIZED:
    "Omit '--node-name' or match the existing initialized node ID shown by 'star daemon status'.",
  EMPTY_SETUP_OPTIONS:
    "Pass '--hub-url <url> --token-stdin', '--no-hub', '--node-name <name>', or '--apply' (run 'star setup --help' for examples).",
  CONFLICTING_SETUP_OPTIONS:
    "Run 'star setup --help' and separate mutually exclusive flags (`--apply`, `--no-hub`, `--hub-url`).",
  MISSING_HUB_AUTH_PAIR: "Pass '--hub-url <url>' and '--token-stdin' together.",
  INCOMPLETE_HUB_ENV_PAIR:
    "Export both STAR_HUB_INGEST_URL and STAR_HUB_INGEST_TOKEN together (or unset both to use persisted config / local_only).",
  INVALID_HUB_URL:
    "Provide a valid http(s) Hub URL in '--hub-url' or STAR_HUB_INGEST_URL.",
  INVALID_INGEST_TOKEN:
    "Provide a valid non-empty ingest token via '--token-stdin' or STAR_HUB_INGEST_TOKEN.",
  INVALID_HUB_INGEST_TOKEN:
    "Provide a valid non-empty ingest token in STAR_HUB_INGEST_TOKEN.",
  ARCHIVE_DESTINATION_CONFLICT:
    "Align or unset conflicting STAR_HUB_INGEST_URL / STAR_HUB_INGEST_TOKEN, or run 'star setup' and 'star setup --apply'.",
  HARNESS_NOT_FOUND:
    "Run 'star doctor' and 'star models' to inspect installed harnesses on this node.",
  MODEL_NOT_FOUND:
    "Run 'star models' (or 'star models --harness <harness>') to list enabled models.",
  EFFORT_UNSUPPORTED:
    "Run 'star models --harness <harness>' to check supported efforts, then retry with a valid '--effort' or omit it.",
  CAPACITY_EXCEEDED:
    "Wait for active turns with 'star wait' or run 'star gc' after turns settle before dispatching more.",
  CONTEXT_UNRECOVERABLE:
    "Run 'star status <sessionId>' to inspect the failure, or start a new session with 'star invoke' / 'star create'.",
  SESSION_CLOSED:
    "Inspect history with 'star status <sessionId>' / 'star logs <sessionId>', or start a new session with 'star invoke' / 'star create'.",
  ACTIVE_TURN_RUNNING:
    "Wait for the active turn with 'star wait <sessionId>' or stop it with 'star interrupt <sessionId>' / 'star close <sessionId> --force'.",
  SHARED_WORKER_FORCE_CLOSE_REFUSED:
    "Wait for concurrent turns on the shared worker to settle or finish before retrying 'star close --force' / 'star kill'.",
  WORKSPACE_UNAVAILABLE:
    "Verify the workspace path still exists or check 'star status <sessionId>'; start a new session if the directory was removed.",
  WORKTREES_DIR_OWNED_BY_OTHER_NODE:
    "Check 'STAR_WORKTREES_DIR' / 'STAR_STATE_DIR' so each node directory uses its own worktrees directory.",
  NOT_A_GIT_REPOSITORY:
    "Run inside a Git repository with at least one commit or pass '--workspace inherit'.",
  NO_BASE_COMMIT:
    "Create an initial Git commit before using '--workspace worktree', or pass '--workspace inherit'.",
  INVALID_CWD:
    "Pass a valid existing directory for '--cwd' (committed in HEAD when using '--workspace worktree').",
  IDEMPOTENCY_CONFLICT:
    "Pass a new '--request-id' for changed parameters, or repeat the identical parameters to reuse the original receipt.",
  NO_TURNS_IN_SESSION:
    "Dispatch a turn with 'star send <sessionId>' or check session turns via 'star turns <sessionId>'.",
  TURN_SESSION_MISMATCH:
    "Verify the owning session via 'star status <turnId>' and pass the matching ID.",
  TOOL_CALL_TURN_MISMATCH:
    "Run 'star tools <sessionId>' to locate the call's turn, or inspect with 'star tool <sessionId> <toolCallId>'.",
  ENTRY_SESSION_MISMATCH:
    "Retry 'star entry <entryId>' without '--session' or inspect 'star transcript <sessionId>'.",
  ATTACHMENT_SESSION_MISMATCH:
    "Retry 'star attachment <attachmentId>' without '--session' or inspect 'star transcript <sessionId>'.",
  EXTERNAL_REFERENCE_ONLY:
    "Inspect reference metadata with '--output structured' or retrieve the file directly on the source node.",
  ATTACHMENT_BYTES_MISSING:
    "Inspect 'star entry' / 'star transcript' for reference metadata; this local copy has no stored bytes.",
  INVALID_CURSOR:
    "Omit '--cursor' to start from the first page, or pass a 'nextCursor' token returned by the previous page verbatim.",
  CONFLICTING_OPTIONS:
    "Check command usage with '--help' and remove mutually exclusive options.",
  INVALID_ARGUMENT:
    "Check field constraints with '<command> --schema=input' or '--help'.",
  EXPORT_DESTINATION_EXISTS:
    "Pass a fresh '--out' directory (or clear existing 'archive.jsonl', 'transcript.jsonl', and 'attachments/' there) and retry.",
  EXPORT_INCOMPLETE:
    "Inspect incomplete turns or gaps with 'star status <sessionId>' / 'star turns <sessionId>', or re-run without '--strict'.",
  OPERATION_ABORTED:
    "Re-run 'star status <id>' to check current state and resume waiting if needed.",
  MANAGED_RECURSION_FORBIDDEN:
    "Do not invoke 'star' inside a managed sub-agent session; report results back to the outer caller.",
  DAEMON_STOP_BLOCKED_ACTIVE_TURNS:
    "Settle running turns with 'star wait' or stop them with 'star interrupt' / 'star kill <sessionId>' before stopping the daemon.",
  DAEMON_STOP_BLOCKED_UNKNOWN_TURNS:
    "Run 'star wait' or 'star doctor' to reconcile unverified turns before stopping the daemon.",
  DAEMON_SHUTTING_DOWN:
    "Wait briefly for the daemon shutdown to finish, then retry.",
  DAEMON_UNRESPONSIVE:
    "Inspect 'star daemon status' and restart cleanly via 'star daemon restart' once turns settle.",
  DAEMON_TRANSPORT_FAILED:
    "Check 'star daemon status' and socket permissions, or restart cleanly via 'star daemon restart'.",
  DAEMON_NOT_RUNNING:
    "Run 'star daemon start' (or run an active command such as 'star doctor') if you need a live daemon.",
  PROTOCOL_INCOMPATIBLE:
    "Restart the daemon with 'star daemon restart' (after active turns settle) so CLI and daemon versions match.",
  SOCKET_OWNED_BY_OTHER_NODE:
    "Use a distinct 'STAR_STATE_DIR' / 'STAR_SOCKET_PATH' for each node identity.",
  SOCKET_OCCUPIED_NON_STAR:
    "Stop the unrelated process holding 'STAR_SOCKET_PATH' or choose another socket path.",
  NODE_IDENTITY_CONFLICT:
    "Ensure 'STAR_STATE_DIR' and 'STAR_NODE_NAME' match the node initialized in that directory.",
  LEGACY_STATE_DIR_UNSUPPORTED:
    "Use a fresh STAR_STATE_DIR (default <xdgData>/star-v3). Upgrade order: finish active turns, worktrees, and pending archive uploads with your previous Star installation (0.2.0 or development v2) and stop old daemon/Hub -> deploy new Hub with fresh STAR_HUB_DB_PATH (/data/hub-v3.sqlite) -> start new node with fresh STAR_STATE_DIR and configure reporting -> switch to new star-hub.",
  STATE_DIR_GENERATION_MISMATCH:
    "Use a fresh STAR_STATE_DIR (default <xdgData>/star-v3); refusing to modify an incompatible storage generation.",
  STATE_DIR_ALREADY_MANAGED:
    "Wait for the existing daemon startup or target its active state directory.",
  INVALID_STATE_DIR:
    "Set 'STAR_STATE_DIR' to a writable, non-symlink directory owned by your user.",
};

function resolveStarFailureNextStep(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
}): string | undefined {
  if (payload.recommendedAction !== undefined) {
    return payload.recommendedAction;
  }
  if (payload.code === "CONTEXT_UNRECOVERABLE" && payload.sessionId) {
    return `Run 'star status ${payload.sessionId}' to inspect the failure, or start a new session with 'star invoke' / 'star create'.`;
  }
  if (payload.code === "SESSION_CLOSED" && payload.sessionId) {
    return `Inspect history with 'star status ${payload.sessionId}' / 'star logs ${payload.sessionId}', or start a new session with 'star invoke' / 'star create'.`;
  }
  if (payload.code === "ACTIVE_TURN_RUNNING" && payload.sessionId) {
    return payload.turnId !== undefined
      ? `Wait for turn ${payload.turnId} with 'star wait ${payload.turnId}' or stop it with 'star interrupt ${payload.turnId}' / 'star close ${payload.sessionId} --force'.`
      : `Wait with 'star wait ${payload.sessionId}' or stop it with 'star close ${payload.sessionId} --force'.`;
  }
  if (payload.code in STAR_FAILURE_NEXT_STEPS) {
    return STAR_FAILURE_NEXT_STEPS[payload.code];
  }
  if (payload.code.endsWith("_NOT_FOUND")) {
    return STAR_NOT_FOUND_HINTS.sessionOrTurn;
  }
  if (payload.code.includes("CURSOR")) {
    return STAR_FAILURE_NEXT_STEPS.INVALID_CURSOR;
  }
  if (payload.code.includes("SYMLINK")) {
    return "Choose a real, non-symlink destination path without symlink parent directories.";
  }
  return undefined;
}

function createStarNotFoundTextFormatter(hint: string) {
  return (payload: { readonly id: string; readonly message: string }) => {
    const base = toSingleSafeLine(payload.message, "Not found.");
    const withId = base.includes(payload.id) ? base : `${base} (${payload.id})`;
    return text.line(
      toSingleSafeLine(`${withId} Next: ${hint}`, `${base} Next: ${hint}`),
    );
  };
}

function formatReplyDeliveryLine(
  replyDeliveryStatus: ReplyDeliveryStatus,
  replyDeliveryDetail?: string,
): string {
  return replyDeliveryDetail !== undefined
    ? `ReplyDelivery: ${replyDeliveryStatus} - ${toSingleSafeLine(replyDeliveryDetail, replyDeliveryDetail)}`
    : `ReplyDelivery: ${replyDeliveryStatus}`;
}

function formatTranscriptGapLine(
  hasTranscriptGap: boolean,
  observationGaps?: readonly ObservationGap[],
): string {
  if (observationGaps === undefined || observationGaps.length === 0) {
    return `TranscriptGap: ${String(hasTranscriptGap)}`;
  }
  const summary = observationGaps
    .map(
      (g) =>
        `${g.scope}:${g.code}(${toSingleSafeLine(g.message, g.code)}${g.omittedBytes !== undefined ? `, omittedBytes=${String(g.omittedBytes)}` : ""})`,
    )
    .join("; ");
  return `TranscriptGap: ${String(hasTranscriptGap)} (${summary})`;
}

function formatArchiveNoticeLines(archiveNotice?: ArchiveNotice): string[] {
  if (archiveNotice === undefined) {
    return [];
  }
  return [
    `ArchiveNotice: [${archiveNotice.code}] queued=${String(archiveNotice.queued)} ${toSingleSafeLine(archiveNotice.message, archiveNotice.message)}`,
  ];
}

function formatTurnOutcomeFailureText(payload: {
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
  readonly status?: string | undefined;
  readonly replyDeliveryStatus?: ReplyDeliveryStatus | undefined;
  readonly replyDeliveryDetail?: string | undefined;
  readonly hasTranscriptGap?: boolean | undefined;
  readonly observationGaps?: readonly ObservationGap[] | undefined;
  readonly archiveMode?: AgentSession["archiveMode"] | undefined;
  readonly archiveSync?: SessionArchiveSyncStatus | undefined;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly archiveNotice?: ArchiveNotice | undefined;
  readonly message: string;
}) {
  const turnTarget = payload.turnId ?? "<turnId>";
  const sessionSuffix =
    payload.sessionId !== undefined ? ` (session ${payload.sessionId})` : "";
  const lines: [string, ...string[]] = [
    toSingleSafeLine(
      `Turn ${payload.turnId ?? ""} (${payload.status ?? "failed"}): ${payload.message}`,
      "Turn failed.",
    ),
  ];
  if (payload.replyDeliveryStatus !== undefined) {
    lines.push(
      formatReplyDeliveryLine(
        payload.replyDeliveryStatus,
        payload.replyDeliveryDetail,
      ),
    );
  }
  if (payload.hasTranscriptGap !== undefined) {
    lines.push(
      formatTranscriptGapLine(
        payload.hasTranscriptGap,
        payload.observationGaps,
      ),
    );
  }
  if (payload.archiveSync !== undefined) {
    lines.push(
      `ArchiveSync: ${formatSessionArchiveSyncSummary(payload.archiveMode ?? payload.archiveSync.archiveMode, payload.archiveSync)}`,
    );
  }
  lines.push(
    ...formatArchiveNoticeLines(payload.archiveNotice),
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
    `Next: Inspect diagnostics with 'star status ${turnTarget}' or 'star logs ${turnTarget}'${sessionSuffix}.`,
  );
  return text.lines(lines);
}

function buildWorkspaceStatusLines(
  ws: Workspace,
  label = "Workspace",
): string[] {
  const lines: string[] = [
    `${label}: mode=${ws.mode} cwd=${ws.effectiveCwd} worktreeRetained=${String(ws.worktreeRetained)} keepWorktree=${String(ws.keepWorktree)}`,
  ];
  if (ws.worktreePath !== undefined) {
    lines.push(`WorktreePath: ${ws.worktreePath}`);
  }
  if (ws.baseCommit !== undefined) {
    lines.push(`BaseCommit: ${ws.baseCommit}`);
  }
  if (ws.creatorSessionId !== undefined) {
    lines.push(`CreatorSession: ${ws.creatorSessionId}`);
  }
  if (ws.activeUserSessionIds !== undefined) {
    lines.push(
      `ActiveUsers: ${ws.activeUserSessionIds.length > 0 ? ws.activeUserSessionIds.join(",") : "(none)"}`,
    );
  }
  if (ws.reclamation !== undefined) {
    lines.push(
      `ReclamationHistory (historical evidence, not live Git state): reclaimedAt=${ws.reclamation.reclaimedAt} commitHash=${ws.reclamation.commitHash} preservedGitRef=${ws.reclamation.preservedGitRef}`,
    );
  }
  return lines;
}

function formatSessionArchiveSyncSummary(
  archiveMode: AgentSession["archiveMode"],
  sync: SessionArchiveSyncStatus | undefined,
): string {
  if (sync === undefined) {
    return archiveMode;
  }
  if (sync.state === "local_only") {
    return "local_only (session-wide)";
  }
  const nodeContact = sync.lastNodeContactAt ?? sync.lastSyncAt;
  if (sync.state === "pending") {
    const parts = [
      "session-wide",
      `count=${String(sync.pendingCount)}`,
      `bytes=${String(sync.pendingBytes)}`,
      ...(sync.authState !== undefined && sync.authState !== "ok"
        ? [`auth=${sync.authState}`]
        : []),
      ...(nodeContact !== undefined
        ? [`lastNodeContactAt=${nodeContact}`]
        : []),
      ...(sync.lastSyncError !== undefined
        ? [`error=${toSingleSafeLine(sync.lastSyncError, sync.lastSyncError)}`]
        : []),
    ];
    return `pending (${parts.join(", ")})`;
  }
  return `confirmed (session-wide${nodeContact !== undefined ? `, lastNodeContactAt=${nodeContact}` : ""})`;
}

function formatFailureTextString(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
}): string {
  const nextStep = resolveStarFailureNextStep(payload);
  const actionSuffix = nextStep !== undefined ? ` Next: ${nextStep}` : "";
  return toSingleSafeLine(
    `[${payload.code}] ${payload.message}${actionSuffix}`,
    "Request failed.",
  );
}

function toStringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return undefined;
    }
    result[key] = entry;
  }
  return result;
}

function buildTicketFailurePayload(failure: {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}) {
  const details = failure.details ?? {};
  const refToTicketId = toStringRecord(details.refToTicketId);
  const archiveStatusParsed = ticketArchiveStatusSchema.safeParse(
    details.archiveStatus,
  );
  const archiveNoticeParsed = archiveNoticeSchema.safeParse(
    details.archiveNotice,
  );
  return {
    code: failure.code,
    message: failure.message,
    ...(typeof details.configPath === "string"
      ? { configPath: details.configPath }
      : {}),
    ...(typeof details.ticketGraphId === "string"
      ? { ticketGraphId: details.ticketGraphId }
      : {}),
    ...(typeof details.ticketId === "string"
      ? { ticketId: details.ticketId }
      : {}),
    ...(typeof details.filePath === "string"
      ? { filePath: details.filePath }
      : {}),
    ...(typeof details.field === "string" ? { field: details.field } : {}),
    ...(Array.isArray(details.cyclePath) &&
    details.cyclePath.length >= 2 &&
    details.cyclePath.every((entry) => typeof entry === "string")
      ? { cyclePath: details.cyclePath }
      : {}),
    ...(typeof details.fileWritten === "boolean"
      ? { fileWritten: details.fileWritten }
      : {}),
    ...(typeof details.historyRecorded === "boolean"
      ? { historyRecorded: details.historyRecorded }
      : {}),
    ...(archiveStatusParsed.success
      ? { archiveStatus: archiveStatusParsed.data }
      : {}),
    ...(archiveNoticeParsed.success
      ? { archiveNotice: archiveNoticeParsed.data }
      : {}),
    ...(typeof details.historyGap === "object" &&
    details.historyGap !== null &&
    "code" in details.historyGap &&
    typeof details.historyGap.code === "string" &&
    "message" in details.historyGap &&
    typeof details.historyGap.message === "string"
      ? {
          historyGap: {
            code: details.historyGap.code,
            message: details.historyGap.message,
          },
        }
      : {}),
    ...(refToTicketId !== undefined ? { refToTicketId } : {}),
    ...(Array.isArray(details.items) ? { items: details.items } : {}),
    ...(Array.isArray(details.issues) ? { issues: details.issues } : {}),
  };
}

function mapTicketCommandFailure<
  TManaged,
  TUnsupported,
  TConflict,
  TStorage,
  TRejected,
  TNotFound = TRejected,
>(
  failure: TicketsCliFailure,
  outcome: {
    readonly failure: {
      readonly managedForbidden: (payload: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly notFound?: (
        payload: ReturnType<typeof buildTicketFailurePayload>,
      ) => TNotFound;
      readonly unsupportedFormat: (
        payload: ReturnType<typeof buildTicketFailurePayload>,
      ) => TUnsupported;
      readonly conflict: (
        payload: ReturnType<typeof buildTicketFailurePayload>,
      ) => TConflict;
      readonly storageError: (
        payload: ReturnType<typeof buildTicketFailurePayload>,
      ) => TStorage;
      readonly rejected: (
        payload: ReturnType<typeof buildTicketFailurePayload>,
      ) => TRejected;
    };
  },
): TManaged | TNotFound | TUnsupported | TConflict | TStorage | TRejected {
  const payload = buildTicketFailurePayload(failure);
  switch (failure.category) {
    case "managed_forbidden":
      return outcome.failure.managedForbidden({
        code: failure.code,
        message: failure.message,
      });
    case "not_found":
      return outcome.failure.notFound !== undefined
        ? outcome.failure.notFound(payload)
        : outcome.failure.rejected(payload);
    case "unsupported_format":
      return outcome.failure.unsupportedFormat(payload);
    case "state_conflict":
      return outcome.failure.conflict(payload);
    case "storage_error":
      return outcome.failure.storageError(payload);
    case "invalid_argument":
      return outcome.failure.rejected(payload);
  }
}

function formatTicketFailurePayloadText(
  payload: Parameters<typeof formatFailureTextString>[0] &
    Parameters<typeof formatTicketFailureText>[1],
) {
  return formatTicketFailureText(formatFailureTextString(payload), payload);
}

function formatFailureTextLine(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly turnId?: string | undefined;
}) {
  return text.line(formatFailureTextString(payload));
}

function buildDaemonFailurePayload(
  failure: Pick<StarClientError, "code" | "message" | "details">,
) {
  const details = failure.details ?? {};
  const pid =
    typeof details.pid === "number"
      ? details.pid
      : typeof details.ownerPid === "number"
        ? details.ownerPid
        : undefined;
  const nodeId =
    typeof details.nodeId === "string"
      ? details.nodeId
      : typeof details.ownerNodeId === "string"
        ? details.ownerNodeId
        : typeof details.persistedNodeId === "string"
          ? details.persistedNodeId
          : undefined;
  const daemonInstanceId =
    typeof details.daemonInstanceId === "string"
      ? details.daemonInstanceId
      : typeof details.ownerDaemonInstanceId === "string"
        ? details.ownerDaemonInstanceId
        : undefined;
  const protocolVersion =
    typeof details.actualProtocolVersion === "number"
      ? details.actualProtocolVersion
      : undefined;
  const expectedProtocolVersion =
    typeof details.expectedProtocolVersion === "number"
      ? details.expectedProtocolVersion
      : undefined;
  const ipcEndpoint =
    typeof details.ipcEndpoint === "string" ? details.ipcEndpoint : undefined;
  const ownerIpcEndpoint =
    typeof details.ownerIpcEndpoint === "string"
      ? details.ownerIpcEndpoint
      : undefined;
  const configPath =
    typeof details.configPath === "string" ? details.configPath : undefined;
  const recommendedAction =
    typeof details.recommendedAction === "string"
      ? details.recommendedAction
      : undefined;
  const blockingTurns = Array.isArray(details.blockingTurns)
    ? (details.blockingTurns as DaemonStopBlocker[])
    : undefined;

  return {
    code: failure.code,
    message: failure.message,
    ...(pid !== undefined ? { pid } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
    ...(daemonInstanceId !== undefined ? { daemonInstanceId } : {}),
    ...(protocolVersion !== undefined ? { protocolVersion } : {}),
    ...(expectedProtocolVersion !== undefined
      ? { expectedProtocolVersion }
      : {}),
    ...(ipcEndpoint !== undefined ? { ipcEndpoint } : {}),
    ...(ownerIpcEndpoint !== undefined ? { ownerIpcEndpoint } : {}),
    ...(configPath !== undefined ? { configPath } : {}),
    ...(recommendedAction !== undefined ? { recommendedAction } : {}),
    ...(blockingTurns !== undefined ? { blockingTurns } : {}),
  };
}

function formatDaemonFailureText(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
  readonly blockingTurns?: readonly DaemonStopBlocker[] | undefined;
}) {
  const headline = formatFailureTextString(payload);
  if (
    payload.blockingTurns === undefined ||
    payload.blockingTurns.length === 0
  ) {
    return text.line(headline);
  }
  const lines: [string, ...string[]] = [headline];
  for (const blocker of payload.blockingTurns) {
    const reasonPart =
      blocker.reason !== undefined ? ` reason=${blocker.reason}` : "";
    const detailPart =
      blocker.detail !== undefined
        ? ` detail=${toSingleSafeLine(blocker.detail, blocker.detail)}`
        : "";
    lines.push(
      `Blocker: session=${blocker.sessionId} turn=${blocker.turnId} status=${blocker.status}${reasonPart}${detailPart}`,
    );
  }
  return text.lines(lines);
}

function classifyDaemonFailureVariant(
  failure: Pick<StarClientError, "category" | "code">,
):
  | "managedForbidden"
  | "protocolIncompatible"
  | "addressInUse"
  | "nodeConflict"
  | "configConflict"
  | "blocked"
  | "unresponsive"
  | "rejected" {
  if (failure.category === "managed_forbidden") {
    return "managedForbidden";
  }
  if (failure.code === "PROTOCOL_INCOMPATIBLE") {
    return "protocolIncompatible";
  }
  if (
    failure.code === "SOCKET_OWNED_BY_OTHER_NODE" ||
    failure.code === "SOCKET_OCCUPIED_NON_STAR"
  ) {
    return "addressInUse";
  }
  if (failure.category === "node_conflict") {
    return "nodeConflict";
  }
  if (failure.category === "config_conflict") {
    return "configConflict";
  }
  if (
    failure.code === "DAEMON_STOP_BLOCKED_ACTIVE_TURNS" ||
    failure.code === "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS" ||
    failure.code === "DAEMON_SHUTTING_DOWN"
  ) {
    return "blocked";
  }
  if (
    failure.code === "DAEMON_UNRESPONSIVE" ||
    failure.category === "transport_failed"
  ) {
    return "unresponsive";
  }
  return "rejected";
}

function mapDaemonCommandFailure<
  TManaged,
  TUnresponsive,
  TAddressInUse,
  TNodeConflict,
  TProtocolIncompatible,
  TRejected,
  TBlocked = TRejected,
  TConfigConflict = TRejected,
>(
  failure: Extract<DaemonCommandResult, { readonly kind: "failure" }>,
  outcome: {
    readonly failure: {
      readonly managedForbidden: (p: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly unresponsive: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TUnresponsive;
      readonly addressInUse: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TAddressInUse;
      readonly nodeConflict: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TNodeConflict;
      readonly protocolIncompatible: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TProtocolIncompatible;
      readonly blocked?: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TBlocked;
      readonly configConflict?: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TConfigConflict;
      readonly rejected: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TRejected;
    };
  },
):
  | TManaged
  | TUnresponsive
  | TAddressInUse
  | TNodeConflict
  | TProtocolIncompatible
  | TBlocked
  | TConfigConflict
  | TRejected {
  const variant = classifyDaemonFailureVariant(failure);
  if (variant === "managedForbidden") {
    return outcome.failure.managedForbidden({
      code: failure.code,
      message: failure.message,
    });
  }
  const payload = buildDaemonFailurePayload(failure);
  if (variant === "protocolIncompatible") {
    return outcome.failure.protocolIncompatible(payload);
  }
  if (variant === "addressInUse") {
    return outcome.failure.addressInUse(payload);
  }
  if (variant === "nodeConflict") {
    return outcome.failure.nodeConflict(payload);
  }
  if (variant === "configConflict") {
    return outcome.failure.configConflict !== undefined
      ? outcome.failure.configConflict(payload)
      : outcome.failure.rejected(payload);
  }
  if (variant === "blocked") {
    return outcome.failure.blocked !== undefined
      ? outcome.failure.blocked(payload)
      : outcome.failure.rejected(payload);
  }
  if (variant === "unresponsive") {
    return outcome.failure.unresponsive(payload);
  }
  return outcome.failure.rejected(payload);
}

function createDaemonQueryFailureDefinitions(rejectedDescription: string) {
  return {
    managedForbidden: {
      description:
        "Nested command execution from a managed sub-agent is forbidden",
      exitCode: 1,
      schema: cliFailurePayloadSchema,
    },
    aborted: {
      description: "Operation was cancelled by caller signal",
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
    unresponsive: {
      description: "Daemon connection timed out or failed to respond",
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
    addressInUse: {
      description:
        "Configured endpoint is occupied by another node or unrelated process",
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
    nodeConflict: {
      description:
        "State directory is managed on another endpoint or node identity conflicts",
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
    protocolIncompatible: {
      description:
        "Running daemon uses an incompatible local communication protocol",
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
    rejected: {
      description: rejectedDescription,
      exitCode: 1,
      schema: daemonFailurePayloadSchema,
    },
  } as const;
}

const daemonQueryFailureTextFormatters = {
  managedForbidden: formatFailureTextLine,
  aborted: formatFailureTextLine,
  unresponsive: formatFailureTextLine,
  addressInUse: formatFailureTextLine,
  nodeConflict: formatFailureTextLine,
  protocolIncompatible: formatFailureTextLine,
  rejected: formatFailureTextLine,
} as const;

function mapDaemonQueryFailure<
  TManaged,
  TAborted,
  TUnresponsive,
  TAddressInUse,
  TNodeConflict,
  TProtocolIncompatible,
  TRejected,
>(
  failure: Pick<StarClientError, "category" | "code" | "message" | "details">,
  outcome: {
    readonly failure: {
      readonly managedForbidden: (p: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly aborted: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TAborted;
      readonly unresponsive: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TUnresponsive;
      readonly addressInUse: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TAddressInUse;
      readonly nodeConflict: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TNodeConflict;
      readonly protocolIncompatible: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TProtocolIncompatible;
      readonly rejected: (
        p: ReturnType<typeof buildDaemonFailurePayload>,
      ) => TRejected;
    };
  },
) {
  if (failure.category === "aborted") {
    return outcome.failure.aborted(buildDaemonFailurePayload(failure));
  }
  return mapDaemonCommandFailure({ kind: "failure", ...failure }, outcome);
}

function buildSetupFailurePayload(
  failure: Pick<StarClientError, "code" | "message" | "details">,
) {
  const base = buildDaemonFailurePayload(failure);
  const details = failure.details ?? {};
  return {
    ...base,
    ...(typeof details.saved === "boolean" ? { saved: details.saved } : {}),
    ...(typeof details.appliedToDaemon === "boolean"
      ? { appliedToDaemon: details.appliedToDaemon }
      : {}),
    ...(typeof details.configPath === "string"
      ? { configPath: details.configPath }
      : {}),
    ...(typeof details.configDigest === "string"
      ? { configDigest: details.configDigest }
      : {}),
    ...(typeof details.currentNodeId === "string"
      ? { currentNodeId: details.currentNodeId }
      : {}),
    ...(typeof details.requestedNodeId === "string"
      ? { requestedNodeId: details.requestedNodeId }
      : {}),
    ...(typeof details.lockedHubUrl === "string"
      ? { lockedHubUrl: details.lockedHubUrl }
      : {}),
    ...(typeof details.requestedHubUrl === "string"
      ? { requestedHubUrl: details.requestedHubUrl }
      : {}),
    ...(typeof details.pendingOutboxCount === "number"
      ? { pendingOutboxCount: details.pendingOutboxCount }
      : {}),
    ...(Array.isArray(details.openSessionIds)
      ? {
          openSessionIds: details.openSessionIds.filter(
            (item): item is string => typeof item === "string",
          ),
        }
      : {}),
    ...(Array.isArray(details.pendingWorktreeSessionIds)
      ? {
          pendingWorktreeSessionIds: details.pendingWorktreeSessionIds.filter(
            (item): item is string => typeof item === "string",
          ),
        }
      : {}),
  };
}

function mapSetupCommandFailure<
  TManaged,
  TNodeConflict,
  TConfigConflict,
  TUnresponsive,
  TRejected,
>(
  failure: Extract<SetupCommandResult, { readonly kind: "failure" }>,
  outcome: {
    readonly failure: {
      readonly managedForbidden: (p: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly nodeConflict: (
        p: ReturnType<typeof buildSetupFailurePayload>,
      ) => TNodeConflict;
      readonly configConflict: (
        p: ReturnType<typeof buildSetupFailurePayload>,
      ) => TConfigConflict;
      readonly unresponsive: (
        p: ReturnType<typeof buildSetupFailurePayload>,
      ) => TUnresponsive;
      readonly rejected: (
        p: ReturnType<typeof buildSetupFailurePayload>,
      ) => TRejected;
    };
  },
): TManaged | TNodeConflict | TConfigConflict | TUnresponsive | TRejected {
  if (failure.category === "managed_forbidden") {
    return outcome.failure.managedForbidden({
      code: failure.code,
      message: failure.message,
    });
  }
  const payload = buildSetupFailurePayload(failure);
  if (failure.category === "node_conflict") {
    return outcome.failure.nodeConflict(payload);
  }
  if (failure.category === "config_conflict") {
    return outcome.failure.configConflict(payload);
  }
  if (failure.category === "transport_failed") {
    return outcome.failure.unresponsive(payload);
  }
  return outcome.failure.rejected(payload);
}

function formatSetupResultText(result: NodeSetupResult) {
  const archiveSummary =
    result.archiveMode === "hub"
      ? `hub (${result.archiveHubUrl ?? "configured"})`
      : "local_only";
  const lines: [string, ...string[]] = [
    `Node setup ${result.action} (archive=${archiveSummary}, source=${result.effectiveSource}, paused=${String(result.paused)}).`,
    `Config: ${result.configPath} (saved=${String(result.saved)}, applied=${String(result.appliedToDaemon)})`,
  ];
  if (result.nodeId !== undefined) {
    lines.push(`Node ID: ${result.nodeId}`);
  } else if (result.preConfiguredNodeId !== undefined) {
    lines.push(`Pre-configured Node ID: ${result.preConfiguredNodeId}`);
  }
  if (result.paused) {
    if (result.retainedHubUrl !== undefined) {
      lines.push(`RetainedHub: ${result.retainedHubUrl}`);
    }
    if (result.pendingOutboxCount !== undefined) {
      lines.push(`PendingArchiveUploads: ${String(result.pendingOutboxCount)}`);
    }
    if (result.activeArchivedSessionIds !== undefined) {
      lines.push(
        `ActiveArchivedSessions: ${result.activeArchivedSessionIds.length > 0 ? result.activeArchivedSessionIds.join(", ") : "none"}`,
      );
    }
    if (result.retainedArchivedWorktreeSessionIds !== undefined) {
      lines.push(
        `RetainedArchivedWorktreeSessions: ${result.retainedArchivedWorktreeSessionIds.length > 0 ? result.retainedArchivedWorktreeSessionIds.join(", ") : "none"}`,
      );
    }
  }
  lines.push(
    result.daemonRunning
      ? `Daemon: running (pid=${String(result.pid ?? "")})`
      : "Daemon: not running (not started)",
  );
  return text.lines(lines);
}

function formatDaemonStatusText(payload: DaemonStatusResult) {
  const archiveLabel =
    payload.config.archiveMode === "hub"
      ? `hub (${payload.config.archiveHubUrl ?? "configured"})`
      : "local_only";
  if (!payload.running) {
    const lines: [string, ...string[]] = [
      `Daemon: not running`,
      `Node: ${payload.nodeId ?? "(uninitialized)"}`,
      `StateDir: ${payload.stateDirRealpath}`,
      `Config: state=${payload.config.configState} archive=${archiveLabel} paused=${String(payload.config.paused ?? false)} source=${payload.config.effectiveSource}`,
    ];
    if (payload.config.configError !== undefined) {
      lines.push(
        `ConfigError: ${toSingleSafeLine(payload.config.configError, payload.config.configError)}`,
      );
    }
    if (payload.config.archiveConfigError !== undefined) {
      lines.push(
        `ArchiveConfigError: ${toSingleSafeLine(payload.config.archiveConfigError, payload.config.archiveConfigError)}`,
      );
    }
    return text.lines(lines);
  }

  const startState =
    payload.alreadyRunning === true
      ? "running (reused existing)"
      : payload.alreadyRunning === false
        ? "running (started)"
        : payload.shuttingDown === true
          ? "running (shutting down)"
          : "running";
  const lines: [string, ...string[]] = [
    `Daemon: ${startState} pid=${String(payload.pid ?? "unknown")} instance=${payload.daemonInstanceId ?? "unknown"} protocol=${String(payload.protocolVersion ?? "unknown")}`,
    `Node: ${payload.nodeId ?? "unknown"}`,
    `StateDir: ${payload.stateDirRealpath}`,
    `Config: state=${payload.config.configState} archive=${archiveLabel} paused=${String(payload.config.paused ?? false)} source=${payload.config.effectiveSource} pendingChanges=${String(payload.config.hasPendingConfigChanges)}`,
  ];
  if (payload.config.configError !== undefined) {
    lines.push(
      `ConfigError: ${toSingleSafeLine(payload.config.configError, payload.config.configError)}`,
    );
  }
  if (payload.config.archiveConfigError !== undefined) {
    lines.push(
      `ArchiveConfigError: ${toSingleSafeLine(payload.config.archiveConfigError, payload.config.archiveConfigError)}`,
    );
  }
  if (payload.runtime !== undefined) {
    lines.push(
      `Runtime: startedAt=${payload.runtime.startedAt} openSessions=${String(payload.runtime.openSessionsCount)} activeTurns=${String(payload.runtime.activeTurnsCount)} unknownTurns=${String(payload.runtime.unknownTurnsCount)} subscribers=${String(payload.runtime.activeLogSubscribers)} workers=${String(payload.runtime.managedWorkersCount)}`,
    );
    for (const blocker of payload.runtime.stopBlockers) {
      const reasonPart =
        blocker.reason !== undefined ? ` reason=${blocker.reason}` : "";
      const detailPart =
        blocker.detail !== undefined
          ? ` detail=${toSingleSafeLine(blocker.detail, blocker.detail)}`
          : "";
      lines.push(
        `StopBlocker: session=${blocker.sessionId} turn=${blocker.turnId} status=${blocker.status}${reasonPart}${detailPart}`,
      );
    }
  }
  return text.lines(lines);
}

function formatDaemonStopResultText(payload: DaemonStopResult) {
  if (payload.alreadyStopped) {
    return text.lines([
      "Daemon: already stopped",
      `Node: ${payload.nodeId ?? "(uninitialized)"}`,
      `StateDir: ${payload.stateDirRealpath}`,
    ]);
  }
  const lines: [string, ...string[]] = [
    `Daemon: stopped pid=${String(payload.pid ?? "unknown")} instance=${payload.daemonInstanceId ?? "unknown"}`,
    `Node: ${payload.nodeId ?? "unknown"}`,
    `StateDir: ${payload.stateDirRealpath}`,
  ];
  if (payload.ignoredLegacyUnknownTurns.length > 0) {
    lines.push(
      `IgnoredLegacyUnknownTurns: ${String(payload.ignoredLegacyUnknownTurns.length)} (${payload.ignoredLegacyUnknownTurnIds.join(", ")})`,
    );
  }
  return text.lines(lines);
}

function formatArchiveLabel(
  archiveMode: string,
  archiveHubUrl?: string,
): string {
  return archiveMode === "hub" && archiveHubUrl !== undefined
    ? `${archiveMode} (${archiveHubUrl})`
    : archiveMode;
}

function buildCloseSuccessText(payload: {
  readonly session: AgentSession;
  readonly worktreeRetained: boolean;
  readonly worktreePath?: string | undefined;
  readonly worktreeRetainedReason?: string | undefined;
  readonly worktreeRetainedDetail?: string | undefined;
  readonly preservedGitRef?: string | undefined;
  readonly reclamation?: WorktreeReclamationEvidence | undefined;
}) {
  const wtPath = payload.worktreePath ?? payload.session.workspace.worktreePath;
  const reclamation =
    payload.reclamation ?? payload.session.workspace.reclamation;
  const creatorSessionId = payload.session.workspace.creatorSessionId;
  const activeUserSessionIds = payload.session.workspace.activeUserSessionIds;
  return text.lines([
    `Session ${payload.session.sessionId} closed (lifecycle=${payload.session.lifecycle}, archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)}, worktreeRetained=${String(payload.worktreeRetained)}).`,
    ...(creatorSessionId !== undefined
      ? [`CreatorSession: ${creatorSessionId}`]
      : []),
    ...(activeUserSessionIds !== undefined
      ? [
          `ActiveUsers: ${activeUserSessionIds.length > 0 ? activeUserSessionIds.join(",") : "(none)"}`,
        ]
      : []),
    ...(payload.worktreeRetained && wtPath !== undefined
      ? [`WorktreePath: ${wtPath}`]
      : []),
    ...(payload.worktreeRetained && payload.worktreeRetainedReason !== undefined
      ? [`WorktreeRetainedReason: ${payload.worktreeRetainedReason}`]
      : []),
    ...(payload.worktreeRetained && payload.worktreeRetainedDetail !== undefined
      ? [
          `WorktreeRetainedDetail: ${toSingleSafeLine(payload.worktreeRetainedDetail, payload.worktreeRetainedDetail)}`,
        ]
      : []),
    ...(reclamation !== undefined
      ? [
          `ReclamationHistory (historical evidence, not live Git state): reclaimedAt=${reclamation.reclaimedAt} commitHash=${reclamation.commitHash} preservedGitRef=${reclamation.preservedGitRef}`,
        ]
      : payload.preservedGitRef !== undefined
        ? [
            `ReclamationRef (historical evidence, not live Git state): ${payload.preservedGitRef}`,
          ]
        : []),
  ]);
}

function buildAcceptedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: string;
  readonly replyDeliveryStatus: ReplyDeliveryStatus;
  readonly replyDeliveryDetail?: string | undefined;
  readonly hasTranscriptGap: boolean;
  readonly observationGaps?: readonly ObservationGap[] | undefined;
  readonly executionTarget: ExecutionTarget;
  readonly effortSelection: string;
  readonly workspace: Workspace;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly archiveMode: AgentSession["archiveMode"];
  readonly archiveHubUrl?: string | undefined;
  readonly archiveSync?: SessionArchiveSyncStatus | undefined;
  readonly archiveNotice?: ArchiveNotice | undefined;
  readonly allowNestedDispatch?: boolean | undefined;
  readonly dispatchOrigin?: DispatchOrigin | undefined;
}) {
  const nestedLabel =
    payload.allowNestedDispatch !== undefined
      ? ` | NestedDispatch: ${String(payload.allowNestedDispatch)}`
      : "";
  const lines: [string, ...string[]] = [
    `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: ${payload.status}`,
    formatReplyDeliveryLine(
      payload.replyDeliveryStatus,
      payload.replyDeliveryDetail,
    ),
    formatTranscriptGapLine(payload.hasTranscriptGap, payload.observationGaps),
    `RequestedTarget: ${formatRequestedTargetSummary(payload.executionTarget, payload.effortSelection)} | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)} | ArchiveSync: ${formatSessionArchiveSyncSummary(payload.archiveMode, payload.archiveSync)}${nestedLabel}`,
    ...formatDispatchOriginLines(payload.dispatchOrigin),
    ...formatArchiveNoticeLines(payload.archiveNotice),
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
    ...buildWorkspaceStatusLines(payload.workspace),
  ];
  return text.lines(lines);
}

function buildCompletedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly replyDeliveryStatus: ReplyDeliveryStatus;
  readonly replyDeliveryDetail?: string | undefined;
  readonly hasTranscriptGap: boolean;
  readonly observationGaps?: readonly ObservationGap[] | undefined;
  readonly executionTarget: ExecutionTarget;
  readonly effortSelection?: string | undefined;
  readonly workspace: Workspace;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly resultText?: string | undefined;
  readonly archiveMode: AgentSession["archiveMode"];
  readonly archiveHubUrl?: string | undefined;
  readonly archiveSync?: SessionArchiveSyncStatus | undefined;
  readonly archiveNotice?: ArchiveNotice | undefined;
  readonly allowNestedDispatch?: boolean | undefined;
  readonly dispatchOrigin?: DispatchOrigin | undefined;
}) {
  const nestedLabel =
    payload.allowNestedDispatch !== undefined
      ? ` | NestedDispatch: ${String(payload.allowNestedDispatch)}`
      : "";
  const header = `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: completed | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)} | ArchiveSync: ${formatSessionArchiveSyncSummary(payload.archiveMode, payload.archiveSync)}${nestedLabel}`;
  const requestedLine =
    payload.effortSelection !== undefined
      ? [
          `RequestedTarget: ${formatRequestedTargetSummary(payload.executionTarget, payload.effortSelection)}`,
        ]
      : [];
  const originLines = formatDispatchOriginLines(payload.dispatchOrigin);
  const noticeLines = formatArchiveNoticeLines(payload.archiveNotice);
  const observationLines = formatTargetObservationLines({
    observedTarget: payload.observedTarget,
    targetDivergence: payload.targetDivergence,
  });
  const workspaceLines = buildWorkspaceStatusLines(payload.workspace);
  const emptyFallback =
    payload.replyDeliveryStatus === "delivery_failed"
      ? "(Reply delivery failed; see ReplyDelivery detail above.)"
      : payload.replyDeliveryStatus === "unknown"
        ? "(Reply delivery status is unknown; cannot confirm whether harness returned a reply body.)"
        : "(No reply body returned by harness.)";
  const replyLines = toSafeTextLines(payload.resultText, emptyFallback);
  return text.lines([
    header,
    formatReplyDeliveryLine(
      payload.replyDeliveryStatus,
      payload.replyDeliveryDetail,
    ),
    formatTranscriptGapLine(payload.hasTranscriptGap, payload.observationGaps),
    ...originLines,
    ...noticeLines,
    ...requestedLine,
    ...observationLines,
    ...workspaceLines,
    ...replyLines,
  ]);
}

function presentInvokeOrSendResult<
  TAccepted,
  TCompleted,
  TConflict,
  TRejected,
  TTurnFailed,
  TManaged = never,
  TAborted = never,
>(
  result: InvokeCommandResult,
  outcome: {
    readonly data: {
      accepted: (p: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: TurnStatus;
        readonly replyDeliveryStatus: ReplyDeliveryStatus;
        readonly replyDeliveryDetail?: string;
        readonly hasTranscriptGap: boolean;
        readonly observationGaps?: ObservationGap[];
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
        readonly archiveSync?: SessionArchiveSyncStatus;
        readonly archiveNotice?: ArchiveNotice;
        readonly allowNestedDispatch: boolean;
        readonly dispatchOrigin?: DispatchOrigin;
        readonly idempotentReplay: boolean;
        readonly reused: boolean;
      }) => TAccepted;
      completed: (p: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: "completed";
        readonly replyDeliveryStatus: ReplyDeliveryStatus;
        readonly replyDeliveryDetail?: string;
        readonly hasTranscriptGap: boolean;
        readonly observationGaps?: ObservationGap[];
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly resultText?: string;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
        readonly archiveSync?: SessionArchiveSyncStatus;
        readonly archiveNotice?: ArchiveNotice;
        readonly allowNestedDispatch: boolean;
        readonly dispatchOrigin?: DispatchOrigin;
        readonly idempotentReplay: boolean;
        readonly reused: boolean;
      }) => TCompleted;
    };
    readonly failure: {
      readonly managedForbidden?: (p: {
        readonly code: string;
        readonly message: string;
      }) => TManaged;
      readonly aborted?: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId?: string;
        readonly turnId?: string;
      }) => TAborted;
      readonly conflict: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId?: string;
        readonly turnId?: string;
      }) => TConflict;
      readonly rejected: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId?: string;
        readonly turnId?: string;
      }) => TRejected;
      readonly turnFailed: (p: {
        readonly code: string;
        readonly message: string;
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: TurnStatus;
        readonly replyDeliveryStatus: ReplyDeliveryStatus;
        readonly replyDeliveryDetail?: string;
        readonly hasTranscriptGap: boolean;
        readonly observationGaps?: ObservationGap[];
        readonly archiveSync?: SessionArchiveSyncStatus;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly archiveNotice?: ArchiveNotice;
        readonly error?: TurnError;
      }) => TTurnFailed;
    };
  },
):
  | TAccepted
  | TCompleted
  | TConflict
  | TRejected
  | TTurnFailed
  | TManaged
  | TAborted {
  if (result.kind === "aborted") {
    if (outcome.failure.aborted) {
      return outcome.failure.aborted({
        code: result.code,
        message: result.message,
        ...(result.sessionId !== undefined
          ? { sessionId: result.sessionId }
          : {}),
        ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
      });
    }
    return outcome.failure.rejected({
      code: result.code,
      message: result.message,
      ...(result.sessionId !== undefined
        ? { sessionId: result.sessionId }
        : {}),
      ...(result.turnId !== undefined ? { turnId: result.turnId } : {}),
    });
  }
  if (result.kind === "rejected") {
    if (result.statusCode === 403 && outcome.failure.managedForbidden) {
      return outcome.failure.managedForbidden({
        code: result.code,
        message: result.message,
      });
    }
    if (result.statusCode === 409) {
      return outcome.failure.conflict({
        code: result.code,
        message: result.message,
        ...(result.existingSessionId !== undefined
          ? { sessionId: result.existingSessionId }
          : {}),
        ...(result.existingTurnId !== undefined
          ? { turnId: result.existingTurnId }
          : {}),
      });
    }
    return outcome.failure.rejected({
      code: result.code,
      message: result.message,
      ...(result.existingSessionId !== undefined
        ? { sessionId: result.existingSessionId }
        : {}),
      ...(result.existingTurnId !== undefined
        ? { turnId: result.existingTurnId }
        : {}),
    });
  }

  if (result.kind === "accepted_detached") {
    return outcome.data.accepted({
      sessionId: result.session.sessionId,
      turnId: result.turn.turnId,
      status: result.turn.status,
      replyDeliveryStatus: result.turn.replyDeliveryStatus,
      ...(result.turn.replyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: result.turn.replyDeliveryDetail }
        : {}),
      hasTranscriptGap: result.turn.hasTranscriptGap,
      ...(result.turn.observationGaps !== undefined
        ? { observationGaps: [...result.turn.observationGaps] }
        : {}),
      executionTarget: result.session.executionTarget,
      effortSelection: result.session.effortSelection,
      workspace: result.session.workspace,
      ...(result.turn.observedTarget !== undefined
        ? { observedTarget: result.turn.observedTarget }
        : {}),
      ...(result.turn.targetDivergence !== undefined
        ? { targetDivergence: result.turn.targetDivergence }
        : {}),
      archiveMode: result.session.archiveMode,
      ...(result.session.archiveHubUrl !== undefined
        ? { archiveHubUrl: result.session.archiveHubUrl }
        : {}),
      ...(result.archiveSync !== undefined
        ? { archiveSync: result.archiveSync }
        : {}),
      ...(result.archiveNotice !== undefined
        ? { archiveNotice: result.archiveNotice }
        : {}),
      allowNestedDispatch: result.session.allowNestedDispatch,
      ...(result.turn.dispatchOrigin !== undefined
        ? { dispatchOrigin: result.turn.dispatchOrigin }
        : {}),
      idempotentReplay: result.idempotentReplay,
      reused: result.idempotentReplay,
    });
  }

  if (result.kind === "completed") {
    return outcome.data.completed({
      sessionId: result.session.sessionId,
      turnId: result.turn.turnId,
      status: "completed",
      replyDeliveryStatus: result.turn.replyDeliveryStatus,
      ...(result.turn.replyDeliveryDetail !== undefined
        ? { replyDeliveryDetail: result.turn.replyDeliveryDetail }
        : {}),
      hasTranscriptGap: result.turn.hasTranscriptGap,
      ...(result.turn.observationGaps !== undefined
        ? { observationGaps: [...result.turn.observationGaps] }
        : {}),
      executionTarget: result.session.executionTarget,
      effortSelection: result.session.effortSelection,
      workspace: result.session.workspace,
      ...(result.turn.observedTarget !== undefined
        ? { observedTarget: result.turn.observedTarget }
        : {}),
      ...(result.turn.targetDivergence !== undefined
        ? { targetDivergence: result.turn.targetDivergence }
        : {}),
      ...(result.turn.resultText !== undefined
        ? { resultText: result.turn.resultText }
        : {}),
      archiveMode: result.session.archiveMode,
      ...(result.session.archiveHubUrl !== undefined
        ? { archiveHubUrl: result.session.archiveHubUrl }
        : {}),
      ...(result.archiveSync !== undefined
        ? { archiveSync: result.archiveSync }
        : {}),
      ...(result.archiveNotice !== undefined
        ? { archiveNotice: result.archiveNotice }
        : {}),
      allowNestedDispatch: result.session.allowNestedDispatch,
      ...(result.turn.dispatchOrigin !== undefined
        ? { dispatchOrigin: result.turn.dispatchOrigin }
        : {}),
      idempotentReplay: result.idempotentReplay,
      reused: result.idempotentReplay,
    });
  }

  const fallbackMessage =
    result.turn.status === "unknown"
      ? "Turn status is 'unknown' after daemon restart; verification required."
      : result.turn.status === "running" || result.turn.status === "stopping"
        ? `Turn interrupt requested; current status is '${result.turn.status}'.`
        : `Turn settled with status '${result.turn.status}'.`;

  return outcome.failure.turnFailed({
    code: result.turn.error?.code ?? result.turn.status,
    message: result.turn.error?.message ?? fallbackMessage,
    sessionId: result.session.sessionId,
    turnId: result.turn.turnId,
    status: result.turn.status,
    replyDeliveryStatus: result.turn.replyDeliveryStatus,
    ...(result.turn.replyDeliveryDetail !== undefined
      ? { replyDeliveryDetail: result.turn.replyDeliveryDetail }
      : {}),
    hasTranscriptGap: result.turn.hasTranscriptGap,
    ...(result.turn.observationGaps !== undefined
      ? { observationGaps: [...result.turn.observationGaps] }
      : {}),
    ...(result.archiveSync !== undefined
      ? { archiveSync: result.archiveSync }
      : {}),
    ...(result.turn.observedTarget !== undefined
      ? { observedTarget: result.turn.observedTarget }
      : {}),
    ...(result.turn.targetDivergence !== undefined
      ? { targetDivergence: result.turn.targetDivergence }
      : {}),
    ...(result.archiveNotice !== undefined
      ? { archiveNotice: result.archiveNotice }
      : {}),
    ...(result.turn.error !== undefined ? { error: result.turn.error } : {}),
  });
}

export type CliRuntime = {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string | AsyncIterable<string | Uint8Array>;
  readonly signal?: AbortSignal;
  readonly settleSignal?: AbortSignal;
  readonly waitTimeoutMs?: number;
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
};

function createStarCliContract(identity: CliCommandIdentity) {
  const define = defineCli<StarCliDependencies>();

  return define({
    root: "star",
    help: helpCapability({
      shortAlias: "-h",
      headings: {
        usage: "Usage",
        commands: "Commands",
        arguments: "Arguments",
        options: "Options",
        constraints: "Constraints",
        schema: "Contract Discovery",
        examples: "Examples",
        supplement: "Notes",
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        default: "{usage} (default: {value})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
        countExactly: "Specify exactly {count} of {fields}.",
        countAtLeast: "Specify at least {min} of {fields}.",
        countAtMost: "Specify at most {max} of {fields}.",
        effects: "{left}; {right}",
        whenOnMatch: "When {facts}, {onMatch}.",
        require: "require {fields}",
        forbid: "forbid {fields}",
        list: "{left}, {right}",
        facts: "{left} and {right}",
        present: "{field}",
        forbiddenCombination: "Cannot combine {facts}.",
      },
    }),
    version: versionCapability({
      value: text.line(`${identity.commandName} ${identity.version}`),
      description: "Print the CLI version.",
      shortAlias: "-V",
    }),
    schema: schemaCapability({
      description: text.line(
        "Inspect command directories (--schema), command summaries (<cmd> --schema), or JSON schemas (--schema=input|success:structured|failures:structured|records:structured|wire:structured).",
      ),
    }),
    usageFailureExitCode: 2,
    commands: {
      star: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Dispatch and manage local agent sessions across coding harnesses.",
        helpSupplement: text.lines([
          "Managed caller boundary:",
          "  In a managed session (`STAR_MANAGED=1` or active managed session identity), `star tickets` commands (including `star tickets --help` and `star tickets --schema`) are allowed by default for local ticket graph reads and writes without `--allow-nested-dispatch`. Session control commands require a session created with `--allow-nested-dispatch` and verifiable session credentials. `setup`, `daemon`, and `star-hub` are always rejected, and unauthorized commands or top-level discovery flags (`--help`, `--version`, `--schema`) fail before option parsing with `MANAGED_RECURSION_FORBIDDEN` (exit 1, structured JSON on stderr).",
          "",
          "Daemon activation:",
          "  Strictly passive commands (`doctor --no-refresh`, `daemon status`, `daemon stop`, and `setup`) never start a stopped daemon (`setup` hot-applies only when a daemon is already running). All other subcommands connect to or auto-start the local node daemon.",
          "",
          "Environment, output & error layering:",
          "  Node path/identity overrides: `STAR_STATE_DIR`, `STAR_WORKTREES_DIR`, `STAR_SOCKET_PATH`, `STAR_NODE_NAME`.",
          "  Archive precedence & env: each node configures at most one ingest Hub via `star setup --hub-url <url> --token-stdin` (or pauses reporting with `star setup --no-hub`). Without a persisted Hub or pause flag, starting the daemon with paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` enables ephemeral env archiving; with neither set, new sessions and ticket writes stay `local_only`. `STAR_HUB_READ_URL` / `STAR_HUB_READ_TOKEN` are completely isolated for `star-hub` queries and never affect node reporting. When caller `STAR_HUB_INGEST_*` env conflicts with the active node setting, new sessions and ticket writes proceed as `local_only` with an explicit `archiveNotice` (`queued: false`, never backfilled).",
          '  Output & errors: defaults to structured JSON (`--output structured`); pass `--output text` for human-readable output (business errors follow the active `--output` mode on stderr and exit 1, with actionable `Next:` steps in text mode). Invalid flags/arguments emit structured `usageFailure` JSON (`schemaVersion: "3"`) on stderr and exit 2 even when `--output text` is passed.',
          "  Schema discovery: root `star --schema` (or group `star daemon --schema`) returns a command directory; `star <cmd> --schema` returns a command summary; pass `--schema=input`, `--schema=success:structured`, `--schema=failures:structured`, or `--schema=wire:structured` to inspect exact JSON schemas. For streaming `logs`, `--schema=success:structured` describes stream delivery only—use `--schema=records:structured` for record items and `--schema=wire:structured` for full line-delimited JSON stream frames.",
        ]),
      },

      ...define.command("models")({
        kind: "command",
        parent: "star",
        name: "models",
        description:
          "List native models and supported efforts discovered on this node.",
        helpSupplement: text.lines([
          "Behavior:",
          "  Uses the cached directory-scoped model catalog by default (`--no-refresh` / default); pass `--refresh` to re-probe local harness binaries.",
          "  Pass `--harness <harness>` to probe and filter strictly to that single harness without starting other harnesses; scoped queries never create a full snapshot for `doctor --no-refresh` or Hub telemetry.",
          "  Connects to or auto-starts the local node daemon on demand. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory used when probing harness catalogs.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Probe and return catalog entries only for this harness without starting other harnesses.",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description: "Bypass cached catalog and re-probe local harnesses.",
          },
        },
        input: modelsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                catalog: {
                  description: "Discovered harnesses and native models",
                  exitCode: 0,
                  schema: modelsOutputSchema,
                },
              },
            },
            failures: createDaemonQueryFailureDefinitions(
              "Model catalog query failed due to invalid options or directory",
            ),
            handler: async ({ input, dependencies, outcome }) => {
              const res = await fetchModelsCatalog(dependencies, input);
              if (res.kind === "failure") {
                return mapDaemonQueryFailure(res, outcome);
              }
              return outcome.data.catalog(res.data);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  catalog: presentModelsText,
                },
                failures: daemonQueryFailureTextFormatters,
              }),
            },
          };
        },
      }),

      ...define.command("create")({
        kind: "command",
        parent: "star",
        name: "create",
        description:
          "Create an unstarted agent session with a fixed execution target and workspace.",
        fields: {
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Target harness name (e.g. codex, agy, opencode, mcode).",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Native model identifier from `star models`.",
          },
          effort: {
            kind: "valueOption",
            longOption: "--effort",
            placeholder: "effort",
            description:
              "Optional explicit reasoning effort from `star models`; omit to let the harness apply its default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description:
              "Workspace isolation mode ('worktree' checks out committed HEAD without uncommitted changes; 'inherit' runs in-place and is never deleted).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory for the session (defaults to current directory; 'worktree' requires a Git repo whose HEAD contains any relative subdir).",
          },
          allowNestedDispatch: {
            kind: "flag",
            longOption: "--allow-nested-dispatch",
            description:
              "Explicitly authorize this new session to perform nested Star session calls (defaults to false; child sessions still default to false and `star send` cannot change it).",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description:
              "Optional idempotency key retained across restarts, close, and gc; canonically scoped to {harness, model, effort, workspace, resolved cwd, allowNestedDispatch}.",
          },
        },
        helpSupplement: text.lines([
          "Workspace:",
          "  'worktree' checks out committed HEAD into a managed worktree (excluding uncommitted files; any `--cwd` subdirectory inside the repository must exist in HEAD). 'inherit' shares the directory in place and is never deleted by close, kill, or gc.",
          "",
          "Archive destination & configuration:",
          "  Binds an immutable archive destination at creation from the node's single ingest setting (later `star setup` changes never alter existing sessions). Precedence: persisted node configuration from `star setup` (`--hub-url` or `--no-hub` pause) > paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` active at daemon startup (ephemeral env archiving) > `local_only` when neither is configured. `STAR_HUB_READ_*` query variables never affect reporting.",
          "  When a caller's valid `STAR_HUB_INGEST_*` pair conflicts with the active node setting (or is omitted by an unmanaged caller against an ephemeral-env daemon), session creation proceeds strictly as `local_only` with an explicit `archiveNotice` (`queued: false`, never backfilled). Invalid/incomplete pairs or unapplied/corrupt config still fail.",
          "",
          "Idempotency & boundary:",
          "  `--request-id` receipts are preserved permanently on the node across restarts, `close`, and `gc`, fingerprinted by `{harness, model, effort, workspace, resolved cwd, allowNestedDispatch}` (excluding Git `HEAD` and caller env). Replays matching that tuple return the existing session (`reused: true`), whereas cross-operation reuse or mismatched tuple arguments fail with `IDEMPOTENCY_CONFLICT`. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        examples: [
          {
            input: {
              harness: "codex",
              model: "gpt-5.3-codex",
              workspace: "worktree",
              cwd: ".",
              requestId: "req-task-01",
            },
          },
          {
            input: {
              harness: "agy",
              model: "gemini-2.5-pro",
              workspace: "inherit",
            },
          },
        ],
        input: createInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                created: {
                  description: "Created unstarted session",
                  exitCode: 0,
                  schema: createOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session creation from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Idempotency conflict, archive destination conflict, corrupt or unapplied node config, or worktree ownership conflict",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target or workspace validation failed",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCreateCommand(dependencies, input);
              if (res.kind === "rejected") {
                if (res.statusCode === 403) {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                if (res.statusCode === 409) {
                  return outcome.failure.conflict({
                    code: res.code,
                    message: res.message,
                    ...(res.existingSessionId !== undefined
                      ? { sessionId: res.existingSessionId }
                      : {}),
                    ...(res.existingTurnId !== undefined
                      ? { turnId: res.existingTurnId }
                      : {}),
                  });
                }
                return outcome.failure.rejected({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.created({
                sessionId: res.session.sessionId,
                lifecycle: res.session.lifecycle,
                summaryStatus: res.session.summaryStatus,
                executionTarget: res.session.executionTarget,
                effortSelection: res.session.effortSelection,
                workspace: res.session.workspace,
                archiveMode: res.session.archiveMode,
                ...(res.session.archiveHubUrl !== undefined
                  ? { archiveHubUrl: res.session.archiveHubUrl }
                  : {}),
                ...(res.archiveNotice !== undefined
                  ? { archiveNotice: res.archiveNotice }
                  : {}),
                allowNestedDispatch: res.session.allowNestedDispatch,
                ...(res.session.dispatchOrigin !== undefined
                  ? { dispatchOrigin: res.session.dispatchOrigin }
                  : {}),
                turnCount: res.session.turnCount,
                idempotentReplay: res.idempotentReplay,
                reused: res.idempotentReplay,
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  created: (payload) =>
                    text.lines([
                      `Session: ${payload.sessionId} | Status: ${payload.summaryStatus} | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)} | NestedDispatch: ${String(payload.allowNestedDispatch)}`,
                      ...formatDispatchOriginLines(payload.dispatchOrigin),
                      ...formatArchiveNoticeLines(payload.archiveNotice),
                      `RequestedTarget: ${formatRequestedTargetSummary(payload.executionTarget, payload.effortSelection)}`,
                      ...buildWorkspaceStatusLines(payload.workspace),
                    ]),
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("send")({
        kind: "command",
        parent: "star",
        name: "send",
        description:
          "Send a prompt turn to an existing agent session without changing its execution target.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "sessionId",
            description:
              "Open session ID (reuses its fixed target, workspace, and archive destination).",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description:
              "Prompt text for the turn (specify either --prompt/-p or --prompt-stdin).",
          },
          promptStdin: {
            kind: "flag",
            longOption: "--prompt-stdin",
            description:
              "Read raw prompt text verbatim from piped or redirected stdin (mutually exclusive with --prompt / -p).",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable dispatch acceptance (`sessionId`, `turnId`) instead of waiting for completion; excluded from `--request-id` fingerprint.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description:
              "Optional idempotency key retained across restarts, close, and gc; canonically scoped to {sessionId, prompt} (excludes --detach).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["prompt", "promptStdin"],
            min: 1,
            max: 1,
          },
        ],
        examples: [
          {
            input: {
              id: "ses_example",
              prompt: "Continue implementing tests",
            },
          },
          {
            input: {
              id: "ses_example",
              promptStdin: true,
              detach: true,
            },
          },
        ],
        helpSupplement: text.lines([
          "Behavior, context & workspace:",
          "  Reuses the session's fixed execution target, workspace, and archive destination. Rejects closed sessions (`SESSION_CLOSED`) or concurrent active/unknown turns (`ACTIVE_TURN_RUNNING`).",
          "  Follow-up turns (after turn 1) require the session to remain `open` with `nativeContextRecoverable: true` (verify via `star status <sessionId>`); otherwise `send` fails with `CONTEXT_UNRECOVERABLE`—harvest workspace deliverables and start a new session instead. Interrupts or abnormal settlements (`interrupted`, `failed`, `lost`) never roll back partial files already written to the workspace.",
          "  Without `--detach`, waits in the foreground and exits 0 only when the turn reaches `completed`. With `--detach`, exits 0 on durable dispatch acceptance (`sessionId`, `turnId`); retrieve outcome via `star wait <turnId>` or `star status <turnId>`.",
          "",
          "Prompt input & idempotency:",
          "  Specify exactly one of `--prompt`/`-p` or `--prompt-stdin`. `--prompt-stdin` reads raw UTF-8 text verbatim (preserving leading/trailing whitespace and trailing newlines) and rejects empty or interactive TTY stdin.",
          "  `--request-id` receipts are preserved permanently on the node across restarts, `close`, and `gc`, fingerprinted by `{sessionId, prompt}` (excluding `--detach` and input source). If a foreground `send` loses its receipt before recording `turnId`, replaying the same `sessionId`, resolved prompt text, and `--request-id` WITH `--detach` (switching freely between `--prompt` and `--prompt-stdin`) safely returns the existing `{sessionId, turnId, status}` (`reused: true`) without re-dispatching; mismatched `{sessionId, prompt}` or cross-operation reuse fails with `IDEMPOTENCY_CONFLICT`. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        input: sendInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                accepted: {
                  description:
                    "Turn accepted and running asynchronously (--detach)",
                  exitCode: 0,
                  schema: invokeAcceptedOutputSchema,
                },
                completed: {
                  description: "Turn completed and result retrieved",
                  exitCode: 0,
                  schema: invokeCompletedOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested send from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Idempotency conflict, active turn, closed session, or unrecoverable context",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target validation or workspace failure",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              turnFailed: {
                description: "Accepted turn settled in a non-completed state",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              aborted: {
                description: "Local wait was cancelled by caller signal",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) =>
              presentInvokeOrSendResult(
                await executeSendCommand(dependencies, input),
                outcome,
              ),
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  turnFailed: (payload) =>
                    formatTurnOutcomeFailureText(payload),
                  aborted: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("invoke")({
        kind: "command",
        parent: "star",
        name: "invoke",
        description:
          "Create an agent session with an explicit execution target and dispatch its first turn.",
        fields: {
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Target harness name (e.g. codex, agy, opencode, mcode).",
          },
          model: {
            kind: "valueOption",
            longOption: "--model",
            placeholder: "model",
            description: "Native model identifier from `star models`.",
          },
          effort: {
            kind: "valueOption",
            longOption: "--effort",
            placeholder: "effort",
            description:
              "Optional explicit reasoning effort from `star models`; omit to let the harness apply its default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description:
              "Workspace isolation mode ('worktree' checks out committed HEAD without uncommitted changes; 'inherit' runs in-place and is never deleted).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory for the session (defaults to current directory; 'worktree' requires a Git repo whose HEAD contains any relative subdir).",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description:
              "Prompt text for the initial turn (specify either --prompt/-p or --prompt-stdin).",
          },
          promptStdin: {
            kind: "flag",
            longOption: "--prompt-stdin",
            description:
              "Read raw prompt text verbatim from piped or redirected stdin (mutually exclusive with --prompt / -p).",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable dispatch acceptance (`sessionId`, `turnId`) instead of waiting for completion; excluded from `--request-id` fingerprint.",
          },
          allowNestedDispatch: {
            kind: "flag",
            longOption: "--allow-nested-dispatch",
            description:
              "Explicitly authorize this new session to perform nested Star session calls (defaults to false; child sessions still default to false and `star send` cannot change it).",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description:
              "Optional idempotency key retained across restarts, close, and gc; canonically scoped to {harness, model, effort, workspace, resolved cwd, prompt, allowNestedDispatch} (excludes --detach and HEAD).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["prompt", "promptStdin"],
            min: 1,
            max: 1,
          },
        ],
        helpSupplement: text.lines([
          "Workspace & archive destination:",
          "  'worktree' checks out committed HEAD into a managed worktree (excluding uncommitted files; any `--cwd` subdirectory inside the repository must exist in HEAD). 'inherit' shares the directory in place and is never deleted by close, kill, or gc.",
          "  Binds an immutable archive destination at creation from the node's single ingest setting (later `star setup` changes never alter existing sessions). Precedence: persisted node configuration from `star setup` (`--hub-url` or `--no-hub` pause) > paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` active at daemon startup (ephemeral env archiving) > `local_only` when neither is configured. `STAR_HUB_READ_*` query variables never affect reporting. When caller `STAR_HUB_INGEST_*` env conflicts with the active node setting (or is omitted by an unmanaged caller against an ephemeral-env daemon), the session proceeds strictly as `local_only` with an explicit `archiveNotice` (`queued: false`, never backfilled); invalid/incomplete pairs or unapplied/corrupt config still fail.",
          "",
          "Prompt input, acceptance & idempotency:",
          "  Specify exactly one of `--prompt`/`-p` or `--prompt-stdin`. `--prompt-stdin` reads raw UTF-8 text verbatim (preserving leading/trailing whitespace and trailing newlines) and rejects empty or interactive TTY stdin.",
          "  Without `--detach`, waits in the foreground and exits 0 only when the turn reaches `completed` (failing on non-completed settlement or local abort signal). With `--detach`, exits 0 on durable dispatch acceptance (`sessionId`, `turnId`); retrieve settlement via `star wait <turnId>` or `star status <turnId>`.",
          "  `--request-id` receipts are preserved permanently on the node across restarts, `close`, and `gc`, fingerprinted by `{harness, model, effort, workspace, resolved cwd, prompt, allowNestedDispatch}` (excluding `--detach`, Git `HEAD`, caller env, and input source). If a foreground `invoke` loses its receipt, replaying the exact same `--request-id` and canonical tuple WITH `--detach` (switching freely between `--prompt` and `--prompt-stdin`) safely retrieves the existing `{sessionId, turnId, status}` (`reused: true`) without starting a duplicate turn; mismatched tuple fields or cross-operation reuse fail with `IDEMPOTENCY_CONFLICT`. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        examples: [
          {
            input: {
              harness: "codex",
              model: "gpt-5.3-codex",
              workspace: "worktree",
              cwd: ".",
              prompt: "Fix failing unit tests",
              detach: true,
              requestId: "req-invoke-01",
            },
          },
          {
            input: {
              harness: "agy",
              model: "gemini-2.5-pro",
              workspace: "inherit",
              prompt: "Summarize repository layout",
            },
          },
          {
            input: {
              harness: "codex",
              model: "gpt-5.3-codex",
              workspace: "worktree",
              promptStdin: true,
              detach: true,
            },
          },
        ],
        input: invokeInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                accepted: {
                  description:
                    "Turn accepted and running asynchronously (--detach)",
                  exitCode: 0,
                  schema: invokeAcceptedOutputSchema,
                },
                completed: {
                  description: "Turn completed and result retrieved",
                  exitCode: 0,
                  schema: invokeCompletedOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session creation from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Idempotency conflict, archive destination conflict, corrupt or unapplied node config, or worktree ownership conflict",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Target unavailable or acceptance failed",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              turnFailed: {
                description: "Accepted turn settled in a non-completed state",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              aborted: {
                description: "Local wait was cancelled by caller signal",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) =>
              presentInvokeOrSendResult(
                await executeInvokeCommand(dependencies, input),
                outcome,
              ),
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  turnFailed: (payload) =>
                    formatTurnOutcomeFailureText(payload),
                  aborted: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("interrupt")({
        kind: "command",
        parent: "star",
        name: "interrupt",
        description:
          "Request interruption of a running turn or a session's active turn.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description:
              "Session ID (targets its latest turn when `--turn` is omitted) or direct turn ID.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description:
              "Explicit turn ID (when positional ID is a session ID, must belong to that session; when positional ID is a turn ID, must match it or fail with TARGET_MISMATCH).",
          },
        },
        helpSupplement: text.lines([
          "Target resolution & confirmation:",
          "  Passing a session ID without `--turn` targets its active or latest turn (fails with `NO_ACTIVE_TURN` if the session has no turns); passing `--turn` with a session ID requires the turn to belong to that session (`TURN_SESSION_MISMATCH`). Passing a positional turn ID with `--turn` succeeds when both identify the same turn and fails with conflict (`TARGET_MISMATCH`) otherwise.",
          "  Exit 0 with status `stopping` confirms interrupt acceptance, NOT that the worker process has stopped yet. Confirm terminal settlement via `star wait <id>` or `star status <id>` before closing, editing, or assuming execution has ended.",
          "",
          "Workspace & follow-up safety:",
          "  Interrupting or abnormally settling a turn does NOT roll back partial file changes already written in the workspace (`worktree` or `inherit`). Before sending a follow-up `star send`, verify via `star status <sessionId>` that `lifecycle` is `open` and `nativeContextRecoverable` is `true` (otherwise harvest workspace deliverables and start a new session). Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        input: interruptInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                interrupted: {
                  description: "Interrupt receipt and current turn state",
                  exitCode: 0,
                  schema: interruptOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the target",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description: "Target conflict or session has no turns",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested interrupt from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Interrupt request failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeInterruptCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: res.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.interrupted(res.result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  interrupted: (payload) => {
                    if (payload.status === "stopping") {
                      return text.line(
                        `Interrupt accepted (stopping): turn ${payload.turnId} (session ${payload.sessionId}, status=stopping).`,
                      );
                    }
                    if (isTerminalTurnStatus(payload.status)) {
                      return text.line(
                        `Turn ${payload.turnId} (session ${payload.sessionId}) stopped: status=${payload.status}.`,
                      );
                    }
                    return text.line(
                      `Turn ${payload.turnId} (session ${payload.sessionId}): status=${payload.status}`,
                    );
                  },
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("wait")({
        kind: "command",
        parent: "star",
        name: "wait",
        description:
          "Wait until all or any specified session or turn targets settle.",
        helpSupplement: text.lines([
          "Starts the local node daemon on demand if stopped.",
          "Target pinning: passing a session ID resolves to that session's latest turn when polling starts and remains pinned to that turn ID; a session with no turns fails with conflict (NO_TURNS_IN_SESSION).",
          "Completion semantics: exit code 0 (satisfied: true) means the stop condition was met because target turn(s) reached any terminal status (completed, failed, interrupted, or lost) — it does not guarantee task success or gap-free reply delivery; always inspect turns[].status, replyDeliveryStatus, observationGaps, error, and targetDivergence.",
          "Deadline semantics: passing `--timeout-ms <ms>` sets an overall wait deadline in positive integer milliseconds across multi-slice polls; if targets remain unsettled when the deadline expires, `wait` exits 1 (`unsettled`, `timedOut: true`, `pendingTurnIds`) without sending an interrupt request to running turns.",
          "Unknown turns & resolution: turns enter 'unknown' when execution state cannot be confirmed (`daemon_restarted`, `dispatch_ack_timeout`, `adapter_stream_disconnected`) while the worker may still be alive or unverified. Exit code 1 (unsettled, `blockedByUnknown: true`) returns `unknownTurnIds` and `unknownReasons` when `--all` includes an `unknown` turn (or `--any` has no terminal/pending turn left), or when waiting times out or the daemon shuts down. Calling `wait` or `status` re-verifies worker liveness and settles `unknown` turns automatically (to a recovered terminal outcome or `lost`) once the worker process and group have exited; inspect `star status <id>` (`unknownReason`/`unknownDetail`), or run `star close <sessionId> --force` / `star kill <sessionId>` to stop a verified single-session worker and settle the turn as `lost` (refusing with `ACTIVE_TURN_UNCONFIRMED` or `SHARED_WORKER_FORCE_CLOSE_REFUSED` if stop cannot be confirmed or the worker is shared).",
        ]),
        examples: [
          { input: { targets: ["ses_example", "trn_example"] } },
          { input: { any: true, targets: ["trn_first", "trn_second"] } },
          { input: { timeoutMs: "5000", targets: ["ses_example"] } },
        ],
        fields: {
          all: {
            kind: "flag",
            longOption: "--all",
            description:
              "Wait until all specified targets settle (default behavior when neither --all nor --any is passed).",
          },
          any: {
            kind: "flag",
            longOption: "--any",
            description: "Return as soon as any specified target settles.",
          },
          timeoutMs: {
            kind: "valueOption",
            longOption: "--timeout-ms",
            placeholder: "ms",
            description:
              "Optional overall wait deadline in positive integer milliseconds (exits 1 with timedOut=true without interrupting running turns if reached).",
          },
          targets: {
            kind: "variadicPositional",
            placeholder: "id",
            description: "One or more session IDs or turn IDs.",
          },
        },
        usageConstraints: [{ kind: "count", fields: ["all", "any"], max: 1 }],
        input: waitInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                waited: {
                  description:
                    "Wait condition satisfied (targeted turn(s) reached completed, failed, interrupted, or lost; check turns[].status, replyDeliveryStatus, and observationGaps)",
                  exitCode: 0,
                  schema: waitOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "One or more wait targets were not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Wait target session exists but has no turns to wait for (NO_TURNS_IN_SESSION)",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              unsettled: {
                description:
                  "Wait condition unsatisfied: target blocked in 'unknown' status, timed out, or daemon shutting down",
                exitCode: 1,
                schema: waitOutputSchema,
              },
              aborted: {
                description: "Wait was cancelled by caller signal",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested wait from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Wait request failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeWaitCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.targets.join(","),
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              if (res.kind === "aborted") {
                return outcome.failure.aborted({
                  code: res.code,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              if (res.kind === "unsettled") {
                return outcome.failure.unsettled(res.result);
              }
              return outcome.data.waited(res.result);
            },
          });

          const formatWaitLines = (payload: {
            readonly satisfied: boolean;
            readonly mode?: string | undefined;
            readonly unknownTurnIds: readonly string[];
            readonly unknownReasons?:
              | Readonly<Record<string, string>>
              | undefined;
            readonly pendingTurnIds: readonly string[];
            readonly blockedByUnknown?: boolean | undefined;
            readonly timedOut?: boolean | undefined;
            readonly turns: readonly Turn[];
            readonly archiveSyncBySessionId?:
              | Readonly<Record<string, SessionArchiveSyncStatus>>
              | undefined;
          }) => {
            const counts: Record<string, number> = {
              completed: 0,
              failed: 0,
              interrupted: 0,
              lost: 0,
            };
            for (const turn of payload.turns) {
              counts[turn.status] = (counts[turn.status] ?? 0) + 1;
            }
            const lines: [string, ...string[]] = [
              `Wait (${payload.mode ?? "all"}): satisfied=${String(payload.satisfied)} timedOut=${String(payload.timedOut ?? false)} blockedByUnknown=${String(payload.blockedByUnknown ?? false)} turns=${String(payload.turns.length)} pending=${String(payload.pendingTurnIds.length)} unknown=${String(payload.unknownTurnIds.length)}`,
            ];
            if (payload.turns.length > 0) {
              lines.push(
                `Outcomes: completed=${String(counts.completed ?? 0)} failed=${String(counts.failed ?? 0)} interrupted=${String(counts.interrupted ?? 0)} lost=${String(counts.lost ?? 0)}`,
              );
            }
            if (payload.pendingTurnIds.length > 0) {
              lines.push(`PendingTurns: ${payload.pendingTurnIds.join(", ")}`);
            }
            if (payload.unknownTurnIds.length > 0) {
              lines.push(
                `UnknownTurns: ${payload.unknownTurnIds.join(", ")} (UnverifiedTargets: ${String(payload.unknownTurnIds.length)})`,
              );
              for (const turnId of payload.unknownTurnIds) {
                const detail = payload.unknownReasons?.[turnId];
                if (detail !== undefined) {
                  lines.push(
                    `  ${turnId}: ${toSingleSafeLine(detail, detail)}`,
                  );
                }
              }
            }
            for (const turn of payload.turns) {
              const errorParts =
                turn.error !== undefined
                  ? [
                      `error=${turn.error.code}: ${toSingleSafeLine(turn.error.message, turn.error.code)}`,
                      ...(turn.error.detail !== undefined
                        ? [
                            `detail=${toSingleSafeLine(turn.error.detail, turn.error.detail)}`,
                          ]
                        : []),
                      ...(turn.error.retryableByCaller !== undefined
                        ? [`retryable=${String(turn.error.retryableByCaller)}`]
                        : []),
                    ]
                  : [];
              const suffix =
                errorParts.length > 0 ? ` ${errorParts.join(" ")}` : "";
              lines.push(
                `${turn.turnId} (${turn.sessionId}): ${turn.status}${suffix}`,
              );
              lines.push(
                `  ${formatReplyDeliveryLine(turn.replyDeliveryStatus, turn.replyDeliveryDetail)}`,
              );
              lines.push(
                `  ${formatTranscriptGapLine(turn.hasTranscriptGap, turn.observationGaps)}`,
              );
              const sessionSync =
                payload.archiveSyncBySessionId?.[turn.sessionId];
              if (sessionSync !== undefined) {
                lines.push(
                  `  ArchiveSync: ${formatSessionArchiveSyncSummary(sessionSync.archiveMode, sessionSync)}`,
                );
              }
              lines.push(
                ...formatTargetObservationLines({
                  observedTarget: turn.observedTarget,
                  targetDivergence: turn.targetDivergence,
                }),
              );
            }
            if (payload.blockedByUnknown) {
              lines.push(
                "Next: Inspect UnknownTurns with 'star status <turnId>' (or force-stop a single-session worker with 'star kill <sessionId>').",
              );
            } else if (payload.timedOut) {
              lines.push(
                "Next: Re-run 'star wait' to keep waiting or inspect PendingTurns with 'star status <turnId>'.",
              );
            }
            return text.lines(lines);
          };

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  waited: formatWaitLines,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  conflict: formatFailureTextLine,
                  unsettled: formatWaitLines,
                  aborted: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("status")({
        kind: "command",
        parent: "star",
        name: "status",
        description:
          "Inspect the status and result of a session or turn by ID.",
        helpSupplement: text.lines([
          "Lookup scope:",
          "  Passing a session ID returns the session record (including `lifecycle`, `nativeContextRecoverable`, and `archiveSync`) plus its latest turn summary (if any); passing a turn ID returns that specific turn alongside its parent session summary.",
          "  Reports turn status (`running`, `stopping`, `unknown`, `completed`, `interrupted`, `failed`, `lost`), `replyDeliveryStatus`, `observationGaps`, `effortSelection` vs `observedTarget` (`unobserved` means not observed by the harness, never catalog `defaultEffort`), and `targetDivergence`. `archiveSync` tracks Hub upload progress (`state: confirmed`, `pendingCount: 0`; `lastNodeContactAt` is node-level contact, not per-turn proof). `baseCommit` and `reclamation` (`commitHash`, `preservedGitRef`) are historical boundary markers—inspect live edits and commits directly with `git` in the workspace. Auto-starts the local node daemon if stopped.",
          "",
          "Unknown turn inspection & resolution:",
          "  A turn enters `unknown` (`unknownReason`: `daemon_restarted`, `dispatch_ack_timeout`, or `adapter_stream_disconnected`, with diagnostic `unknownDetail`) when worker exit or stream completion could not be confirmed. Querying `status` re-verifies the recorded worker process/group and automatically settles `unknown` to a recovered terminal state or `lost` once exited; if still `unknown`, inspect `unknownReason`/`unknownDetail` (and `star daemon status` for live stop blockers), wait for or stop a single-session worker via `star close <sessionId> --force` / `star kill <sessionId>` (marks the turn `lost` and session `aborted`, or refuses with `ACTIVE_TURN_UNCONFIRMED` / `SHARED_WORKER_FORCE_CLOSE_REFUSED`), or confirm process exit and re-query `status`.",
        ]),
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
        },
        input: statusInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                session: {
                  description: "Session status and latest turn summary",
                  exitCode: 0,
                  schema: sessionStatusOutputSchema,
                },
                turn: {
                  description: "Specific turn status and result",
                  exitCode: 0,
                  schema: turnStatusOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested status inspection from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Status lookup failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: daemonFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeStatusCommand(dependencies, input.id);
              if (result.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: result.message,
                });
              }
              if (result.kind === "failure") {
                if (result.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: result.code,
                    message: result.message,
                  });
                }
                return outcome.failure.requestFailed(
                  buildDaemonFailurePayload(result),
                );
              }
              if (result.kind === "turn") {
                return outcome.data.turn(result);
              }
              return outcome.data.session(result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  session: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const isOpen = payload.session.lifecycle === "open";
                    const activeTurnLabel =
                      payload.session.latestTurnStatus !== undefined &&
                      !isTerminalTurnStatus(payload.session.latestTurnStatus)
                        ? `${payload.session.latestTurnStatus}(${payload.session.latestTurnId ?? "-"})`
                        : "none";
                    const lines: [string, ...string[]] = [
                      `Session ${payload.session.sessionId}: summary=${payload.session.summaryStatus} open=${String(isOpen)} lifecycle=${payload.session.lifecycle} activeTurn=${activeTurnLabel} latestTurnStatus=${payload.session.latestTurnStatus ?? "none"} turns=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} nestedDispatch=${String(payload.session.allowNestedDispatch)} sessionSync=${syncSummary}`,
                      ...formatDispatchOriginLines(
                        payload.session.dispatchOrigin,
                      ),
                      formatSessionFollowUpLine(payload.session),
                      `RequestedTarget: ${formatRequestedTargetSummary(payload.session.executionTarget, payload.session.effortSelection)}`,
                      ...formatTargetObservationLines({
                        observedTarget:
                          payload.latestTurn !== undefined
                            ? payload.latestTurn.observedTarget
                            : payload.session.observedTarget,
                        targetDivergence: payload.latestTurn?.targetDivergence,
                        showUnobservedWhenMissing: true,
                      }),
                      ...buildWorkspaceStatusLines(
                        payload.session.workspace,
                        "SessionWorkspace (session)",
                      ),
                    ];
                    if (
                      payload.archiveSync?.lastNodeContactAt !== undefined ||
                      payload.archiveSync?.lastSyncAt !== undefined
                    ) {
                      lines.push(
                        "ArchiveScopeNote: sessionSync reflects session-wide outbox state; lastNodeContactAt is node-level Hub contact, not per-turn archive proof.",
                      );
                    }
                    if (payload.latestTurn !== undefined) {
                      lines.push(
                        `Latest Turn ${payload.latestTurn.turnId}: ${payload.latestTurn.status}`,
                      );
                      lines.push(
                        formatReplyDeliveryLine(
                          payload.latestTurn.replyDeliveryStatus,
                          payload.latestTurn.replyDeliveryDetail,
                        ),
                      );
                      lines.push(
                        formatTranscriptGapLine(
                          payload.latestTurn.hasTranscriptGap,
                          payload.latestTurn.observationGaps,
                        ),
                      );
                      lines.push(
                        ...formatDispatchOriginLines(
                          payload.latestTurn.dispatchOrigin,
                          "LatestTurnDispatchOrigin",
                        ),
                      );
                      if (
                        payload.latestTurn.status === "unknown" &&
                        (payload.unknownDetail ?? payload.unknownReason) !==
                          undefined
                      ) {
                        const detail =
                          payload.unknownDetail ?? payload.unknownReason!;
                        lines.push(
                          `Unknown Reason: ${toSingleSafeLine(detail, detail)}`,
                        );
                      }
                      if (payload.latestTurn.error !== undefined) {
                        lines.push(
                          `TurnError: code=${payload.latestTurn.error.code} message=${toSingleSafeLine(payload.latestTurn.error.message, "Turn failed.")}`,
                        );
                      }
                      if (payload.latestTurn.resultText !== undefined) {
                        lines.push(
                          ...toSafeTextLines(
                            payload.latestTurn.resultText,
                            "(empty result)",
                          ),
                        );
                      }
                    } else {
                      lines.push("Latest Turn: none");
                    }
                    return text.lines(lines);
                  },
                  turn: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const isOpen = payload.session.lifecycle === "open";
                    const activeTurnLabel =
                      payload.session.latestTurnStatus !== undefined &&
                      !isTerminalTurnStatus(payload.session.latestTurnStatus)
                        ? `${payload.session.latestTurnStatus}(${payload.session.latestTurnId ?? "-"})`
                        : "none";
                    const lines: [string, ...string[]] = [
                      `Turn ${payload.turn.turnId} (session ${payload.session.sessionId}): status=${payload.turn.status} open=${String(isOpen)} lifecycle=${payload.session.lifecycle} activeTurn=${activeTurnLabel} turnCount=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} nestedDispatch=${String(payload.session.allowNestedDispatch)} sessionSync=${syncSummary}`,
                      ...formatDispatchOriginLines(payload.turn.dispatchOrigin),
                      ...formatDispatchOriginLines(
                        payload.session.dispatchOrigin,
                        "SessionDispatchOrigin",
                      ),
                      formatReplyDeliveryLine(
                        payload.turn.replyDeliveryStatus,
                        payload.turn.replyDeliveryDetail,
                      ),
                      formatTranscriptGapLine(
                        payload.turn.hasTranscriptGap,
                        payload.turn.observationGaps,
                      ),
                      formatSessionFollowUpLine(payload.session),
                      `RequestedTarget: ${formatRequestedTargetSummary(payload.turn.requestedTarget, payload.turn.effortSelection)}`,
                      ...formatTargetObservationLines({
                        observedTarget: payload.turn.observedTarget,
                        targetDivergence: payload.turn.targetDivergence,
                        showUnobservedWhenMissing: true,
                      }),
                      ...buildWorkspaceStatusLines(
                        payload.session.workspace,
                        "SessionWorkspace (session)",
                      ),
                    ];
                    if (
                      payload.archiveSync?.lastNodeContactAt !== undefined ||
                      payload.archiveSync?.lastSyncAt !== undefined
                    ) {
                      lines.push(
                        "ArchiveScopeNote: sessionSync reflects session-wide outbox state; lastNodeContactAt is node-level Hub contact, not per-turn archive proof.",
                      );
                    }
                    if (
                      payload.turn.status === "unknown" &&
                      (payload.unknownDetail ?? payload.unknownReason) !==
                        undefined
                    ) {
                      const detail =
                        payload.unknownDetail ?? payload.unknownReason!;
                      lines.push(
                        `Unknown Reason: ${toSingleSafeLine(detail, detail)}`,
                      );
                    }
                    if (payload.turn.error !== undefined) {
                      lines.push(
                        `TurnError: code=${payload.turn.error.code} message=${toSingleSafeLine(payload.turn.error.message, "Turn failed.")}`,
                      );
                    }
                    if (payload.turn.promptText !== undefined) {
                      for (const line of toSafeTextLines(
                        payload.turn.promptText,
                        "(empty prompt)",
                      )) {
                        lines.push(`Prompt: ${line}`);
                      }
                    }
                    if (payload.turn.resultText !== undefined) {
                      for (const line of toSafeTextLines(
                        payload.turn.resultText,
                        "(empty result)",
                      )) {
                        lines.push(`Result: ${line}`);
                      }
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("list")({
        kind: "command",
        parent: "star",
        name: "list",
        description:
          "List agent sessions for the current repository (or across repositories) with optional harness, status, and pagination filters.",
        helpSupplement: text.lines([
          "Filtering & pagination:",
          "  Defaults to open sessions belonging to `--cwd`'s main repository (or the current directory). Use `--include-closed` to include closed/aborted sessions, `--all-repos` for all repositories, or `--all` for both.",
          "  Filter by `--harness <harness>` and derived session summary `--status <summaryStatus>` (e.g. created, running, stopping, unknown, idle, interrupted, failed, lost, closed, aborted). Querying `--status closed` or `--status aborted` includes closed/aborted sessions automatically without requiring `--include-closed`. Turn-only statuses such as `completed` are not valid session summary filters.",
          "  Results are ordered newest-first (`createdAt` descending, `sessionId` descending) and paginated after filtering (default `--limit 50`, max 1000); pass `nextCursor` via `--cursor` verbatim to resume.",
          "  Connects to or auto-starts the local node daemon on demand.",
        ]),
        examples: [
          {
            input: {
              harness: "codex",
              status: "idle",
              limit: "20",
            },
          },
          {
            input: {
              allRepos: true,
              status: "closed",
            },
          },
        ],
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory used to match the main repository.",
          },
          allRepos: {
            kind: "flag",
            longOption: "--all-repos",
            description: "Include sessions from all repositories.",
          },
          includeClosed: {
            kind: "flag",
            longOption: "--include-closed",
            description: "Include closed and aborted sessions.",
          },
          all: {
            kind: "flag",
            longOption: "--all",
            description:
              "Include sessions across all repositories and closed/aborted sessions.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Filter sessions by requested harness (e.g. codex, agy, opencode, mcode).",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "summaryStatus",
            description:
              "Filter by derived session summary status (created, running, stopping, unknown, idle, interrupted, failed, lost, closed, aborted).",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of sessions per page (1-1000; default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description: "Opaque nextCursor returned by a previous list call.",
          },
        },
        usageConstraints: [
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "cwd" },
              { kind: "present", field: "allRepos" },
            ],
          },
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "cwd" },
              { kind: "present", field: "all" },
            ],
          },
        ],
        input: listInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                sessions: {
                  description: "Matching agent sessions",
                  exitCode: 0,
                  schema: listOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description:
                  "Nested session listing from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid directory or query filter rejected",
                exitCode: 1,
                schema: daemonFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Session listing failed due to unexpected response or local node transport error",
                exitCode: 1,
                schema: daemonFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const list = await executeListCommand(dependencies, input);
              if (list.kind === "failure") {
                if (list.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: list.code,
                    message: list.message,
                  });
                }
                const payload = buildDaemonFailurePayload(list);
                if (
                  list.category === "invalid_argument" ||
                  list.category === "config_conflict" ||
                  list.category === "node_conflict" ||
                  list.category === "state_conflict"
                ) {
                  return outcome.failure.rejected(payload);
                }
                return outcome.failure.requestFailed(payload);
              }
              return outcome.data.sessions({
                items: [...list.items],
                ...(list.nextCursor !== undefined
                  ? { nextCursor: list.nextCursor }
                  : {}),
              });
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  sessions: (payload) => {
                    const lines: string[] =
                      payload.items.length === 0
                        ? ["No matching agent sessions."]
                        : payload.items.map((s) => {
                            const turnPart =
                              s.latestTurnId !== undefined
                                ? ` turn=${s.latestTurnId}`
                                : "";
                            const ws = s.workspace;
                            const worktreePart =
                              ws.worktreePath !== undefined &&
                              ws.worktreePath !== ws.effectiveCwd
                                ? `  worktreePath=${ws.worktreePath}`
                                : "";
                            const basePart =
                              ws.baseCommit !== undefined
                                ? `  baseCommit=${ws.baseCommit}`
                                : "";
                            const reclamationPart =
                              ws.reclamation !== undefined
                                ? `  reclamationHistory(reclaimedAt=${ws.reclamation.reclaimedAt},commit=${ws.reclamation.commitHash},ref=${ws.reclamation.preservedGitRef})`
                                : "";
                            const originPart =
                              s.dispatchOrigin !== undefined
                                ? `  origin=${s.dispatchOrigin.turnId !== undefined ? `${s.dispatchOrigin.sessionId}/${s.dispatchOrigin.turnId}` : s.dispatchOrigin.sessionId}`
                                : "";
                            return `${s.sessionId}  summary=${s.summaryStatus} latestTurn=${s.latestTurnStatus ?? "none"}${turnPart}  ${s.executionTarget.harness}/${s.executionTarget.model}  turns=${String(s.turnCount)}  archive=${formatArchiveLabel(s.archiveMode, s.archiveHubUrl)}  nestedDispatch=${String(s.allowNestedDispatch)}${originPart}  workspace=${ws.mode}  cwd=${ws.effectiveCwd}${worktreePart}${basePart}  worktreeRetained=${String(ws.worktreeRetained)}${reclamationPart}`;
                          });
                    if (payload.nextCursor !== undefined) {
                      lines.push(`NextCursor: ${payload.nextCursor}`);
                    }
                    const first = lines[0]!;
                    return text.lines([first, ...lines.slice(1)]);
                  },
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("turns")({
        kind: "command",
        parent: "star",
        name: "turns",
        description:
          "List compact paginated turn summaries for a session in ascending turn order.",
        helpSupplement: text.lines([
          "Pagination & lookup scope:",
          "  Orders turns ascending by `turnSeq` (default `--limit 50`, max 1000) and emits `nextCursor` when additional pages exist; pass `nextCursor` via `--cursor` verbatim to continue.",
          "  Summaries omit prompt/result bodies, transcripts, tool details, milestones, and usage ledgers; inspect any selected turn in full with `star status <turnId>`. Connects to or auto-starts the local node daemon on demand.",
        ]),
        examples: [
          {
            input: {
              sessionId: "ses_1",
              limit: "50",
            },
          },
        ],
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session identifier.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of turn summaries per page (1-1000; default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description: "Opaque nextCursor returned by a previous turns call.",
          },
        },
        input: turnsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                turns: {
                  description: "Paginated session turn summaries",
                  exitCode: 0,
                  schema: turnsOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested turn listing from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid pagination limit or cursor rejected",
                exitCode: 1,
                schema: daemonFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Turn listing failed due to unexpected response or local node transport error",
                exitCode: 1,
                schema: daemonFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTurnsCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.sessionId,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                const payload = buildDaemonFailurePayload(res);
                if (
                  res.category === "invalid_argument" ||
                  res.category === "config_conflict" ||
                  res.category === "node_conflict" ||
                  res.category === "state_conflict"
                ) {
                  return outcome.failure.rejected(payload);
                }
                return outcome.failure.requestFailed(payload);
              }
              return outcome.data.turns({
                sessionId: res.data.sessionId,
                items: [...res.data.items],
                ...(res.data.nextCursor !== undefined
                  ? { nextCursor: res.data.nextCursor }
                  : {}),
                ...(res.data.archiveSync !== undefined
                  ? { archiveSync: res.data.archiveSync }
                  : {}),
              });
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  turns: presentLocalTurnsText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.session,
                  ),
                  managedForbidden: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("logs")({
        kind: "command",
        parent: "star",
        name: "logs",
        description:
          "Read structured milestone summaries for a session or turn, or stream live milestones.",
        helpSupplement: text.lines([
          "Replay & streaming:",
          `  Replays up to \`--tail\` recent milestones (default 50, max ${MAX_MILESTONES_TAIL.toLocaleString("en-US")}) unless \`--after-seq\` is given. Passing a turn ID scopes milestones to that turn.`,
          "  With `--follow`, streams live milestone records as line-delimited JSON (or formatted text with `--output text`) until the target ends, the daemon emits `daemon_stopping`, or (when following a turn ID) the turn becomes `unknown` and emits `turn_unknown`—both control frames carry a resume `lastSeq` (pass via `--after-seq`). Auto-starts the local node daemon if stopped.",
          "  Schema discovery: `--schema=success:structured` describes stream delivery only; inspect milestone/control item schemas via `--schema=records:structured` and full line-delimited JSON stream schemas via `--schema=wire:structured`.",
        ]),
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          tail: {
            kind: "valueOption",
            longOption: "--tail",
            placeholder: "n",
            description: `Number of most recent milestones to replay (1..${MAX_MILESTONES_TAIL.toLocaleString("en-US")}, defaults to 50 unless --after-seq is set).`,
          },
          afterSeq: {
            kind: "valueOption",
            longOption: "--after-seq",
            placeholder: "seq",
            description:
              "Replay or follow milestones strictly after this sequence number.",
          },
          follow: {
            kind: "flag",
            longOption: "--follow",
            shortAlias: "-f",
            description:
              "Stream live milestone updates until the target session or turn ends (or emits a `daemon_stopping` or `turn_unknown` control frame with `lastSeq`).",
          },
        },
        input: logsInputSchema,
        outputs: (mode) => {
          const execution = mode.stream({
            records: {
              milestone: {
                description: "Structured session milestone summary",
                schema: milestoneRecordSchema,
              },
              control: {
                description:
                  "Controlled stream termination notice with resume sequence",
                schema: milestoneControlRecordSchema,
              },
            },
            failures: {
              notFound: {
                description: "Session or turn not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested log access from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid log filter or conflicting subscription target rejected",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              aborted: {
                description: "Log subscription cancelled by caller signal",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Log subscription failed due to transport or stream error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async function* ({ input, dependencies, outcome }) {
              for await (const item of streamSessionMilestones(dependencies, {
                id: input.id,
                ...(input.tail !== undefined
                  ? { tail: Number(input.tail) }
                  : input.afterSeq === undefined
                    ? { tail: DEFAULT_MILESTONES_TAIL }
                    : {}),
                ...(input.afterSeq !== undefined
                  ? { afterSeq: Number(input.afterSeq) }
                  : {}),
                follow: input.follow,
              })) {
                if (item.kind === "not_found") {
                  return outcome.failure.notFound({
                    id: input.id,
                    message: item.message,
                  });
                }
                if (item.kind === "failure") {
                  if (item.category === "managed_forbidden") {
                    return outcome.failure.managedForbidden({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  if (item.category === "aborted") {
                    return outcome.failure.aborted({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  if (
                    item.category === "invalid_argument" ||
                    item.category === "config_conflict" ||
                    item.category === "node_conflict" ||
                    item.category === "state_conflict"
                  ) {
                    return outcome.failure.rejected({
                      code: item.code,
                      message: item.message,
                    });
                  }
                  return outcome.failure.requestFailed({
                    code: item.code,
                    message: item.message,
                  });
                }
                if (item.kind === "control") {
                  yield outcome.record.control(item.control);
                  continue;
                }
                yield outcome.record.milestone(item.event);
              }
              return outcome.streamSuccess();
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Streaming JSONL output",
              }),
              text: execution.text({
                description: "Human-readable milestone lines",
                records: {
                  milestone: presentMilestoneLine,
                  control: (control) =>
                    text.line(
                      toSingleSafeLine(
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}: ${control.reason}`,
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}`,
                      ),
                    ),
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  managedForbidden: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  aborted: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
                terminal: () => text.silent,
              }),
            },
          };
        },
      }),

      ...define.command("tools")({
        kind: "command",
        parent: "star",
        name: "tools",
        description:
          "List tool calls for a local session or turn with opaque cursor pagination and parent/child links.",
        helpSupplement: text.lines([
          "Local tool call index:",
          "  Lists tool calls scoped to a session ID or turn ID sorted by startedAt ascending then toolCallId ascending (default limit=50, max 1000).",
          "  Includes parent/child links (even when related calls span pages or turns) without inlining full input/output bodies; inspect one call with `star tool <id> <toolCallId>`.",
          "  Connects to or auto-starts the local node daemon on demand and does not download remote Hub history.",
        ]),
        examples: [
          {
            input: {
              id: "ses_example",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_example",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of tool calls per page (1-1000; daemon default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous `star tools` call.",
          },
        },
        input: toolsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                tools: {
                  description:
                    "Paginated tool call summaries with parent/child associations",
                  exitCode: 0,
                  schema: toolsOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the target",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested tool inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Tool call listing failed due to invalid cursor/limit, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeToolsCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.tools(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  tools: presentLocalToolsText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("tool")({
        kind: "command",
        parent: "star",
        name: "tool",
        description:
          "Inspect one local tool call by session or turn scope, returning verified input, output, result, and transcript entry IDs.",
        helpSupplement: text.lines([
          "Ownership and evidence rules:",
          "  Tool call IDs are scoped per session; passing a turn ID additionally verifies that the tool call belongs to that exact turn (returns conflict TOOL_CALL_TURN_MISMATCH if it belongs to another turn in the same session).",
          "  Returns only explicitly linked input/output evidence and transcript entry IDs (never inferred from adjacent entries or names); fetch full raw entries with `star entry <entryId>`.",
          "  Distinguishes present content, confirmed empty content, partial/interrupted output, harness truncation, known gaps, missing referenced entries (entry_not_found), and unlinked sections.",
          "  Connects to or auto-starts the local node daemon on demand and does not download remote Hub history.",
        ]),
        examples: [
          {
            input: {
              id: "ses_example",
              toolCallId: "call_1",
            },
          },
          {
            input: {
              id: "trn_example",
              toolCallId: "mcp/ns:run:1",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          toolCallId: {
            kind: "positional",
            placeholder: "toolCallId",
            description: "Session-scoped tool call identifier.",
          },
        },
        input: toolInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                tool: {
                  description:
                    "Evidence-backed tool call detail with input, output, result, and related transcript entries",
                  exitCode: 0,
                  schema: toolOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description:
                  "Target session, turn, or tool call within that scope was not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Tool call exists in the same session but belongs to a different turn (TOOL_CALL_TURN_MISMATCH)",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested tool inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Tool call inspection failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeToolCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "TOOL_CALL_NOT_FOUND"
                      ? input.toolCallId
                      : input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.tool(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  tool: presentLocalToolDetailText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.toolCall,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("transcript")({
        kind: "command",
        parent: "star",
        name: "transcript",
        description:
          "List the ordered local transcript index for a session or turn with opaque cursor pagination.",
        helpSupplement: text.lines([
          "Local transcript index:",
          "  Pages stored transcript entry summaries in original sequence ascending order (default limit=50, max 1000) without bundling full entry bodies, tool call payloads, turns, milestones, or usage ledger records.",
          "  Combine a session ID with `--turn <turnId>` to verify turn ownership and scope to that turn; follow up with `star entry <entryId>`, `star attachment <attachmentId> --out <file>`, or `star tool <id> <toolCallId>`.",
          "  Connects to or auto-starts the local node daemon on demand and does not download remote Hub history.",
        ]),
        examples: [
          {
            input: {
              id: "ses_example",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_example",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description:
              "Filter transcript entries to a specific turn within the session (verified for ownership).",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of transcript entries per page (1-1000; daemon default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous `star transcript` call.",
          },
        },
        input: transcriptInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                transcript: {
                  description:
                    "Paginated transcript index entries in sequence ascending order",
                  exitCode: 0,
                  schema: transcriptOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the target",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Turn identifier does not match the target session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested transcript inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Transcript lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTranscriptCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" ||
                    res.code === "TARGET_NOT_FOUND"
                      ? input.id
                      : (input.turn ?? input.id),
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.transcript(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  transcript: presentLocalTranscriptText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("entry")({
        kind: "command",
        parent: "star",
        name: "entry",
        description:
          "Inspect a single local transcript entry with its stored content, origin metadata, and native payload.",
        helpSupplement: text.lines([
          "Local inspection:",
          "  Retrieves one locally stored transcript record including full content, origin metadata, and any preserved raw payload.",
          "  Pass `--session` to enforce ownership against a specific session. Connects to or auto-starts the local node daemon on demand.",
        ]),
        fields: {
          entryId: {
            kind: "positional",
            placeholder: "entryId",
            description: "Transcript entry ID.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Optional session ID to verify entry ownership.",
          },
        },
        input: entryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                entry: {
                  description: "Full transcript entry record",
                  exitCode: 0,
                  schema: entryOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No transcript entry matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description: "Transcript entry belongs to a different session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested entry inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Entry lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeEntryCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" &&
                    input.session !== undefined
                      ? input.session
                      : input.entryId,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.entry(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  entry: presentLocalEntryText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.transcriptEntry,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("attachment")({
        kind: "command",
        parent: "star",
        name: "attachment",
        description:
          "Write a locally retained attachment to a file with byte-length and SHA-256 verification.",
        helpSupplement: text.lines([
          "Delivery & references:",
          "  Writes locally stored inline attachment bytes to `--out` after verifying byte length and SHA-256 digest.",
          "  Attachments recorded only as `external_reference` cannot be materialized locally and fail with structured reference metadata. Connects to or auto-starts the local node daemon on demand.",
        ]),
        fields: {
          attachmentId: {
            kind: "positional",
            placeholder: "attachmentId",
            description: "Attachment ID.",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "file",
            description: "Destination file path for the attachment bytes.",
          },
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Optional session ID to verify attachment ownership.",
          },
        },
        input: attachmentInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                downloaded: {
                  description:
                    "Verified locally retained attachment written to disk",
                  exitCode: 0,
                  schema: attachmentOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No attachment matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              externalReference: {
                description:
                  "Attachment only has an external reference without locally retained bytes",
                exitCode: 1,
                schema: attachmentFailurePayloadSchema,
              },
              conflict: {
                description: "Attachment belongs to a different session",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested attachment retrieval from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Attachment delivery failed due to invalid destination, checksum mismatch, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeAttachmentCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id:
                    res.code === "SESSION_NOT_FOUND" &&
                    input.session !== undefined
                      ? input.session
                      : input.attachmentId,
                  message: res.message,
                });
              }
              if (res.kind === "external_reference") {
                return outcome.failure.externalReference({
                  code: res.code,
                  message: res.message,
                  ...(res.reason !== undefined ? { reason: res.reason } : {}),
                  ...(res.attachment !== undefined
                    ? { attachment: res.attachment }
                    : {}),
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  ...(res.sessionId !== undefined
                    ? { sessionId: res.sessionId }
                    : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.downloaded(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  downloaded: presentLocalAttachmentText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.attachment,
                  ),
                  externalReference: presentLocalAttachmentFailureText,
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ledger")({
        kind: "command",
        parent: "star",
        name: "ledger",
        description:
          "Inspect the sparse usage ledger for a local session or turn with opaque cursor pagination.",
        helpSupplement: text.lines([
          "Sparse accounting:",
          "  Lists directly observed token, cost, currency/source, cached/reasoning usage, incomplete flags, and per-page linked quota snapshots sorted by observedAt ascending then ledgerId ascending (default limit=50, max 1000).",
          "  Accepts a session ID or turn ID without multiplying entries by transcript count or loading full transcripts; missing metrics remain unknown rather than zero-filled or estimated.",
          "  Connects to or auto-starts the local node daemon on demand.",
        ]),
        examples: [
          {
            input: {
              id: "ses_example",
              limit: "50",
            },
          },
          {
            input: {
              id: "trn_example",
            },
            outputMode: "text",
          },
        ],
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID or turn ID.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum number of usage ledger entries per page (1-1000; daemon default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "nextCursor",
            description:
              "Opaque nextCursor string returned by a previous `star ledger` call.",
          },
        },
        input: ledgerInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                ledger: {
                  description:
                    "Paginated sparse usage ledger entries and per-page linked quota snapshots",
                  exitCode: 0,
                  schema: ledgerOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session or turn matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested usage ledger inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Usage ledger lookup failed due to invalid cursor/limit, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeLedgerCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.ledger(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  ledger: presentLocalLedgerText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.sessionOrTurn,
                  ),
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("export")({
        kind: "command",
        parent: "star",
        name: "export",
        description:
          "Export a local session's transcript and inline attachments into a portable offline directory.",
        helpSupplement: text.lines([
          "Export scope & target directory:",
          "  Exports a single local session from this node to `--out` (`transcript.jsonl` + inline files under `attachments/`). Empty sessions with 0 recorded entries succeed (`recordsCount: 0, gapsCount: 0, complete: true`) when `--out` has no conflicts.",
          "  Writes to a new directory or an existing directory without `archive.jsonl`, `transcript.jsonl`, or `attachments`. Refuses with `EXPORT_DESTINATION_EXISTS` (without overwriting) if `archive.jsonl`, `transcript.jsonl`, or `attachments` already exists in `--out` (including empty items or symlinks), while preserving unrelated sibling files. Symbolic links in `--out` or its ancestor directories are rejected without modifying targets.",
          "",
          "External references & --strict limits:",
          "  `external_reference` attachments are kept as metadata references in `transcript.jsonl` without writing files under `attachments/`.",
          "  `--strict` checks only the locally exported records and turns for gaps or incomplete outcomes (an empty 0-record session passes `--strict`). Passing `--strict` does NOT prove Hub archive synchronization is complete.",
        ]),
        examples: [
          {
            input: {
              session: "ses_01",
              out: "./session-export",
            },
          },
          {
            input: {
              session: "ses_01",
              out: "./session-export",
              strict: true,
            },
          },
        ],
        fields: {
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Local session ID to export.",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory where transcript.jsonl and attachments/ are written (refuses existing archive.jsonl, transcript.jsonl, or attachments without overwriting; unrelated files preserved; symlinks rejected).",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail if locally exported records/turns have transcript gaps or incomplete outcomes (does not verify Hub upload completeness).",
          },
        },
        input: exportInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                exported: {
                  description: "Verified offline session export summary",
                  exitCode: 0,
                  schema: exportOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "No session matched the given ID",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Export destination already contains archive.jsonl, transcript.jsonl, or attachments (EXPORT_DESTINATION_EXISTS), or --strict checks found a transcript gap or incomplete outcome (EXPORT_INCOMPLETE)",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested export from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Export failed due to invalid input, destination validation failure, stream corruption, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeExportCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.session,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.exported({
                ...res.data,
                attachmentPaths: [...res.data.attachmentPaths],
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  exported: presentLocalExportText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.session,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("close")({
        kind: "command",
        parent: "star",
        name: "close",
        description:
          "Close an agent session while preserving local transcripts and sparse usage ledger records.",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID to close.",
          },
          force: {
            kind: "flag",
            longOption: "--force",
            description:
              "Force-stop any active turn and terminate its managed process before closing the session.",
          },
          keepWorktree: {
            kind: "flag",
            longOption: "--keep-worktree",
            description:
              "Retain the session's isolated worktree even if clean or containing ignored files only.",
          },
        },
        helpSupplement: text.lines([
          "Workspace retention & safety:",
          "  Active turns block non-forced close; `--force` (equivalent to `star kill`) requests force-stop first and refuses cleanly if the worker is shared or stop cannot be confirmed.",
          "  `inherit` workspaces are never modified or deleted (except when an inner session shares a parent's managed `worktree`, where physical reclamation defers with `shared_in_use` until the last active user session closes). Dirty `worktree` directories (uncommitted or non-ignored untracked changes) are retained and reported automatically; clean/ignored-only worktrees are removed after live Git verification while recording historical reclamation evidence (using an existing local branch ref containing HEAD, or creating `refs/star/sessions/<sessionId>`).",
          "  Local transcripts, sparse usage ledger entries, and `--request-id` receipts remain preserved on the node after closing. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        input: closeInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                closed: {
                  description: "Session closed receipt",
                  exitCode: 0,
                  schema: closeOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "Session not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Session cannot be closed because an active turn is running or shares a worker",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested close from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Close request failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCloseCommand(dependencies, input);
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  sessionId: input.id,
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.closed({
                session: res.session,
                worktreeRetained: res.worktreeRetained,
                ...(res.worktreePath !== undefined
                  ? { worktreePath: res.worktreePath }
                  : {}),
                ...(res.worktreeRetainedReason !== undefined
                  ? { worktreeRetainedReason: res.worktreeRetainedReason }
                  : {}),
                ...(res.worktreeRetainedDetail !== undefined
                  ? { worktreeRetainedDetail: res.worktreeRetainedDetail }
                  : {}),
                ...(res.preservedGitRef !== undefined
                  ? { preservedGitRef: res.preservedGitRef }
                  : {}),
                ...(res.reclamation !== undefined
                  ? { reclamation: res.reclamation }
                  : {}),
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.session,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("kill")({
        kind: "command",
        parent: "star",
        name: "kill",
        description:
          "Force-stop any active execution on a session and close it (`close --force` equivalent).",
        fields: {
          id: {
            kind: "positional",
            placeholder: "id",
            description: "Session ID to force-stop and close.",
          },
          keepWorktree: {
            kind: "flag",
            longOption: "--keep-worktree",
            description:
              "Retain the session's isolated worktree even if clean or containing ignored files only.",
          },
        },
        helpSupplement: text.lines([
          "Workspace retention & safety:",
          "  Equivalent to `star close --force`. Attempts to force-stop active execution first and refuses cleanly (retaining session and worktree) if the worker is shared or stop cannot be confirmed.",
          "  `inherit` workspaces are never deleted (when sharing a parent's managed `worktree`, physical reclamation defers with `shared_in_use` until the last active user session closes). Dirty `worktree` directories are retained and reported; clean/ignored-only worktrees are removed after live Git verification while recording historical reclamation evidence (using an existing local branch ref containing HEAD, or creating `refs/star/sessions/<sessionId>`). Local transcripts and `--request-id` receipts remain preserved. Requires `--allow-nested-dispatch` under `STAR_MANAGED`.",
        ]),
        input: killInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                closed: {
                  description: "Session killed/closed receipt",
                  exitCode: 0,
                  schema: closeOutputSchema,
                },
              },
            },
            failures: {
              notFound: {
                description: "Session not found",
                exitCode: 1,
                schema: notFoundFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Force-close was refused because execution is shared or could not be confirmed stopped; session and worktree retained",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested kill from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Kill request failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeCloseCommand(dependencies, {
                id: input.id,
                force: true,
                keepWorktree: input.keepWorktree,
              });
              if (res.kind === "not_found") {
                return outcome.failure.notFound({
                  id: input.id,
                  message: res.message,
                });
              }
              if (res.kind === "conflict") {
                return outcome.failure.conflict({
                  code: res.code,
                  message: res.message,
                  sessionId: input.id,
                  ...(res.turnId !== undefined ? { turnId: res.turnId } : {}),
                });
              }
              if (res.kind === "failure") {
                if (res.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: res.code,
                    message: res.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: res.code,
                  message: res.message,
                });
              }
              return outcome.data.closed({
                session: res.session,
                worktreeRetained: res.worktreeRetained,
                ...(res.worktreePath !== undefined
                  ? { worktreePath: res.worktreePath }
                  : {}),
                ...(res.worktreeRetainedReason !== undefined
                  ? { worktreeRetainedReason: res.worktreeRetainedReason }
                  : {}),
                ...(res.worktreeRetainedDetail !== undefined
                  ? { worktreeRetainedDetail: res.worktreeRetainedDetail }
                  : {}),
                ...(res.preservedGitRef !== undefined
                  ? { preservedGitRef: res.preservedGitRef }
                  : {}),
                ...(res.reclamation !== undefined
                  ? { reclamation: res.reclamation }
                  : {}),
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: createStarNotFoundTextFormatter(
                    STAR_NOT_FOUND_HINTS.session,
                  ),
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("gc")({
        kind: "command",
        parent: "star",
        name: "gc",
        description:
          "Evict expired idle harness workers and reclaim safe closed or orphan worktrees.",
        fields: {
          idleMs: {
            kind: "valueOption",
            longOption: "--idle-ms",
            placeholder: "ms",
            description:
              "Override idle worker eviction threshold in milliseconds.",
          },
        },
        helpSupplement: text.lines([
          "Reclamation boundaries:",
          "  Only closed or orphaned worktrees that are safe to remove are reclaimed; active sessions, `inherit` workspaces, and dirty worktrees with uncommitted or non-ignored untracked changes are never deleted.",
          "  Clean reclaimed worktrees record historical commit and ref evidence (using an existing local branch containing HEAD, or creating `refs/star/sessions/<sessionId>`), and node `--request-id` receipts and local session transcripts remain intact. Requires `--allow-nested-dispatch` under `STAR_MANAGED`; refuses on worktree ownership conflicts.",
        ]),
        input: gcInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                cleaned: {
                  description: "Garbage collection summary",
                  exitCode: 0,
                  schema: gcOutputSchema,
                },
              },
            },
            failures: {
              conflict: {
                description:
                  "Managed worktrees directory is owned by another node or cannot be verified",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              managedForbidden: {
                description:
                  "Nested garbage collection from a star-managed session is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "GC request failed due to invalid input, unexpected response, or local node transport error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeGcCommand(dependencies, input);
              if (result.kind === "conflict") {
                return outcome.failure.conflict({
                  code: result.code,
                  message: result.message,
                });
              }
              if (result.kind === "failure") {
                if (result.category === "managed_forbidden") {
                  return outcome.failure.managedForbidden({
                    code: result.code,
                    message: result.message,
                  });
                }
                return outcome.failure.requestFailed({
                  code: result.code,
                  message: result.message,
                });
              }
              return outcome.data.cleaned({
                nodeId: result.nodeId,
                observedAt: result.observedAt,
                evictedWorkerCount: result.evictedWorkerCount,
                evictedWorkerPids: result.evictedWorkerPids,
                removedWorktreePaths: result.removedWorktreePaths,
                retainedWorktreePaths: result.retainedWorktreePaths,
                ...(result.retainedWorktrees !== undefined
                  ? { retainedWorktrees: result.retainedWorktrees }
                  : {}),
                preservedGitRefs: result.preservedGitRefs,
                reclaimedWorktrees: result.reclaimedWorktrees,
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  cleaned: (payload) => {
                    const lines: [string, ...string[]] = [
                      `GC (${payload.nodeId}): evictedWorkers=${String(payload.evictedWorkerCount)} removedWorktrees=${String(payload.removedWorktreePaths.length)} retainedWorktrees=${String(payload.retainedWorktreePaths.length)} reclaimedWorktrees=${String(payload.reclaimedWorktrees.length)} preservedGitRefs=${String(payload.preservedGitRefs.length)}`,
                    ];
                    const retainedByPath = new Map(
                      (payload.retainedWorktrees ?? []).map((entry) => [
                        entry.path,
                        entry,
                      ]),
                    );
                    for (const p of payload.removedWorktreePaths) {
                      lines.push(`Removed: ${p}`);
                    }
                    for (const p of payload.retainedWorktreePaths) {
                      const entry = retainedByPath.get(p);
                      lines.push(
                        entry !== undefined
                          ? `Retained: ${p} (${entry.reason}: ${toSingleSafeLine(entry.detail, entry.detail)})`
                          : `Retained: ${p}`,
                      );
                    }
                    for (const entry of payload.reclaimedWorktrees) {
                      lines.push(
                        `ReclaimedWorktree (historical evidence, not live Git state): session=${entry.sessionId} path=${entry.worktreePath} reclaimedAt=${entry.reclaimedAt} commitHash=${entry.commitHash} preservedGitRef=${entry.preservedGitRef}`,
                      );
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  conflict: formatFailureTextLine,
                  managedForbidden: formatFailureTextLine,
                  requestFailed: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("quota")({
        kind: "command",
        parent: "star",
        name: "quota",
        description:
          "Inspect latest native quota snapshots reported by local harnesses.",
        helpSupplement: text.lines([
          "Behavior:",
          "  Reads locally recorded quota snapshots by default (`--refresh` defaults to false, unlike `star doctor`); pass `--refresh` to re-probe harness quota endpoints before returning.",
          "  Connects to or auto-starts the local node daemon on demand; harnesses without native quota support leave missing metrics omitted.",
        ]),
        fields: {
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description:
              "Refresh native quota probes before reading snapshots.",
          },
          harness: {
            kind: "valueOption",
            longOption: "--harness",
            placeholder: "harness",
            description:
              "Filter quota snapshots and refresh state to a single harness.",
          },
        },
        input: quotaInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                quota: {
                  description: "Observed native quota snapshots",
                  exitCode: 0,
                  schema: quotaOutputSchema,
                },
              },
            },
            failures: createDaemonQueryFailureDefinitions(
              "Quota query failed due to invalid options",
            ),
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeQuotaCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapDaemonQueryFailure(res, outcome);
              }
              return outcome.data.quota(res.data);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  quota: presentQuotaText,
                },
                failures: daemonQueryFailureTextFormatters,
              }),
            },
          };
        },
      }),

      ...define.command("doctor")({
        kind: "command",
        parent: "star",
        name: "doctor",
        description:
          "Inspect node diagnostics covering harnesses, worker pool, storage, config, and archive sync (probes harnesses by default; --no-refresh is strictly passive).",
        helpSupplement: text.lines([
          "Default mode (--refresh): starts the local node daemon if stopped, actively probes local harness binaries in --cwd, and updates the directory-scoped cached diagnostics snapshot.",
          "Passive mode (--no-refresh): strictly passive and never starts a stopped daemon or probes harnesses; when stopped, inspects only on-disk config, permissions, worktree ownership, and any cached snapshot for --cwd. When running without a full catalog snapshot for --cwd and no known blocking fault, reports overallStatus=unknown (ok=false).",
        ]),
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory used when probing harnesses (defaults to current working directory).",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description:
              "Start the daemon if stopped and actively re-probe local harnesses; pass --no-refresh for strictly passive diagnostics.",
          },
        },
        input: doctorInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                report: {
                  description: "Node diagnostic report",
                  exitCode: 0,
                  schema: doctorOutputSchema,
                },
              },
            },
            failures: createDaemonQueryFailureDefinitions(
              "Diagnostics check failed due to invalid options or directory",
            ),
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeDoctorCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapDaemonQueryFailure(res, outcome);
              }
              return outcome.data.report(res.data);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  report: presentDoctorText,
                },
                failures: daemonQueryFailureTextFormatters,
              }),
            },
          };
        },
      }),

      daemon: {
        kind: "commandGroup",
        parent: "star",
        name: "daemon",
        description:
          "Inspect, start, safely stop, and restart the local node daemon.",
        helpSupplement: text.lines([
          "Lifecycle rules:",
          "  `daemon status` and `daemon stop` are strictly passive and never start a stopped daemon. `daemon stop` refuses when active or unclear turns remain.",
          "  `daemon restart` pre-validates on-disk `config.json` and active/unclear blockers before stopping a running daemon. All `daemon` subcommands are blocked under `STAR_MANAGED`. Run `star daemon --schema` for this group directory or `star daemon <subcommand> --schema` for a command summary.",
        ]),
      },

      ...define.command("daemonStatus")({
        kind: "command",
        parent: "daemon",
        name: "status",
        description:
          "Passively inspect the local node daemon status and configuration without starting it.",
        helpSupplement: text.lines([
          "Strictly passive: never starts a stopped daemon, probes harnesses, or cleans foreign files. Reports running state, compatibility, and any active stop blockers.",
        ]),
        input: daemonStatusInputSchema,
        outputs: (mode) => {
          const failureDefinitions = {
            managedForbidden: {
              description:
                "Nested daemon status check from a managed sub-agent is forbidden",
              exitCode: 1,
              schema: cliFailurePayloadSchema,
            },
            unresponsive: {
              description: "Daemon connection timed out or failed to respond",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            addressInUse: {
              description:
                "Configured endpoint is occupied by another node or unrelated process",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            nodeConflict: {
              description:
                "State directory is managed on another endpoint or node identity conflicts",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            protocolIncompatible: {
              description:
                "Running daemon uses an incompatible local communication protocol",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            rejected: {
              description: "Daemon status check failed due to invalid options",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
          } as const;

          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                running: {
                  description: "Local daemon is running and compatible",
                  exitCode: 0,
                  schema: daemonStatusOutputSchema,
                },
                notRunning: {
                  description: "Local daemon is confirmed not running",
                  exitCode: 0,
                  schema: daemonStatusOutputSchema,
                },
              },
            },
            failures: failureDefinitions,
            handler: async ({ dependencies, outcome }) => {
              const res = await executeDaemonStatusCommand(dependencies);
              if (res.kind === "failure") {
                return mapDaemonCommandFailure(res, outcome);
              }
              return res.status.running
                ? outcome.data.running(res.status)
                : outcome.data.notRunning(res.status);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  running: formatDaemonStatusText,
                  notRunning: formatDaemonStatusText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  unresponsive: formatFailureTextLine,
                  addressInUse: formatFailureTextLine,
                  nodeConflict: formatFailureTextLine,
                  protocolIncompatible: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("daemonStart")({
        kind: "command",
        parent: "daemon",
        name: "start",
        description:
          "Start the local node daemon or return the active compatible daemon identity.",
        helpSupplement: text.lines([
          "Starts the daemon for the active node state directory if stopped, or returns the already-running compatible daemon; fails cleanly on corrupt config or foreign directory ownership.",
        ]),
        input: daemonStartInputSchema,
        outputs: (mode) => {
          const failureDefinitions = {
            managedForbidden: {
              description:
                "Nested daemon start from a managed sub-agent is forbidden",
              exitCode: 1,
              schema: cliFailurePayloadSchema,
            },
            unresponsive: {
              description:
                "Daemon connection timed out or failed to become ready",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            addressInUse: {
              description:
                "Configured endpoint is occupied by another node or unrelated process",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            nodeConflict: {
              description:
                "State directory is managed on another endpoint or node identity conflicts",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            protocolIncompatible: {
              description:
                "Running daemon uses an incompatible local communication protocol",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            rejected: {
              description: "Daemon start failed due to invalid options",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
          } as const;

          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                running: {
                  description: "Local daemon is running and ready for requests",
                  exitCode: 0,
                  schema: daemonStatusOutputSchema,
                },
              },
            },
            failures: failureDefinitions,
            handler: async ({ dependencies, outcome }) => {
              const res = await executeDaemonStartCommand(dependencies);
              if (res.kind === "failure") {
                return mapDaemonCommandFailure(res, outcome);
              }
              return outcome.data.running(res.status);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  running: formatDaemonStatusText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  unresponsive: formatFailureTextLine,
                  addressInUse: formatFailureTextLine,
                  nodeConflict: formatFailureTextLine,
                  protocolIncompatible: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("daemonStop")({
        kind: "command",
        parent: "daemon",
        name: "stop",
        description:
          "Safely stop the local node daemon (or confirm it is already stopped) without killing active or unclear turns.",
        helpSupplement: text.lines([
          "Strictly passive when stopped (`alreadyStopped`, exit 0). Refuses (`blocked`, exit 1) while running, stopping, or live/unclear unknown turns remain so active work is never forcibly terminated.",
        ]),
        input: daemonStopInputSchema,
        outputs: (mode) => {
          const failureDefinitions = {
            managedForbidden: {
              description:
                "Nested daemon stop from a managed sub-agent is forbidden",
              exitCode: 1,
              schema: cliFailurePayloadSchema,
            },
            blocked: {
              description:
                "Stop was refused because active turns or unclear/overlapping unknown turns remain",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            unresponsive: {
              description:
                "Daemon connection timed out or transport failed while stopping",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            addressInUse: {
              description:
                "Configured endpoint is occupied by another node or unrelated process",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            nodeConflict: {
              description:
                "State directory is managed on another endpoint or node identity conflicts",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            protocolIncompatible: {
              description:
                "Running daemon uses an incompatible local communication protocol",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            rejected: {
              description: "Daemon stop failed",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
          } as const;

          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                stopped: {
                  description: "Local daemon is stopped",
                  exitCode: 0,
                  schema: daemonStopOutputSchema,
                },
                alreadyStopped: {
                  description: "Local daemon was already stopped",
                  exitCode: 0,
                  schema: daemonStopOutputSchema,
                },
              },
            },
            failures: failureDefinitions,
            handler: async ({ dependencies, outcome }) => {
              const res = await executeDaemonStopCommand(dependencies);
              if (res.kind === "failure") {
                return mapDaemonCommandFailure(res, outcome);
              }
              return res.result.alreadyStopped
                ? outcome.data.alreadyStopped(res.result)
                : outcome.data.stopped(res.result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  stopped: formatDaemonStopResultText,
                  alreadyStopped: formatDaemonStopResultText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  blocked: formatDaemonFailureText,
                  unresponsive: formatFailureTextLine,
                  addressInUse: formatFailureTextLine,
                  nodeConflict: formatFailureTextLine,
                  protocolIncompatible: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("daemonRestart")({
        kind: "command",
        parent: "daemon",
        name: "restart",
        description:
          "Safely stop and restart the local node daemon (pre-validating on-disk configuration before stopping a running daemon).",
        helpSupplement: text.lines([
          "When running, validates on-disk config.json and checks active/unclear turn blockers BEFORE stopping (leaving the healthy daemon running if either check fails). When already stopped, starts a fresh daemon if config is valid.",
        ]),
        input: daemonRestartInputSchema,
        outputs: (mode) => {
          const failureDefinitions = {
            managedForbidden: {
              description:
                "Nested daemon restart from a managed sub-agent is forbidden",
              exitCode: 1,
              schema: cliFailurePayloadSchema,
            },
            blocked: {
              description:
                "Restart was refused before stopping because active or unclear/overlapping unknown turns remain",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            configConflict: {
              description:
                "On-disk config.json is invalid or corrupt; running daemon was left untouched",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            unresponsive: {
              description:
                "Daemon connection timed out or failed to become ready",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            addressInUse: {
              description:
                "Configured endpoint is occupied by another node or unrelated process",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            nodeConflict: {
              description:
                "State directory is managed on another endpoint or node identity conflicts",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            protocolIncompatible: {
              description:
                "Running daemon uses an incompatible local communication protocol",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
            rejected: {
              description: "Daemon restart failed",
              exitCode: 1,
              schema: daemonFailurePayloadSchema,
            },
          } as const;

          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                running: {
                  description: "Local daemon restarted and ready for requests",
                  exitCode: 0,
                  schema: daemonStatusOutputSchema,
                },
              },
            },
            failures: failureDefinitions,
            handler: async ({ dependencies, outcome }) => {
              const res = await executeDaemonRestartCommand(dependencies);
              if (res.kind === "failure") {
                return mapDaemonCommandFailure(res, outcome);
              }
              return outcome.data.running(res.status);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  running: formatDaemonStatusText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  blocked: formatDaemonFailureText,
                  configConflict: formatDaemonFailureText,
                  unresponsive: formatFailureTextLine,
                  addressInUse: formatFailureTextLine,
                  nodeConflict: formatFailureTextLine,
                  protocolIncompatible: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("setup")({
        kind: "command",
        parent: "star",
        name: "setup",
        description:
          "Save, validate, or hot-apply non-interactive node settings.",
        helpSupplement: text.lines([
          "Passive node configuration:",
          "  Atomically updates single-hub node configuration on disk and hot-reloads an already-running daemon without ever starting a stopped daemon.",
          "  `--no-hub` immediately pauses reporting and heartbeats (new sessions and ticket operations stay `local_only`) while retaining queued archive uploads, preserving existing sessions' immutable archive destinations, and reporting the retained Hub URL, pending upload count, open archived session IDs, and retained archived worktree session IDs. While unfinished work remains for the original Hub, switching to a different `--hub-url` fails with `HUB_SWITCH_BLOCKED` even when paused; updating the token for the same `--hub-url` succeeds immediately.",
          "  Reporting scope & transcript boundary: whether a ticket graph change uploads depends on the node setting at write time, and `ticketChangeOrigin` links upload only when both the originating turn/session and the ticket write report to the same Hub (never backfilled later). Ticket text pasted into a prompt or returned by harness tool output enters the session transcript verbatim and follows that session's archive destination; Star does not rewrite transcript text or infer structured ticket write-origin links from it.",
          "  `--apply` validates on-disk config.json and applies it if a daemon is running (validating silently on disk when stopped). Rejected under `STAR_MANAGED`.",
        ]),
        examples: [
          {
            input: {
              hubUrl: "https://hub.example.com",
              tokenStdin: true,
            },
          },
          {
            input: {
              noHub: true,
            },
          },
          {
            input: {
              apply: true,
            },
          },
        ],
        fields: {
          nodeName: {
            kind: "valueOption",
            longOption: "--node-name",
            placeholder: "name",
            description:
              "Pre-configure node identity before initialization (refused if already initialized with a different identifier).",
          },
          hubUrl: {
            kind: "valueOption",
            longOption: "--hub-url",
            placeholder: "url",
            description:
              "Target archive hub URL (must be paired with --token-stdin).",
          },
          tokenStdin: {
            kind: "flag",
            longOption: "--token-stdin",
            description:
              "Read the ingest token non-interactively from piped stdin without echoing secrets.",
          },
          noHub: {
            kind: "flag",
            longOption: "--no-hub",
            description:
              "Pause node reporting and heartbeats immediately (new sessions stay `local_only`), keeping queued uploads and the original Hub lock while unfinished work remains, and reporting pending counts and session IDs.",
          },
          apply: {
            kind: "flag",
            longOption: "--apply",
            description:
              "Validate the on-disk config.json and hot-reload it into a running daemon without starting one.",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["nodeName", "hubUrl", "tokenStdin", "noHub", "apply"],
            min: 1,
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "hubUrl" }],
            onMatch: { require: ["tokenStdin"] },
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "tokenStdin" }],
            onMatch: { require: ["hubUrl"] },
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "noHub" }],
            onMatch: { forbid: ["hubUrl", "tokenStdin"] },
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "apply" }],
            onMatch: {
              forbid: ["nodeName", "hubUrl", "tokenStdin", "noHub"],
            },
          },
        ],
        input: setupInputSchema,
        outputs: (mode) => {
          const failureDefinitions = {
            managedForbidden: {
              description: "Managed subagent callers are blocked",
              exitCode: 1,
              schema: cliFailurePayloadSchema,
            },
            nodeConflict: {
              description: "Node identity is already initialized or conflicts",
              exitCode: 1,
              schema: setupFailurePayloadSchema,
            },
            configConflict: {
              description:
                "Node configuration file is corrupt or missing on disk, or Hub switching is blocked by unfinished work",
              exitCode: 1,
              schema: setupFailurePayloadSchema,
            },
            unresponsive: {
              description:
                "Configuration was saved or checked but live reload communication failed",
              exitCode: 1,
              schema: setupFailurePayloadSchema,
            },
            rejected: {
              description: "Invalid node name, hub URL, or ingest token",
              exitCode: 1,
              schema: setupFailurePayloadSchema,
            },
          } as const;

          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                configured: {
                  description:
                    "Node configuration was validated and saved atomically",
                  exitCode: 0,
                  schema: setupOutputSchema,
                },
                applied: {
                  description:
                    "On-disk configuration was validated and applied to running daemon if active",
                  exitCode: 0,
                  schema: setupOutputSchema,
                },
              },
            },
            failures: failureDefinitions,
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeSetupCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapSetupCommandFailure(res, outcome);
              }
              return res.result.action === "applied"
                ? outcome.data.applied(res.result)
                : outcome.data.configured(res.result);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  configured: formatSetupResultText,
                  applied: formatSetupResultText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  nodeConflict: formatFailureTextLine,
                  configConflict: formatFailureTextLine,
                  unresponsive: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      tickets: {
        kind: "commandGroup",
        parent: "star",
        name: "tickets",
        description:
          "Initialize, check, create, inspect, list, update, and query local history for Markdown ticket graphs.",
        helpSupplement: text.lines([
          "Local-only operation:",
          "  All `star tickets` subcommands read and write the graph configuration (`star-tickets.json` by default) and Markdown ticket files inside `ticketsDir`, storing local operation history outside the project in this node's local ticket history storage. They never require node setup, a running daemon, harnesses, or a Hub.",
          "  Hub reporting & transcript boundary: ticket changes upload according to the node reporting setting active when each write runs; a write-origin link (`ticketChangeOrigin`) uploads only when both the originating turn/session and the ticket write report to the same Hub (never backfilled after later setting changes). Ticket text pasted into prompts or emitted by harness tool output is archived verbatim inside that session's transcript; Star never rewrites transcript text or infers `ticketChangeOrigin` from it.",
          "  Managed sub-agents (`STAR_MANAGED=1`) may run `star tickets` directly without `--allow-nested-dispatch` (except `history --turn`, which requires nested dispatch authorization); doing so never grants session control, `setup`/`daemon` access, or `star-hub` access.",
          "  Queries (`check`, `list`, `show`, `history`) are strictly read-only and never add history observations.",
          "  Ticket IDs are preserved verbatim as strings (leading zeros matter: `01` and `1` are distinct tickets). References inside ticket bodies (paths, URLs, commit hashes) are preserved unchanged and never accessed.",
          "  Legacy Tickets 2.0 configurations and ticket files lacking `id` are rejected with `UNSUPPORTED_LEGACY_TICKET_FORMAT` without modifying original files.",
          "  Run `star tickets --schema` for this group directory or `star tickets <subcommand> --schema` for a command summary.",
        ]),
      },

      ...define.command("ticketsCheck")({
        kind: "command",
        parent: "tickets",
        name: "check",
        description:
          "Validate ticket graph integrity without modifying any file.",
        helpSupplement: text.lines([
          "Strictly read-only: checks all Markdown files inside `ticketsDir` for invalid fields, malformed frontmatter, duplicate ticket IDs, missing prerequisites, self-dependencies, dependency cycles (with `cyclePath`), and unsupported legacy Tickets 2.0 files.",
          "Exits 0 when `ok` is true and 1 (`issuesFound`) when structural issues are detected.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
        },
        examples: [
          {
            input: {},
          },
          {
            input: {
              config: "custom-tickets.json",
            },
          },
        ],
        input: ticketsCheckInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                checked: {
                  description: "Ticket graph check passed with no issues",
                  exitCode: 0,
                  schema: ticketsCheckOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description: "Ticket graph check conflict",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description:
                  "Filesystem read failed for graph config or directory",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid graph configuration",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              issuesFound: {
                description: "One or more structural issues found in the graph",
                exitCode: 1,
                schema: ticketsCheckOutputSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsCheckCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              if (!res.data.ok) {
                return outcome.failure.issuesFound(res.data);
              }
              return outcome.data.checked(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  checked: presentTicketsCheckText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatFailureTextLine,
                  unsupportedFormat: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  storageError: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                  issuesFound: presentTicketsCheckText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsInit")({
        kind: "command",
        parent: "tickets",
        name: "init",
        description:
          "Initialize a new local Markdown ticket graph configuration and tickets directory.",
        helpSupplement: text.lines([
          "Creates a new Star ticket graph configuration with a unique stable `ticketGraphId` (`tg_*`), normalized `ticketsDir`, and caller-declared `completedStatuses`.",
          "Refuses to overwrite an existing graph config or adopt a legacy Tickets 2.0 configuration or ticket file.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          ticketsDir: {
            kind: "valueOption",
            longOption: "--tickets-dir",
            placeholder: "relPath",
            description:
              "Relative POSIX directory for ticket Markdown files (default: issues).",
          },
          completedStatus: {
            kind: "repeatableOption",
            longOption: "--completed-status",
            placeholder: "status",
            description:
              "Status value that counts as completed in this graph (repeat to add multiple; at least one required).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["completedStatus"],
            min: 1,
          },
        ],
        examples: [
          {
            input: {
              ticketsDir: "issues",
              completedStatus: ["resolved"],
            },
          },
          {
            input: {
              config: "custom-tickets.json",
              ticketsDir: "docs/issues",
              completedStatus: ["done", "closed"],
            },
          },
        ],
        input: ticketsInitInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                initialized: {
                  description: "Ticket graph initialized",
                  exitCode: 0,
                  schema: ticketsInitOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Existing legacy Tickets 2.0 configuration or ticket file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description: "Ticket graph configuration already exists",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read or write failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid ticket graph initialization input",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsInitCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.initialized(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  initialized: presentTicketsInitText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsCreate")({
        kind: "command",
        parent: "tickets",
        name: "create",
        description:
          "Create a single Markdown ticket with an explicit or auto-assigned ticket ID.",
        helpSupplement: text.lines([
          "Writes a single Markdown file with explicit string `id` (preserving leading zeros), `status`, and `blocked_by` frontmatter.",
          "Fails without modifying existing files if the requested ticket ID or target filename already exists. Body references (paths, URLs, commit hashes) are preserved verbatim and never accessed.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          id: {
            kind: "valueOption",
            longOption: "--id",
            placeholder: "ticketId",
            description:
              "Explicit ticket ID (leading zeros preserved; auto-assigned when omitted).",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "status",
            description: "Initial status string for the ticket.",
          },
          blockedBy: {
            kind: "repeatableOption",
            longOption: "--blocked-by",
            placeholder: "ticketId",
            description:
              "Direct prerequisite ticket ID (repeat for multiple prerequisites).",
          },
          body: {
            kind: "valueOption",
            longOption: "--body",
            placeholder: "markdown",
            description:
              "Markdown body text for the ticket (mutually exclusive with --body-stdin).",
          },
          bodyStdin: {
            kind: "flag",
            longOption: "--body-stdin",
            description:
              "Read raw Markdown ticket body verbatim from piped or redirected stdin (mutually exclusive with --body).",
          },
          filename: {
            kind: "valueOption",
            longOption: "--filename",
            placeholder: "relPath",
            description:
              "Optional relative POSIX '.md' path inside ticketsDir (default: <id>.md).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["status"],
            min: 1,
            max: 1,
          },
          {
            kind: "count",
            fields: ["body", "bodyStdin"],
            max: 1,
          },
        ],
        examples: [
          {
            input: {
              id: "01",
              status: "open",
              body: "# First ticket\n",
            },
          },
          {
            input: {
              status: "open",
              blockedBy: ["01"],
              bodyStdin: true,
            },
          },
        ],
        input: ticketsCreateInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                created: {
                  description: "Ticket Markdown file created",
                  exitCode: 0,
                  schema: ticketsCreateOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or ticket file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Ticket ID or target file already exists, or graph has duplicate IDs",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read or write failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              aborted: {
                description: "Reading ticket body from stdin was aborted",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid ticket input, config, or existing ticket Markdown",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsCreateCommand(
                dependencies,
                input,
              );
              if (res.kind === "aborted") {
                return outcome.failure.aborted({
                  code: res.code,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.created(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  created: presentTicketsCreateText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  aborted: formatFailureTextLine,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsBatch")({
        kind: "command",
        parent: "tickets",
        name: "batch",
        description:
          "Create or backfill multiple tickets in one pre-checked batch with temporary refs.",
        helpSupplement: text.lines([
          "Reads a JSON object `{ tickets: [{ ref?, id?, status, blockedBy?, body, filename? }] }` from `--input <file>` or `--input-stdin` (mutually exclusive, exactly one required).",
          "Pre-checks the entire batch against existing tickets (duplicates, ID/file conflicts, invalid fields, missing prerequisites, self-dependencies, and cycles) before writing any file or history record.",
          "If a filesystem write fails mid-batch, already-written files are kept, subsequent entries are marked `not_attempted`, `refToTicketId` and per-item `fileState`/`historyState` are reported, and callers only need to retry unfinished entries.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          input: {
            kind: "valueOption",
            longOption: "--input",
            placeholder: "file",
            description:
              "Path to a JSON file containing `{ tickets: [...] }` (mutually exclusive with --input-stdin).",
          },
          inputStdin: {
            kind: "flag",
            longOption: "--input-stdin",
            description:
              "Read JSON batch input `{ tickets: [...] }` from piped or redirected stdin (mutually exclusive with --input).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["input", "inputStdin"],
            min: 1,
            max: 1,
          },
        ],
        examples: [
          {
            input: {
              input: "batch-tickets.json",
            },
          },
          {
            input: {
              inputStdin: true,
            },
          },
        ],
        input: ticketsBatchInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                created: {
                  description: "Batch ticket files created",
                  exitCode: 0,
                  schema: ticketsBatchOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description:
                  "Ticket graph configuration, input file, or referenced prerequisite was not found",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or ticket file is unsupported",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Duplicate ref/ID, existing ID/file conflict, self-dependency, or dependency cycle",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
              storageError: {
                description:
                  "Filesystem read or write failed (check items for partial progress)",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
              aborted: {
                description: "Reading batch JSON from stdin was aborted",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid batch JSON input, ticket fields, or graph configuration",
                exitCode: 1,
                schema: ticketBatchFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsBatchCommand(dependencies, input);
              if (res.kind === "aborted") {
                return outcome.failure.aborted({
                  code: res.code,
                  message: res.message,
                });
              }
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.created(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  created: presentTicketsBatchText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  aborted: formatFailureTextLine,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsShow")({
        kind: "command",
        parent: "tickets",
        name: "show",
        description:
          "Read a single ticket by exact ticket ID without rewriting any file.",
        helpSupplement: text.lines([
          "Strictly read-only: scans `ticketsDir` recursively by frontmatter `id` (leading zeros preserved: `01` and `1` are distinct) so tickets remain addressable after edits, title changes, or moves inside `ticketsDir`.",
          "Reports `blockedBy`, `unfinishedDirectPrerequisites`, `completed`, and raw `body`.",
        ]),
        fields: {
          ticketId: {
            kind: "positional",
            placeholder: "ticketId",
            description: "Exact ticket ID (leading zeros preserved).",
          },
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
        },
        examples: [
          {
            input: {
              ticketId: "01",
            },
          },
        ],
        input: ticketsShowInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Ticket record read from disk",
                  exitCode: 0,
                  schema: ticketsShowOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph config or ticket ID was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or ticket file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description: "Duplicate ticket ID detected in graph",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid ticket ID, config, or ticket Markdown file",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsShowCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.found(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  found: presentTicketsShowText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatFailureTextLine,
                  unsupportedFormat: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  storageError: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsList")({
        kind: "command",
        parent: "tickets",
        name: "list",
        description:
          "List tickets in a local ticket graph with optional direct-prerequisite and status filters.",
        helpSupplement: text.lines([
          "Strictly read-only: scans `ticketsDir` recursively and fails loudly on missing, legacy, malformed, or duplicate ticket entries rather than returning an empty list.",
          "When `--filter unblocked` or `--filter blocked` is used, only uncompleted tickets are returned, evaluated strictly against unfinished direct prerequisites.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          filter: {
            kind: "valueOption",
            longOption: "--filter",
            placeholder: "all|unblocked|blocked",
            description:
              "Filter tickets: 'all' (default), 'unblocked' (uncompleted with no unfinished direct prerequisites), or 'blocked' (uncompleted with unfinished direct prerequisites).",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "status",
            description: "Optional exact status string filter.",
          },
        },
        examples: [
          {
            input: {},
          },
          {
            input: {
              filter: "unblocked",
            },
          },
          {
            input: {
              config: "custom-tickets.json",
              status: "open",
            },
          },
        ],
        input: ticketsListInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                listed: {
                  description: "Ticket list read from disk",
                  exitCode: 0,
                  schema: ticketsListOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or ticket file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description: "Duplicate ticket ID detected in graph",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid config or ticket Markdown file",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsListCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.listed(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  listed: presentTicketsListText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatFailureTextLine,
                  unsupportedFormat: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  storageError: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsStatus")({
        kind: "command",
        parent: "tickets",
        name: "status",
        description:
          "Update the status of one or more tickets without overriding prerequisites or rewriting unrelated content.",
        helpSupplement: text.lines([
          "Validates that every target ticket ID resolves uniquely before writing any file. Unrelated structural errors in other tickets do not block updating valid target tickets.",
          "Rewrites only the frontmatter `status` line, preserving unrelated frontmatter fields, line endings, body text, and ticket IDs.",
        ]),
        fields: {
          ticketIds: {
            kind: "variadicPositional",
            placeholder: "ticketId",
            description:
              "One or more exact ticket IDs (leading zeros preserved).",
          },
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          status: {
            kind: "valueOption",
            longOption: "--status",
            placeholder: "status",
            description:
              "Target status string (any non-empty single-line value; completion follows graph config).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["status"],
            min: 1,
            max: 1,
          },
        ],
        examples: [
          {
            input: {
              ticketIds: ["01"],
              status: "resolved",
            },
          },
          {
            input: {
              ticketIds: ["01", "02"],
              status: "in-progress",
            },
          },
        ],
        input: ticketsStatusInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                updated: {
                  description: "Ticket status updated",
                  exitCode: 0,
                  schema: ticketsStatusOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph config or target ticket not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or target file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description: "Target ticket ID is ambiguous (duplicate ID)",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read or write failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid status update arguments, config, or target file",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsStatusCommand(
                dependencies,
                input,
              );
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.updated(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  updated: presentTicketsStatusText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsDeps")({
        kind: "command",
        parent: "tickets",
        name: "deps",
        description:
          "Replace or clear direct prerequisites (`blocked_by`) for a single ticket.",
        helpSupplement: text.lines([
          "Specify either one or more `--set <ticketId>` flags or `--clear` (mutually exclusive).",
          "Validates target uniqueness, prerequisite existence and uniqueness, self-dependencies, and cycles through the target ticket while tolerating unrelated structural errors elsewhere in the graph.",
        ]),
        fields: {
          ticketId: {
            kind: "positional",
            placeholder: "ticketId",
            description: "Exact target ticket ID (leading zeros preserved).",
          },
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
          set: {
            kind: "repeatableOption",
            longOption: "--set",
            placeholder: "ticketId",
            description:
              "Direct prerequisite ticket ID to set (repeat for multiple; mutually exclusive with --clear).",
          },
          clear: {
            kind: "flag",
            longOption: "--clear",
            description:
              "Clear all direct prerequisites (mutually exclusive with --set).",
          },
        },
        usageConstraints: [
          {
            kind: "count",
            fields: ["set", "clear"],
            min: 1,
          },
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "set" },
              { kind: "present", field: "clear" },
            ],
          },
        ],
        examples: [
          {
            input: {
              ticketId: "15",
              set: ["16"],
            },
          },
          {
            input: {
              ticketId: "15",
              clear: true,
            },
          },
        ],
        input: ticketsDepsInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                updated: {
                  description: "Ticket direct prerequisites updated",
                  exitCode: 0,
                  schema: ticketsDepsOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description:
                  "Ticket graph config, target ticket, or prerequisite ticket not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration or target file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description:
                  "Target or prerequisite ID is ambiguous, self-dependency, or dependency cycle",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Filesystem read or write failed",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid dependency update arguments, config, or target file",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsDepsCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.updated(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  updated: presentTicketsDepsText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsHistory")({
        kind: "command",
        parent: "tickets",
        name: "history",
        description:
          "Query local ticket graph or single-ticket observation history without adding new records.",
        helpSupplement: text.lines([
          "Strictly read-only: reads this node's local ticket history storage without starting a daemon or adding observations.",
          "Use `--config <path>` (default: `star-tickets.json` in cwd) or `--graph-id <id>` (mutually exclusive) so history remains queryable even after moving or deleting the original worktree.",
          "Pass `--turn <turnId>` to reverse-lookup ticket writes confirmed from a specific turn (works with or without `--config`/`--graph-id`; in managed sessions, `--turn` requires nested dispatch authorization and fails with `MANAGED_RECURSION_FORBIDDEN` otherwise).",
          "Pass `--replica <copyRoot>` to filter observations to a single replica directory, `--ticket <ticketId>` to filter to one exact ticket ID (leading zeros preserved), `--include-content` to include saved Markdown snapshots, and `--limit`/`--cursor` for opaque cursor pagination.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (mutually exclusive with --graph-id; default: star-tickets.json in cwd).",
          },
          graphId: {
            kind: "valueOption",
            longOption: "--graph-id",
            placeholder: "ticketGraphId",
            description:
              "Stable ticket graph identifier `tg_*` (mutually exclusive with --config; works after worktree deletion).",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description:
              "Optional origin turn ID filter to reverse-lookup writes confirmed from that turn (works without --config or --graph-id).",
          },
          replica: {
            kind: "valueOption",
            longOption: "--replica",
            placeholder: "copyRoot",
            description:
              "Optional replica copy root directory filter (resolved against cwd).",
          },
          ticket: {
            kind: "valueOption",
            longOption: "--ticket",
            placeholder: "ticketId",
            description:
              "Optional exact ticket ID filter (leading zeros preserved).",
          },
          includeContent: {
            kind: "flag",
            longOption: "--include-content",
            description:
              "Include full saved Markdown snapshots for returned items.",
          },
          limit: {
            kind: "valueOption",
            longOption: "--limit",
            placeholder: "n",
            description:
              "Maximum observations to return per page (1-200, default: 50).",
          },
          cursor: {
            kind: "valueOption",
            longOption: "--cursor",
            placeholder: "token",
            description:
              "Opaque pagination cursor returned by a previous history query.",
          },
        },
        usageConstraints: [
          {
            kind: "forbiddenCombination",
            all: [
              { kind: "present", field: "config" },
              { kind: "present", field: "graphId" },
            ],
          },
        ],
        examples: [
          {
            input: {},
          },
          {
            input: {
              graphId: "tg_0123456789abcdef01234567",
              ticket: "01",
              includeContent: true,
              limit: "20",
            },
          },
          {
            input: {
              turn: "trn_0123456789abcdef01234567",
              includeContent: true,
            },
          },
        ],
        input: ticketsHistoryInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                listed: {
                  description: "Local ticket history page returned",
                  exitCode: 0,
                  schema: ticketsHistoryOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description:
                  "State directory or history database generation is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description:
                  "Local ticket history database could not be read or is corrupt",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description:
                  "Invalid history query arguments, ticket ID, limit, or pagination cursor",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsHistoryCommand(
                dependencies,
                input,
              );
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.listed(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  listed: presentTicketsHistoryText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatFailureTextLine,
                  unsupportedFormat: formatFailureTextLine,
                  conflict: formatFailureTextLine,
                  storageError: formatFailureTextLine,
                  rejected: formatFailureTextLine,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsForkId")({
        kind: "command",
        parent: "tickets",
        name: "fork-id",
        description:
          "Assign a new ticketGraphId to a copied graph config without altering tickets or original history.",
        helpSupplement: text.lines([
          "Replaces only `ticketGraphId` in the target config file with a fresh `tg_*` identifier.",
          "All ticket Markdown files, IDs, dependencies, bodies, the original replica, and the original graph's history remain unchanged. Records a `fork_id` observation for the new graph referencing `previousTicketGraphId`.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
        },
        examples: [
          {
            input: {},
          },
          {
            input: {
              config: "custom-tickets.json",
            },
          },
        ],
        input: ticketsForkIdInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                forked: {
                  description: "Ticket graph ID forked cleanly",
                  exitCode: 0,
                  schema: ticketsForkIdOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description:
                  "State directory or history database generation is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Failed to update ticket graph configuration",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid ticket graph configuration or arguments",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsForkIdCommand(
                dependencies,
                input,
              );
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.forked(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  forked: presentTicketsForkIdText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),

      ...define.command("ticketsSync")({
        kind: "command",
        parent: "tickets",
        name: "sync",
        description:
          "Explicitly scan a replica and record a graph-wide observation with manifest or gaps.",
        helpSupplement: text.lines([
          "Scans the replica's current graph config and all Markdown ticket files without modifying project files.",
          'When all directories and ticket files are read and valid, records `completeness: "complete"` with `manifestTicketIds` and each ticket\'s full Markdown snapshot at `observedAt`. If any directory, file, format, or duplicate-ID gap occurs, records `completeness: "incomplete"`, omits `manifestTicketIds`, and lists each gap alongside successfully read tickets.',
          "Read queries never auto-collect editor edits; each `sync` creates a new observation ID and `observedAt` distinct from unknown editor modification times.",
        ]),
        fields: {
          config: {
            kind: "valueOption",
            longOption: "--config",
            placeholder: "path",
            description:
              "Path to the ticket graph config file (default: star-tickets.json in cwd).",
          },
        },
        examples: [
          {
            input: {},
          },
          {
            input: {
              config: "custom-tickets.json",
            },
          },
        ],
        input: ticketsSyncInputSchema,
        outputs: (mode) => {
          const execution = mode.atomic({
            success: {
              kind: "data",
              variants: {
                synced: {
                  description: "Ticket graph sync observation recorded",
                  exitCode: 0,
                  schema: ticketsSyncOutputSchema,
                },
              },
            },
            failures: {
              managedForbidden: {
                description: "Caller is forbidden from running this command",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              notFound: {
                description: "Ticket graph configuration was not found",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              unsupportedFormat: {
                description:
                  "Legacy Tickets 2.0 configuration file is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              conflict: {
                description:
                  "State directory or history database generation is unsupported",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              storageError: {
                description: "Failed to read ticket graph configuration",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
              rejected: {
                description: "Invalid ticket graph configuration or arguments",
                exitCode: 1,
                schema: ticketFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeTicketsSyncCommand(dependencies, input);
              if (res.kind === "failure") {
                return mapTicketCommandFailure(res, outcome);
              }
              return outcome.data.synced(res.data);
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  synced: presentTicketsSyncText,
                },
                failures: {
                  managedForbidden: formatFailureTextLine,
                  notFound: formatTicketFailurePayloadText,
                  unsupportedFormat: formatTicketFailurePayloadText,
                  conflict: formatTicketFailurePayloadText,
                  storageError: formatTicketFailurePayloadText,
                  rejected: formatTicketFailurePayloadText,
                },
              }),
            },
          };
        },
      }),
    },
  });
}

/**
 * Parses and executes a CLI invocation against the `star` contract and returns
 * the process exit code (`0` on success or stdout `EPIPE`, `1` on declared failure,
 * `2` on usage failure, and `70` on unexpected runtime or write failure).
 */
export async function runCli(runtime: CliRuntime): Promise<number> {
  let parsedInvocation:
    | { readonly command: string; readonly outputMode: string }
    | undefined;
  try {
    const managedEnv = inspectManagedCallerEnv(runtime.env);
    const args = runtime.argv.slice(2);
    if (managedEnv.isManaged) {
      const topLevelCommand = extractTopLevelCommandToken(args);
      const isAllowedTickets = args[0] === "tickets";
      if (
        !isAllowedTickets &&
        (!managedEnv.hasDaemonCredentials ||
          (topLevelCommand !== undefined &&
            isRestrictedManagedCommand(topLevelCommand)))
      ) {
        try {
          await runtime.write(
            formatManagedSubagentCliFailure({
              command: "star",
            }),
          );
        } catch (error) {
          if (
            error instanceof CliWriteError &&
            error.destination === "stdout" &&
            isNodeBrokenPipe(error)
          ) {
            return 0;
          }
        }
        return 1;
      }
    }
    const contract = createStarCliContract(runtime.identity);
    const invocation = parseCliInvocation(contract, args);
    if (
      managedEnv.isManaged &&
      invocation.kind === "parsed" &&
      (isRestrictedManagedCommand(invocation.command) ||
        (!managedEnv.hasDaemonCredentials &&
          !isTicketsCommandId(invocation.command)))
    ) {
      try {
        await runtime.write(
          formatManagedSubagentCliFailure({
            command: "star",
          }),
        );
      } catch (error) {
        if (
          error instanceof CliWriteError &&
          error.destination === "stdout" &&
          isNodeBrokenPipe(error)
        ) {
          return 0;
        }
      }
      return 1;
    }
    if (invocation.kind === "parsed") {
      parsedInvocation = {
        command: invocation.command,
        outputMode: invocation.outputMode,
      };
    }
    const dependencies: StarCliDependencies = {
      cwd: runtime.cwd,
      env: runtime.env,
      ...(runtime.stdin !== undefined ? { stdin: runtime.stdin } : {}),
      ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
      ...(runtime.settleSignal !== undefined
        ? { settleSignal: runtime.settleSignal }
        : {}),
      ...(runtime.waitTimeoutMs !== undefined
        ? { waitTimeoutMs: runtime.waitTimeoutMs }
        : {}),
    };
    const result =
      invocation.kind === "parsed"
        ? await executeCli(contract, {
            invocation,
            dependencies,
            write: runtime.write,
          })
        : await executeCli(contract, {
            invocation,
            write: runtime.write,
          });
    return result.exitCode;
  } catch (error) {
    if (
      error instanceof CliWriteError &&
      error.destination === "stdout" &&
      isNodeBrokenPipe(error)
    ) {
      return 0;
    }
    if (isStarClientError(error)) {
      const outputMode = parsedInvocation?.outputMode ?? "structured";
      const command = parsedInvocation?.command ?? "star";
      const payload = buildDaemonFailurePayload(error);
      const chunk =
        outputMode === "text"
          ? `${formatFailureTextString(payload)}\n`
          : `${JSON.stringify({
              schemaVersion: "3",
              command,
              outputMode,
              kind: "failure",
              variant: classifyDaemonFailureVariant(error),
              data: payload,
            })}\n`;
      try {
        await runtime.write({
          destination: "stderr",
          chunk,
        });
      } catch {
        // Preserve controlled failure exit code even if stderr write fails.
      }
      return 1;
    }
    try {
      await runtime.write({
        destination: "stderr",
        chunk:
          "Command execution failed; check your runtime environment or report this issue.\n",
      });
    } catch {
      // Preserve the original failure exit code even when the diagnostic stream cannot be written.
    }
    return 70;
  }
}
