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
  detectCliOutputModeFromArgv,
  formatManagedSubagentCliFailure,
  isManagedSubagentEnv,
  isTerminalTurnStatus,
  type AgentSession,
  type DaemonStatusResult,
  type DaemonStopBlocker,
  type DaemonStopResult,
  type ExecutionTarget,
  type ObservedTarget,
  type SessionArchiveSyncStatus,
  type TargetDivergence,
  type Turn,
  type TurnError,
  type TurnStatus,
  type Workspace,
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
  executeTranscriptCommand,
  executeWaitCommand,
  fetchModelsCatalog,
  streamSessionMilestones,
  type DaemonCommandResult,
  type InvokeCommandResult,
  type SetupCommandResult,
  type StarCliDependencies,
} from "./cli/handlers.ts";
import { normalizeCliArgv } from "./cli/normalize-argv.ts";
import {
  presentLocalAttachmentFailureText,
  presentLocalAttachmentText,
  presentLocalEntryText,
  presentLocalExportText,
  presentLocalLedgerText,
  presentLocalTranscriptText,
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
  transcriptInputSchema,
  transcriptOutputSchema,
  turnStatusOutputSchema,
  waitInputSchema,
  waitOutputSchema,
} from "./cli/schemas.ts";
import { toSafeTextLines, toSingleSafeLine } from "./cli/text-helpers.ts";
import { isStarClientError, type NodeSetupResult } from "./client/index.ts";
import { DaemonRpcError } from "./rpc/ensure-daemon.ts";

function formatObservedTargetLabel(observed: ObservedTarget): string {
  const parts: string[] = [];
  if (observed.provider !== undefined) {
    parts.push(`provider=${observed.provider}`);
  }
  if (observed.model !== undefined) {
    parts.push(`model=${observed.model}`);
  }
  if (observed.effort !== undefined) {
    parts.push(`effort=${observed.effort}`);
  }
  if (observed.harnessVersion !== undefined) {
    parts.push(`version=${observed.harnessVersion}`);
  }
  if (parts.length === 0 && observed.nativeSessionId !== undefined) {
    parts.push(`nativeSessionId=${observed.nativeSessionId}`);
  }
  return parts.join(" ");
}

function formatTargetObservationLines(options: {
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
}): string[] {
  const lines: string[] = [];
  const effectiveObserved =
    options.observedTarget ?? options.targetDivergence?.observed;
  if (effectiveObserved !== undefined) {
    const label = formatObservedTargetLabel(effectiveObserved);
    if (label.length > 0) {
      lines.push(`ObservedTarget: ${toSingleSafeLine(label, label)}`);
    }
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

function formatTurnOutcomeFailureText(payload: {
  readonly turnId?: string | undefined;
  readonly status?: string | undefined;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly message: string;
}) {
  return text.lines([
    toSingleSafeLine(
      `Turn ${payload.turnId ?? ""} (${payload.status ?? "failed"}): ${payload.message}`,
      "Turn failed.",
    ),
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
  ]);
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
  if (ws.baseCommit !== undefined || ws.headCommit !== undefined) {
    lines.push(
      `Commits: baseCommit=${ws.baseCommit ?? "-"} headCommit=${ws.headCommit ?? "-"}`,
    );
  }
  if (ws.dirty !== undefined) {
    const anyDirty =
      ws.dirty.staged || ws.dirty.unstaged || ws.dirty.untrackedProtected;
    lines.push(
      `Dirty: any=${String(anyDirty)} staged=${String(ws.dirty.staged)} unstaged=${String(ws.dirty.unstaged)} untrackedProtected=${String(ws.dirty.untrackedProtected)} ignoredOnly=${String(ws.dirty.ignoredOnly)}`,
    );
  }
  if (ws.preservedGitRef !== undefined) {
    lines.push(`PreservedGitRef: ${ws.preservedGitRef}`);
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
        ? [`nodeLastContactAt=${nodeContact}`]
        : []),
      ...(sync.lastSyncError !== undefined
        ? [`error=${toSingleSafeLine(sync.lastSyncError, sync.lastSyncError)}`]
        : []),
    ];
    return `pending (${parts.join(", ")})`;
  }
  return `confirmed (session-wide${nodeContact !== undefined ? `, nodeLastContactAt=${nodeContact}` : ""})`;
}

function formatFailureTextString(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
}): string {
  const actionSuffix =
    payload.recommendedAction !== undefined
      ? ` Next: ${payload.recommendedAction}`
      : "";
  return toSingleSafeLine(
    `[${payload.code}] ${payload.message}${actionSuffix}`,
    "Request failed.",
  );
}

function formatFailureTextLine(payload: {
  readonly code: string;
  readonly message: string;
  readonly recommendedAction?: string | undefined;
}) {
  return text.line(formatFailureTextString(payload));
}

function buildDaemonFailurePayload(failure: {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}) {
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

function classifyDaemonFailureVariant(failure: {
  readonly category: string;
  readonly code: string;
}):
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

function buildSetupFailurePayload(failure: {
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}) {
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
    `Node setup ${result.action} (archive=${archiveSummary}, source=${result.effectiveSource}).`,
    `Config: ${result.configPath} (saved=${String(result.saved)}, applied=${String(result.appliedToDaemon)})`,
  ];
  if (result.nodeId !== undefined) {
    lines.push(`Node ID: ${result.nodeId}`);
  } else if (result.preConfiguredNodeId !== undefined) {
    lines.push(`Pre-configured Node ID: ${result.preConfiguredNodeId}`);
  }
  lines.push(
    result.daemonRunning
      ? `Daemon: running (pid=${String(result.pid ?? "")})`
      : "Daemon: not running (not started)",
  );
  lines.push(
    `Configured Hubs (${String(result.configuredHubUrls.length)}): ${result.configuredHubUrls.join(", ") || "none"}`,
  );
  if ((result.prunedHubUrls?.length ?? 0) > 0) {
    lines.push(`Pruned Retired Hubs: ${result.prunedHubUrls!.join(", ")}`);
  }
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
      `Config: state=${payload.config.configState} archive=${archiveLabel} source=${payload.config.effectiveSource}`,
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
    `Config: state=${payload.config.configState} archive=${archiveLabel} source=${payload.config.effectiveSource} pendingChanges=${String(payload.config.hasPendingConfigChanges)}`,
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
}) {
  const wtPath = payload.worktreePath ?? payload.session.workspace.worktreePath;
  return text.lines([
    `Session ${payload.session.sessionId} closed (lifecycle=${payload.session.lifecycle}, archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)}, worktreeRetained=${String(payload.worktreeRetained)}).`,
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
    ...(payload.preservedGitRef !== undefined
      ? [`PreservedGitRef: ${payload.preservedGitRef}`]
      : []),
  ]);
}

function buildAcceptedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: string;
  readonly executionTarget: ExecutionTarget;
  readonly effortSelection: string;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string | undefined;
}) {
  return text.lines([
    `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: ${payload.status}`,
    `Target: ${payload.executionTarget.harness}/${payload.executionTarget.model} (${payload.effortSelection}) | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`,
    ...formatTargetObservationLines({
      observedTarget: payload.observedTarget,
      targetDivergence: payload.targetDivergence,
    }),
  ]);
}

function buildCompletedTurnText(payload: {
  readonly sessionId: string;
  readonly turnId: string;
  readonly executionTarget: ExecutionTarget;
  readonly observedTarget?: ObservedTarget | undefined;
  readonly targetDivergence?: TargetDivergence | undefined;
  readonly resultText?: string | undefined;
  readonly archiveMode: string;
  readonly archiveHubUrl?: string | undefined;
}) {
  const header = `Session: ${payload.sessionId} | Turn: ${payload.turnId} | Status: completed | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`;
  const observationLines = formatTargetObservationLines({
    observedTarget: payload.observedTarget,
    targetDivergence: payload.targetDivergence,
  });
  const replyLines = toSafeTextLines(
    payload.resultText,
    "(No text result returned.)",
  );
  return text.lines([header, ...observationLines, ...replyLines]);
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
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
        readonly idempotentReplay: boolean;
        readonly reused: boolean;
      }) => TAccepted;
      completed: (p: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly status: "completed";
        readonly executionTarget: ExecutionTarget;
        readonly effortSelection: AgentSession["effortSelection"];
        readonly workspace: Workspace;
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
        readonly resultText?: string;
        readonly archiveMode: AgentSession["archiveMode"];
        readonly archiveHubUrl?: string;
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
        readonly observedTarget?: ObservedTarget;
        readonly targetDivergence?: TargetDivergence;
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
      idempotentReplay: result.idempotentReplay,
      reused: result.idempotentReplay,
    });
  }

  if (result.kind === "completed") {
    return outcome.data.completed({
      sessionId: result.session.sessionId,
      turnId: result.turn.turnId,
      status: "completed",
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
    ...(result.turn.observedTarget !== undefined
      ? { observedTarget: result.turn.observedTarget }
      : {}),
    ...(result.turn.targetDivergence !== undefined
      ? { targetDivergence: result.turn.targetDivergence }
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
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        default: "{usage} (default: {value})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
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
      description: text.line("Inspect command contracts and wire schemas."),
    }),
    usageFailureExitCode: 2,
    commands: {
      star: {
        kind: "rootGroup",
        name: identity.commandName,
        description:
          "Dispatch and manage local agent sessions across coding harnesses.",
      },

      ...define.command("models")({
        kind: "command",
        parent: "star",
        name: "models",
        description:
          "List native models and supported efforts discovered on this node.",
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description:
              "Working directory used when probing harness catalogs.",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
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
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const catalog = await fetchModelsCatalog(dependencies, input);
              return outcome.data.catalog(catalog);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  catalog: (payload) => {
                    const archiveText =
                      payload.archiveMode === "hub"
                        ? `hub (${payload.archiveHubUrl ?? "configured"})`
                        : payload.archiveConfigError !== undefined
                          ? `local-only (${toSingleSafeLine(payload.archiveConfigError, "invalid STAR_HUB_URL")})`
                          : "local-only (no Hub configured)";
                    const lines: [string, ...string[]] = [
                      `Node: ${payload.nodeId} | Archive: ${archiveText}`,
                    ];
                    for (const h of payload.harnesses) {
                      const ver =
                        h.version !== undefined ? ` (${h.version})` : "";
                      const msg =
                        h.message !== undefined
                          ? ` - ${toSingleSafeLine(h.message, "")}`
                          : "";
                      lines.push(
                        `Harness ${h.harness}${ver}: ${h.status}${msg}`,
                      );
                    }
                    if (payload.models.length === 0) {
                      lines.push("No enabled models discovered.");
                    } else {
                      for (const m of payload.models) {
                        const efforts =
                          m.supportedEfforts.length > 0
                            ? m.supportedEfforts.join(",")
                            : "harness-default";
                        const prov =
                          m.provider !== undefined
                            ? ` provider=${m.provider}`
                            : "";
                        lines.push(
                          `  ${m.harness}  ${m.model}${prov}  efforts=[${efforts}] enabled=${String(m.enabled)}`,
                        );
                      }
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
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
              "Optional explicit reasoning effort; omit to use the harness default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description: "Workspace isolation mode (worktree or inherit).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory for the session.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
          localOnly: {
            kind: "flag",
            longOption: "--local-only",
            description:
              "Keep this session strictly local on the node without uploading to any Hub.",
          },
        },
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  created: (payload) =>
                    text.lines([
                      `Session: ${payload.sessionId} | Status: ${payload.summaryStatus} | Archive: ${formatArchiveLabel(payload.archiveMode, payload.archiveHubUrl)}`,
                      `Target: ${payload.executionTarget.harness}/${payload.executionTarget.model} (${payload.effortSelection})`,
                      ...buildWorkspaceStatusLines(payload.workspace),
                    ]),
                },
                failures: {
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Configuration or idempotency conflict.",
                      ),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Create rejected."),
                    ),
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
            description: "Session ID.",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description: "Prompt text for the turn.",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable acceptance with sessionId and turnId.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
        },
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Turn conflict."),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Send rejected."),
                    ),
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
              "Optional explicit reasoning effort; omit to use the harness default.",
          },
          workspace: {
            kind: "valueOption",
            longOption: "--workspace",
            placeholder: "mode",
            description: "Workspace isolation mode (worktree or inherit).",
          },
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory for the session.",
          },
          prompt: {
            kind: "valueOption",
            longOption: "--prompt",
            shortAlias: "-p",
            placeholder: "text",
            description: "Prompt text for the initial turn.",
          },
          detach: {
            kind: "flag",
            longOption: "--detach",
            description:
              "Return immediately after durable acceptance with sessionId and turnId.",
          },
          requestId: {
            kind: "valueOption",
            longOption: "--request-id",
            placeholder: "id",
            description: "Optional idempotency request identifier.",
          },
          localOnly: {
            kind: "flag",
            longOption: "--local-only",
            description:
              "Keep this session strictly local on the node without uploading to any Hub.",
          },
        },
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  accepted: (payload) => buildAcceptedTurnText(payload),
                  completed: (payload) => buildCompletedTurnText(payload),
                },
                failures: {
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Configuration or idempotency conflict.",
                      ),
                    ),
                  rejected: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Invoke rejected."),
                    ),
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
            description: "Session ID or turn ID.",
          },
          turn: {
            kind: "valueOption",
            longOption: "--turn",
            placeholder: "turnId",
            description: "Optional explicit turn ID to interrupt.",
          },
        },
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Interrupt conflict."),
                    ),
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  requestFailed: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Interrupt request failed.",
                      ),
                    ),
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
        fields: {
          all: {
            kind: "flag",
            longOption: "--all",
            description: "Wait until all specified targets settle (default).",
          },
          any: {
            kind: "flag",
            longOption: "--any",
            description: "Return as soon as any specified target settles.",
          },
          targets: {
            kind: "variadicPositional",
            placeholder: "id...",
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
                  description: "Wait condition satisfied",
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
                  "Wait target session exists but has no turns to wait for",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              unsettled: {
                description:
                  "Wait condition could not be satisfied due to unknown or incomplete targets",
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
          }) => {
            const lines: [string, ...string[]] = [
              `Wait (${payload.mode ?? "all"}): satisfied=${String(payload.satisfied)} turns=${String(payload.turns.length)} pending=${String(payload.pendingTurnIds.length)} unknown=${String(payload.unknownTurnIds.length)} blockedByUnknown=${String(payload.blockedByUnknown ?? false)} timedOut=${String(payload.timedOut ?? false)}`,
            ];
            if (payload.unknownTurnIds.length > 0) {
              lines.push(
                `UnverifiedTargets: ${payload.unknownTurnIds.join(", ")}`,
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
              lines.push(`${turn.turnId} (${turn.sessionId}): ${turn.status}`);
              lines.push(
                ...formatTargetObservationLines({
                  observedTarget: turn.observedTarget,
                  targetDivergence: turn.targetDivergence,
                }),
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  waited: formatWaitLines,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  session: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const lines: [string, ...string[]] = [
                      `Session ${payload.session.sessionId}: summary=${payload.session.summaryStatus} lifecycle=${payload.session.lifecycle} turns=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} sessionSync=${syncSummary}`,
                      `Target: ${payload.session.executionTarget.harness}/${payload.session.executionTarget.model} (${payload.session.effortSelection})`,
                      ...formatTargetObservationLines({
                        observedTarget:
                          payload.latestTurn?.observedTarget ??
                          payload.session.observedTarget,
                        targetDivergence: payload.latestTurn?.targetDivergence,
                      }),
                      ...buildWorkspaceStatusLines(
                        payload.session.workspace,
                        "SessionWorkspace (session)",
                      ),
                    ];
                    if (payload.latestTurn !== undefined) {
                      lines.push(
                        `Latest Turn ${payload.latestTurn.turnId}: ${payload.latestTurn.status}`,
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
                    }
                    return text.lines(lines);
                  },
                  turn: (payload) => {
                    const syncSummary = formatSessionArchiveSyncSummary(
                      payload.session.archiveMode,
                      payload.archiveSync,
                    );
                    const lines: [string, ...string[]] = [
                      `Turn ${payload.turn.turnId} (session ${payload.session.sessionId}): status=${payload.turn.status} turnCount=${String(payload.session.turnCount)} archive=${formatArchiveLabel(payload.session.archiveMode, payload.session.archiveHubUrl)} sessionSync=${syncSummary}`,
                      `Target: ${payload.turn.requestedTarget.harness}/${payload.turn.requestedTarget.model} (${payload.turn.effortSelection})`,
                      ...formatTargetObservationLines({
                        observedTarget: payload.turn.observedTarget,
                        targetDivergence: payload.turn.targetDivergence,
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
                        "ArchiveScopeNote: sessionSync reflects session-wide outbox state; nodeLastContactAt is node-level Hub contact, not per-turn archive proof.",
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
                    if (payload.turn.resultText !== undefined) {
                      lines.push(
                        ...toSafeTextLines(
                          payload.turn.resultText,
                          "(empty result)",
                        ),
                      );
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
          "List active agent sessions for the current repository (or across repositories).",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  sessions: (payload) => {
                    if (payload.items.length === 0) {
                      return text.line("No matching agent sessions.");
                    }
                    const lines = payload.items.map(
                      (s) =>
                        `${s.sessionId}  ${s.summaryStatus}  ${s.executionTarget.harness}/${s.executionTarget.model}  turns=${String(s.turnCount)}  archive=${formatArchiveLabel(s.archiveMode, s.archiveHubUrl)}`,
                    );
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

      ...define.command("logs")({
        kind: "command",
        parent: "star",
        name: "logs",
        description:
          "Read structured milestone summaries for a session or turn, or stream live milestones.",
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
            description:
              "Number of most recent milestones to replay (defaults to 50 unless --after-seq is set).",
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
              "Stream live milestone updates until the target session or turn ends.",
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
                    ? { tail: 50 }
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
              json: execution.structured({
                description: "Alias of structured JSONL stream",
              }),
              text: execution.text({
                description: "Human-readable milestone lines",
                records: {
                  milestone: (event) =>
                    text.line(
                      toSingleSafeLine(
                        `[#${String(event.sequence)}] ${event.observedAt} ${event.kind}: ${event.summary}`,
                        `[#${String(event.sequence)}] ${event.kind}`,
                      ),
                    ),
                  control: (control) =>
                    text.line(
                      toSingleSafeLine(
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}: ${control.reason}`,
                        `[control] ${control.type} lastSeq=${String(control.lastSeq)}`,
                      ),
                    ),
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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

      ...define.command("transcript")({
        kind: "command",
        parent: "star",
        name: "transcript",
        description:
          "Inspect the ordered local transcript index and tool call links for a session or turn.",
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
              "Filter transcript entries and tool calls to a specific turn within the session.",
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
                    "Ordered transcript index entries and tool call links",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  transcript: presentLocalTranscriptText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  entry: presentLocalEntryText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  downloaded: presentLocalAttachmentText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
          "Inspect the sparse per-turn usage ledger for a local session without fabricating missing values.",
        fields: {
          sessionId: {
            kind: "positional",
            placeholder: "sessionId",
            description: "Session ID.",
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
                    "Sparse per-turn usage ledger and linked quota snapshots",
                  exitCode: 0,
                  schema: ledgerOutputSchema,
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
                  "Nested usage ledger inspection from a managed sub-agent is forbidden",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
              requestFailed: {
                description:
                  "Usage ledger lookup failed due to invalid input, unexpected response, or local node error",
                exitCode: 1,
                schema: cliFailurePayloadSchema,
              },
            },
            handler: async ({ input, dependencies, outcome }) => {
              const res = await executeLedgerCommand(dependencies, input);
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  ledger: presentLocalLedgerText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
        fields: {
          session: {
            kind: "valueOption",
            longOption: "--session",
            placeholder: "sessionId",
            description: "Session ID to export.",
          },
          out: {
            kind: "valueOption",
            longOption: "--out",
            placeholder: "dir",
            description:
              "Output directory for transcript.jsonl and attachments.",
          },
          strict: {
            kind: "flag",
            longOption: "--strict",
            description:
              "Fail if any exported record or turn indicates a transcript gap or incomplete outcome.",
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
                  "Export failed strict completeness checks due to a transcript gap or incomplete outcome",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  exported: presentLocalExportText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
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
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Active turn conflict.",
                      ),
                    ),
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  requestFailed: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Close request failed.",
                      ),
                    ),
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
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  closed: buildCloseSuccessText,
                },
                failures: {
                  notFound: (payload) =>
                    text.line(toSingleSafeLine(payload.message, "Not found.")),
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Active turn conflict.",
                      ),
                    ),
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  requestFailed: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "Kill request failed."),
                    ),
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
              });
            },
          });

          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  cleaned: (payload) => {
                    const lines: [string, ...string[]] = [
                      `GC (${payload.nodeId}): evictedWorkers=${String(payload.evictedWorkerCount)} removedWorktrees=${String(payload.removedWorktreePaths.length)} retainedWorktrees=${String(payload.retainedWorktreePaths.length)} preservedGitRefs=${String(payload.preservedGitRefs.length)}`,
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
                    for (const r of payload.preservedGitRefs) {
                      lines.push(`PreservedGitRef: ${r}`);
                    }
                    return text.lines(lines);
                  },
                },
                failures: {
                  conflict: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "GC rejected."),
                    ),
                  managedForbidden: (payload) =>
                    text.line(
                      toSingleSafeLine(
                        payload.message,
                        "Managed recursion forbidden.",
                      ),
                    ),
                  requestFailed: (payload) =>
                    text.line(
                      toSingleSafeLine(payload.message, "GC request failed."),
                    ),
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
        fields: {
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description:
              "Refresh native quota probes before reading snapshots.",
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
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeQuotaCommand(dependencies, input);
              return outcome.data.quota(result);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  quota: (payload) => {
                    const lines: [string, ...string[]] = [
                      `Quota: node=${payload.nodeId} observed=${payload.observedAt} snapshots=${String(payload.snapshots.length)}`,
                    ];
                    for (const snap of payload.snapshots) {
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
                      const errSuffix =
                        errParts.length > 0 ? ` ${errParts.join(" ")}` : "";
                      lines.push(
                        `Harness ${snap.harness}: observed=${snap.observedAt}${errSuffix}`,
                      );
                      for (const win of snap.windows) {
                        const parts: string[] = [
                          `  window=${win.windowKey}`,
                          `scope=${win.scope}`,
                        ];
                        if (win.provider !== undefined) {
                          parts.push(`provider=${win.provider}`);
                        }
                        if (win.pool !== undefined) {
                          parts.push(`pool=${win.pool}`);
                        }
                        if (win.windowDurationMins !== undefined) {
                          parts.push(
                            `durationMins=${String(win.windowDurationMins)}`,
                          );
                        }
                        if (win.usedPercent !== undefined) {
                          parts.push(`used=${String(win.usedPercent)}%`);
                        }
                        if (win.remainingPercent !== undefined) {
                          parts.push(
                            `remaining=${String(win.remainingPercent)}%`,
                          );
                        }
                        if (win.limited !== undefined) {
                          parts.push(`limited=${String(win.limited)}`);
                        }
                        if (win.resetsAt !== undefined) {
                          parts.push(`resetsAt=${win.resetsAt}`);
                        }
                        lines.push(parts.join(" "));
                      }
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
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
          "Read-only node diagnostics covering harnesses, worker pool, timings, storage, and archive sync.",
        fields: {
          cwd: {
            kind: "valueOption",
            longOption: "--cwd",
            placeholder: "dir",
            description: "Working directory used when probing harnesses.",
          },
          refresh: {
            kind: "flag",
            longOption: "--refresh",
            negatedLongOption: "--no-refresh",
            description: "Re-probe local harness binaries during diagnostics.",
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
            failures: {},
            handler: async ({ input, dependencies, outcome }) => {
              const result = await executeDoctorCommand(dependencies, input);
              return outcome.data.report(result);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable structured result",
              }),
              json: execution.structured({
                description: "Alias of structured JSON output",
              }),
              text: execution.text({
                description: "Human-readable English text",
                success: {
                  report: ({ ok, diagnostics }) => {
                    const timings = Object.entries(diagnostics.phaseTimingsMs)
                      .map(([k, v]) => `${k}=${String(v)}ms`)
                      .join(" ");
                    const diskAvail =
                      diagnostics.storage.availableDiskBytes !== undefined
                        ? ` availableDiskBytes=${String(diagnostics.storage.availableDiskBytes)}`
                        : "";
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
                    const lines: [string, ...string[]] = [
                      `Doctor: ok=${String(ok)} node=${diagnostics.nodeId} pid=${String(diagnostics.pid)} tracing=${String(diagnostics.tracingEnabled)}`,
                      `WorkerPool: hits=${String(diagnostics.workerPool.hits)} misses=${String(diagnostics.workerPool.misses)} evictions=${String(diagnostics.workerPool.evictions)} managed=${String(diagnostics.workerPool.managedProcesses.length)}`,
                      `PhaseTimings: ${timings || "none"}`,
                      `Storage: dbBytes=${String(diagnostics.storage.dbBytes)} blobBytes=${String(diagnostics.storage.blobBytes)}${diskAvail} capacityBlocked=${String(diagnostics.storage.capacityBlocked)} gaps=${String(diagnostics.transcriptGapsCount)}`,
                      `Outbox:${outboxHub} pendingCount=${String(diagnostics.outbox.pendingCount)} pendingBytes=${String(diagnostics.outbox.pendingBytes)} ackedCount=${String(diagnostics.outbox.ackedCount)}${outboxSynced}${outboxErr}`,
                    ];
                    for (const hub of diagnostics.outbox.hubs ?? []) {
                      const rolePart =
                        hub.isDefault === true
                          ? " default=true"
                          : " default=false";
                      const factAckPart =
                        hub.lastFactAckAt !== undefined
                          ? ` lastFactAckAt=${hub.lastFactAckAt}`
                          : "";
                      const heartbeatPart =
                        hub.lastHeartbeatAt !== undefined
                          ? ` lastHeartbeatAt=${hub.lastHeartbeatAt}`
                          : "";
                      const hubErrPart =
                        hub.lastSyncError !== undefined
                          ? ` lastSyncError=${toSingleSafeLine(hub.lastSyncError, hub.lastSyncError)}`
                          : "";
                      lines.push(
                        `OutboxHub: url=${hub.hubUrl}${rolePart} auth=${hub.authState} pendingCount=${String(hub.pendingCount)} pendingBytes=${String(hub.pendingBytes)} ackedCount=${String(hub.ackedCount)}${factAckPart}${heartbeatPart}${hubErrPart}`,
                      );
                    }
                    for (const proc of diagnostics.workerPool
                      .managedProcesses) {
                      lines.push(
                        `WorkerProcess: harness=${proc.harness} pid=${String(proc.pid)} activeSessions=${String(proc.activeSessions)}${proc.idleSince !== undefined ? ` idleSince=${proc.idleSince}` : ""}`,
                      );
                    }
                    for (const h of diagnostics.harnesses) {
                      const ver =
                        h.version !== undefined ? ` (${h.version})` : "";
                      const msg =
                        h.message !== undefined
                          ? ` — ${toSingleSafeLine(h.message, h.message)}`
                          : "";
                      lines.push(
                        `Harness ${h.harness}${ver}: ${h.status}${msg}`,
                      );
                    }
                    return text.lines(lines);
                  },
                },
                failures: {},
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
      },

      ...define.command("daemonStatus")({
        kind: "command",
        parent: "daemon",
        name: "status",
        description:
          "Passively inspect the local node daemon status and configuration without starting it.",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
              "Clear the default archive hub so new sessions remain local while existing sessions retain credentials.",
          },
          authOnly: {
            kind: "flag",
            longOption: "--auth-only",
            description:
              "Update credentials for --hub-url without changing the default archive hub.",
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
            fields: [
              "nodeName",
              "hubUrl",
              "tokenStdin",
              "noHub",
              "authOnly",
              "apply",
            ],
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
            all: [{ kind: "present", field: "authOnly" }],
            onMatch: { require: ["hubUrl", "tokenStdin"] },
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "noHub" }],
            onMatch: { forbid: ["hubUrl", "tokenStdin", "authOnly"] },
          },
          {
            kind: "when",
            all: [{ kind: "present", field: "apply" }],
            onMatch: {
              forbid: ["nodeName", "hubUrl", "tokenStdin", "noHub", "authOnly"],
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
                "Node configuration file is corrupt or missing on disk",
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
              json: execution.structured({
                description: "Alias of structured JSON output",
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
    if (isManagedSubagentEnv(runtime.env)) {
      await runtime.write(
        formatManagedSubagentCliFailure({
          command: "star",
          argv: runtime.argv,
        }),
      );
      return 1;
    }
    const contract = createStarCliContract(runtime.identity);
    const normalizedArgs = normalizeCliArgv(runtime.argv.slice(2));
    const invocation = parseCliInvocation(contract, normalizedArgs);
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
    if (error instanceof DaemonRpcError || isStarClientError(error)) {
      const outputMode =
        parsedInvocation?.outputMode ??
        detectCliOutputModeFromArgv(runtime.argv.slice(2));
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
