import type {
  AgentSession,
  AgentSessionLifecycle,
  AgentSessionSummaryStatus,
  ArchiveMode,
  ArchiveNotice,
  CatalogModel,
  CloseReceipt,
  DaemonConfigState,
  DaemonConfigSummary,
  DaemonDiagnostics,
  DaemonRuntimeSummary,
  DaemonStatusResult,
  DaemonStopBlocker,
  DaemonStopBlockerReason,
  DaemonStopResult,
  DispatchOrigin,
  DoctorCallerEnvSummary,
  DoctorConfigReport,
  DoctorEffectiveConfigSummary,
  DoctorHarnessesSummary,
  DoctorNodeSummary,
  DoctorOverallStatus,
  DoctorPersistedConfigSummary,
  DoctorResponse,
  DoctorSnapshotStatus,
  DoctorStorageSummary,
  DoctorWorktreeOwnershipStatus,
  EffectiveArchiveSource,
  EffortSelection,
  ExecutionTarget,
  GcResponse,
  HarnessHealth,
  HarnessHealthStatus,
  HarnessQuotaState,
  HubOutboxAuthSource,
  HubOutboxAuthState,
  HubOutboxSyncStatus,
  IgnoredLegacyUnknownTurn,
  InterruptResponse,
  KnownHarness,
  LedgerPageResponse,
  MilestoneControlEvent,
  MilestoneControlType,
  MilestoneEvent,
  MilestoneKind,
  ModelsResponse,
  NodeSetupAction,
  NodeSetupResult,
  ObservationGap,
  ObservedTarget,
  QuotaRefreshOutcome,
  QuotaResponse,
  QuotaSnapshot,
  QuotaWindow,
  QuotaWindowScope,
  ReclaimedWorktreeEntry,
  ReplyDeliveryStatus,
  RetainedWorktreeEntry,
  SessionArchiveSyncStatus,
  SessionListResponse,
  SessionStatusResponse,
  TargetDivergence,
  TokenUsage,
  ToolCall,
  ToolCallDetailResponse,
  ToolCallResultSummary,
  ToolCallSection,
  ToolCallSectionState,
  ToolCallStatus,
  ToolsPageResponse,
  TranscriptAttachmentRef,
  TranscriptCompleteness,
  TranscriptEntryIndex,
  TranscriptEntryKind,
  TranscriptEntryRole,
  TranscriptPageResponse,
  TranscriptRecord,
  TranscriptToolCall,
  Turn,
  TurnError,
  TurnErrorCode,
  TurnStatus,
  TurnStatusResponse,
  TurnSummary,
  TurnsPageResponse,
  UsageCost,
  UsageCostSource,
  UsageLedgerEntry,
  WaitResponse,
  Workspace,
  WorkspaceMode,
  WorktreeReclamationEvidence,
  WorktreeRetentionReason,
} from "@star/protocol";

export type {
  AgentSession,
  AgentSessionLifecycle,
  AgentSessionSummaryStatus,
  ArchiveMode,
  ArchiveNotice,
  CatalogModel,
  CloseReceipt,
  DaemonConfigState,
  DaemonConfigSummary,
  DaemonDiagnostics,
  DaemonRuntimeSummary,
  DaemonStatusResult,
  DaemonStopBlocker,
  DaemonStopBlockerReason,
  DaemonStopResult,
  DispatchOrigin,
  DoctorCallerEnvSummary,
  DoctorConfigReport,
  DoctorEffectiveConfigSummary,
  DoctorHarnessesSummary,
  DoctorNodeSummary,
  DoctorOverallStatus,
  DoctorPersistedConfigSummary,
  DoctorResponse,
  DoctorSnapshotStatus,
  DoctorStorageSummary,
  DoctorWorktreeOwnershipStatus,
  EffectiveArchiveSource,
  EffortSelection,
  ExecutionTarget,
  GcResponse,
  HarnessHealth,
  HarnessHealthStatus,
  HarnessQuotaState,
  HubOutboxAuthSource,
  HubOutboxAuthState,
  HubOutboxSyncStatus,
  IgnoredLegacyUnknownTurn,
  InterruptResponse,
  KnownHarness,
  LedgerPageResponse,
  MilestoneControlEvent,
  MilestoneControlType,
  MilestoneEvent,
  MilestoneKind,
  ModelsResponse,
  NodeSetupAction,
  NodeSetupResult,
  ObservationGap,
  ObservedTarget,
  QuotaRefreshOutcome,
  QuotaResponse,
  QuotaSnapshot,
  QuotaWindow,
  QuotaWindowScope,
  ReclaimedWorktreeEntry,
  ReplyDeliveryStatus,
  RetainedWorktreeEntry,
  SessionArchiveSyncStatus,
  SessionListResponse,
  SessionStatusResponse,
  TargetDivergence,
  TokenUsage,
  ToolCall,
  ToolCallDetailResponse,
  ToolCallResultSummary,
  ToolCallSection,
  ToolCallSectionState,
  ToolCallStatus,
  ToolsPageResponse,
  TranscriptAttachmentRef,
  TranscriptCompleteness,
  TranscriptEntryIndex,
  TranscriptEntryKind,
  TranscriptEntryRole,
  TranscriptPageResponse,
  TranscriptRecord,
  TranscriptToolCall,
  Turn,
  TurnError,
  TurnErrorCode,
  TurnStatus,
  TurnStatusResponse,
  TurnSummary,
  TurnsPageResponse,
  UsageCost,
  UsageCostSource,
  UsageLedgerEntry,
  WaitResponse,
  Workspace,
  WorkspaceMode,
  WorktreeReclamationEvidence,
  WorktreeRetentionReason,
};

/** Identifier of an agent session (`ses_*`). */
export type SessionId = string;
/** Identifier of a dispatched turn (`trn_*`). */
export type TurnId = string;
/** Identifier of a transcript entry (`ent_*` / `gap_*`). */
export type EntryId = string;
/** Alias for a transcript entry identifier. */
export type TranscriptItemId = EntryId;
/** Identifier of an attachment (`att_*`). */
export type AttachmentId = string;
/** Identifier of a tool call. */
export type ToolCallId = string;
/** Identifier of a usage ledger row (`ldg_*`). */
export type LedgerId = string;
/** Identifier of a quota snapshot (`qta_*`). */
export type SnapshotId = string;
/** Derived session summary status (`created`, `idle`, `closed`, `aborted`, etc.). */
export type SessionStatus = AgentSessionSummaryStatus;
/** Target harness identifier. */
export type HarnessId = KnownHarness | (string & {});

/** Configuration options for creating a local `StarClient`. */
export type StarClientOptions = {
  /** Override environment variables (defaults to reading `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Explicit state directory override (takes precedence over `env.STAR_STATE_DIR`). */
  readonly stateDir?: string;
  /** Explicit worktrees root override (takes precedence over `env.STAR_WORKTREES_DIR`). */
  readonly worktreesDir?: string;
  /** Explicit local IPC endpoint override (takes precedence over `env.STAR_SOCKET_PATH`). */
  readonly socketPath?: string;
  /** Default caller working directory for repository filtering (defaults to `process.cwd()`). */
  readonly cwd?: string;
};

/** Per-call options shared across `StarClient` operations. */
export type RequestCallOptions = {
  readonly signal?: AbortSignal;
};

/** Per-call options for combined dispatch-and-wait operations (`sendTurnAndWait`, `invokeAndWait`). */
export type DispatchAndWaitCallOptions = RequestCallOptions & {
  /** Optional second-stage signal to cancel waiting for interrupt settlement when `interruptOnAbort` is `true`. */
  readonly settleSignal?: AbortSignal;
};

/** Filter and pagination inputs for listing local agent sessions. */
export type ListSessionsInput = {
  /** Working directory used to match the main repository (incompatible with `allRepos: true`). */
  readonly cwd?: string;
  /** List sessions across all repositories instead of scoping to `cwd`. */
  readonly allRepos?: boolean;
  /** Include closed and aborted sessions (automatically enabled when `status` is `"closed"` or `"aborted"`). */
  readonly includeClosed?: boolean;
  /** Filter by derived session summary status (`created`, `idle`, `closed`, `aborted`, etc.). */
  readonly status?: SessionStatus;
  /** Filter by requested target harness identifier. */
  readonly harness?: HarnessId;
  /** Maximum number of sessions per page (`1..1000`, defaults to `50`). */
  readonly limit?: number;
  /** Opaque `nextCursor` string returned by a previous `listSessions` call. */
  readonly cursor?: string;
};

/** Paginated list of local agent session summaries. */
export type ListSessionsResponse = SessionListResponse;

/** Filter and pagination inputs for listing turn summaries within a session. */
export type ListTurnsInput = {
  /** Target session identifier (`ses_*`). */
  readonly sessionId: SessionId;
  /** Maximum number of turn summaries per page (`1..1000`, defaults to `50`). */
  readonly limit?: number;
  /** Opaque `nextCursor` string returned by a previous `listTurns` call. */
  readonly cursor?: string;
};

/** Input for querying a session's current summary and latest turn status. */
export type GetSessionStatusInput = {
  readonly sessionId: SessionId;
};

/** Input for querying a specific turn's status and historical result. */
export type GetTurnStatusInput = {
  readonly turnId: TurnId;
};

/** Input for looking up status by either a session ID or turn ID. */
export type GetStatusInput = {
  readonly id: string;
};

/** Discriminated union returned by `StarClient.getStatus`. */
export type StatusResult = SessionStatusResponse | TurnStatusResponse;

/** Input for listing transcript entry index items scoped to a session or turn with opaque cursor pagination. */
export type ListTranscriptInput = {
  readonly id?: string | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly turnId?: TurnId | undefined;
  /** Maximum number of transcript entries per page (`1..1000`, defaults to `50`). */
  readonly limit?: number | undefined;
  /** Opaque `nextCursor` string returned by a previous `listTranscript` call. */
  readonly cursor?: string | undefined;
};

/** Input for listing tool calls scoped to a session or turn with opaque cursor pagination. */
export type ListToolCallsInput = {
  readonly id?: string | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly turnId?: TurnId | undefined;
  /** Maximum number of tool calls per page (`1..1000`, defaults to `50`). */
  readonly limit?: number | undefined;
  /** Opaque `nextCursor` string returned by a previous `listToolCalls` call. */
  readonly cursor?: string | undefined;
};

/** Input for inspecting a single tool call within a session or turn scope. */
export type GetToolCallInput = {
  readonly id?: string | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly turnId?: TurnId | undefined;
  /** Session-scoped native tool call identifier (may contain `/`, `:`, or `..`). */
  readonly toolCallId: ToolCallId;
};

/** Input for querying a single full transcript entry record. */
export type GetTranscriptEntryInput = {
  readonly entryId: TranscriptItemId;
  readonly sessionId?: SessionId;
};

/** Full transcript entry record including contentText, nativePayload, and extensions. */
export type TranscriptEntryDetailResponse = TranscriptRecord;

/** Input for fetching an inline attachment either into memory or atomically to a file. */
export type GetAttachmentInput = {
  readonly attachmentId: AttachmentId;
  readonly sessionId?: SessionId;
  readonly outputPath?: string;
};

/** In-memory attachment delivery result containing verified `Uint8Array` bytes. */
export type GetAttachmentBytesResult = {
  readonly attachmentId: AttachmentId;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mediaType?: string;
  readonly originalName?: string;
  readonly bytes: Uint8Array;
};

/** File-system attachment delivery result after atomic rename and checksum verification. */
export type GetAttachmentFileResult = {
  readonly attachmentId: AttachmentId;
  readonly byteLength: number;
  readonly sha256: string;
  readonly mediaType?: string;
  readonly originalName?: string;
  readonly outputPath: string;
};

/** Result returned by `StarClient.getAttachment`. */
export type AttachmentDeliveryResult =
  | GetAttachmentBytesResult
  | GetAttachmentFileResult;

/** Input for listing sparse usage ledger entries and linked quota snapshots for a session or turn. */
export type ListLedgerInput = {
  readonly id?: string | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly turnId?: TurnId | undefined;
  /** Maximum number of usage ledger entries per page (`1..1000`, defaults to `50`). */
  readonly limit?: number | undefined;
  /** Opaque `nextCursor` string returned by a previous `listLedger` call. */
  readonly cursor?: string | undefined;
};

/** Input for atomically exporting a local session as a portable offline bundle. */
export type ExportSessionInput = {
  readonly sessionId: SessionId;
  readonly outputDir: string;
  readonly strict?: boolean | undefined;
};

/** Summary returned by `StarClient.exportSession` after verified atomic delivery. */
export type ExportSessionResult = {
  readonly sessionId: SessionId;
  readonly outDir: string;
  readonly transcriptPath: string;
  readonly recordsCount: number;
  readonly gapsCount: number;
  readonly complete: boolean;
  readonly inlineAttachmentsDownloaded: number;
  readonly externalReferencesCount: number;
  readonly totalAttachmentBytes: number;
  readonly attachmentPaths: readonly string[];
};

/** Input for creating an unstarted agent session with an explicit target and workspace. */
export type CreateSessionInput = {
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort?: string;
  readonly workspace: WorkspaceMode;
  readonly cwd?: string;
  /** Explicitly authorize this new session to perform nested Star dispatches (defaults to `false`). */
  readonly allowNestedDispatch?: boolean;
  readonly requestId?: string;
};

/** Receipt returned immediately after durable session creation or idempotent replay. */
export type CreateSessionResult = {
  readonly session: AgentSession;
  readonly reused: boolean;
  readonly archiveNotice?: ArchiveNotice;
};

/** Input for dispatching a prompt turn to an existing open agent session. */
export type SendTurnInput = {
  readonly sessionId: SessionId;
  readonly prompt: string;
  readonly requestId?: string;
};

/** Receipt returned immediately after durable turn acceptance or idempotent replay. */
export type SendTurnResult = {
  readonly session: AgentSession;
  readonly turn: Turn;
  readonly reused: boolean;
};

/** Input for dispatching a prompt turn and waiting for its completion or cancellation. */
export type SendTurnAndWaitInput = SendTurnInput & {
  /** Overall budget in milliseconds after acceptance, including the session refresh. Expiry never interrupts the turn. */
  readonly timeoutMs?: number;
  readonly pollSliceMs?: number;
  /**
   * When `true` and the turn was newly accepted (`reused === false`), aborting
   * `options.signal` during wait requests interruption of that exact turn.
   * Defaults to `false` (abort only stops the local wait).
   */
  readonly interruptOnAbort?: boolean;
};

/** Combined receipt, latest available session summary, and wait outcome from `StarClient.sendTurnAndWait`. */
export type SendTurnAndWaitResult = {
  readonly session: AgentSession;
  readonly turn: Turn;
  readonly reused: boolean;
  readonly wait: WaitResponse;
};

/** Input for creating a session and dispatching its first turn. */
export type InvokeInput = {
  readonly harness: HarnessId;
  readonly model: string;
  readonly effort?: string;
  readonly workspace: WorkspaceMode;
  readonly cwd?: string;
  readonly prompt: string;
  /** Explicitly authorize this new session to perform nested Star dispatches (defaults to `false`). */
  readonly allowNestedDispatch?: boolean;
  readonly requestId?: string;
};

/** Receipt returned immediately after atomic session and first-turn acceptance or idempotent replay. */
export type InvokeResult = {
  readonly session: AgentSession;
  readonly turn: Turn;
  readonly reused: boolean;
  readonly archiveNotice?: ArchiveNotice;
};

/** Input for creating a session, dispatching its first turn, and waiting for settlement. */
export type InvokeAndWaitInput = InvokeInput & {
  /** Overall budget in milliseconds after acceptance, including the session refresh. Expiry never interrupts the turn. */
  readonly timeoutMs?: number;
  readonly pollSliceMs?: number;
  /**
   * When `true` and the turn was newly accepted (`reused === false`), aborting
   * `options.signal` during wait requests interruption of that exact turn.
   * Defaults to `false` (abort only stops the local wait).
   */
  readonly interruptOnAbort?: boolean;
};

/** Combined receipt, latest available session summary, and wait outcome from `StarClient.invokeAndWait`. */
export type InvokeAndWaitResult = {
  readonly session: AgentSession;
  readonly turn: Turn;
  readonly reused: boolean;
  readonly wait: WaitResponse;
  readonly archiveNotice?: ArchiveNotice;
};

/** Target scope for `StarClient.subscribeMilestones`. */
export type SubscribeMilestonesTarget =
  | {
      readonly sessionId: SessionId;
      readonly turnId?: TurnId;
      readonly id?: undefined;
    }
  | {
      readonly sessionId?: undefined;
      readonly turnId: TurnId;
      readonly id?: undefined;
    }
  | {
      readonly id: string;
      readonly sessionId?: undefined;
      readonly turnId?: undefined;
    };

/** Input for reading or following ordered milestones for a session or turn. */
export type SubscribeMilestonesInput = SubscribeMilestonesTarget & {
  readonly tail?: number;
  readonly afterSeq?: number;
  readonly follow?: boolean;
};

/** Frame yielded by `StarClient.subscribeMilestones`. */
export type MilestoneStreamFrame =
  | {
      readonly kind: "milestone";
      readonly event: MilestoneEvent;
    }
  | {
      readonly kind: "control";
      readonly control: MilestoneControlEvent;
    };

/**
 * Input for interrupting an active or stopping turn.
 *
 * Supply either `id` (resolved as a session or turn ID), `sessionId`,
 * `turnId`, or `sessionId`/`id` paired with `turnId` for kernel-verified
 * ownership (`turn.sessionId === sessionId`).
 */
export type InterruptInput = {
  readonly id?: string | undefined;
  readonly sessionId?: SessionId | undefined;
  readonly turnId?: TurnId | undefined;
};

/** Input for closing an agent session and optionally forcing worker stop or preserving its worktree. */
export type CloseSessionInput = {
  readonly sessionId: SessionId;
  readonly force?: boolean | undefined;
  readonly keepWorktree?: boolean | undefined;
};

/** Receipt returned by `StarClient.closeSession`. */
export type CloseSessionResponse = CloseReceipt;

/** Input for reclaiming idle worker processes and obsolete worktrees. */
export type GcInput = {
  /** Override minimum idle age in milliseconds before evicting idle workers (defaults to daemon setting). */
  readonly idleMs?: number | undefined;
};

/** Input for non-interactively configuring node settings or applying manual disk edits. */
export type NodeSetupInput = {
  /** Pre-sets `nodeId` before node initialization (refused if already initialized with a different `nodeId`). */
  readonly nodeName?: string | undefined;
  /** Archive Hub URL (must pair with `ingestToken`; incompatible with `noHub` or `applyOnly`). */
  readonly hubUrl?: string | undefined;
  /** Ingest bearer token for `hubUrl` (must pair with `hubUrl`; never persisted from process env). */
  readonly ingestToken?: string | undefined;
  /** Pauses node reporting so new sessions stay `local_only` while queued outbox entries remain retained until resumed. */
  readonly noHub?: boolean | undefined;
  /** Validates existing `${stateDir}/config.json` on disk and hot-applies it if the daemon is running. */
  readonly applyOnly?: boolean | undefined;
};

/** Input for waiting until all or any pinned session/turn targets reach a terminal state. */
export type WaitForTurnsInput = {
  /** One or more turn IDs (`trn_*`) or session IDs (`ses_*`, pinned to latest turn on acceptance). */
  // oxlint-disable-next-line typescript/no-duplicate-type-constituents -- Keep both SessionId and TurnId explicit in the public input contract.
  readonly ids: readonly (SessionId | TurnId)[];
  /** Completion rule across targets (`"all"` waits for all targets; `"any"` returns when any settles). */
  readonly mode?: "all" | "any";
  /**
   * Overall deadline in milliseconds, including connection and response reads.
   * A timeout returns the last complete snapshot. If none arrived, the turn
   * and ID arrays are empty and no session-to-turn mapping is known.
   */
  readonly timeoutMs?: number;
  /** Optional per-request long-poll slice duration in milliseconds (defaults to `30_000`, capped at `300_000`). */
  readonly pollSliceMs?: number;
};

/** Input for discovering harnesses and models scoped to a working directory. */
export type ListModelsInput = {
  /** Working directory for catalog observation (defaults to client cwd). */
  readonly cwd?: string | undefined;
  /** Bypass cached directory catalog and force live harness probing. */
  readonly refresh?: boolean | undefined;
  /** Optional harness identifier; scopes probing and returned catalog strictly to that harness. */
  readonly harness?: HarnessId | undefined;
};

/** Input for inspecting node diagnostics passively or with live harness probing. */
export type DoctorInput = {
  /** Working directory for harness diagnostics (defaults to client cwd). */
  readonly cwd?: string | undefined;
  /** Re-probe harnesses (`true`, default) or passively read cached/persisted state (`false`). */
  readonly refresh?: boolean | undefined;
};

/** Input for reading cached or refreshed quota snapshots and harness refresh state. */
export type GetQuotaInput = {
  /** Refresh live quota probes before returning snapshots (`false` by default). */
  readonly refresh?: boolean | undefined;
  /** Optional harness identifier to filter snapshots and refresh state. */
  readonly harness?: KnownHarness | (string & {}) | undefined;
};

/**
 * Typed Node.js client for interacting with the local `star` node daemon
 * over IPC without spawning a shell or bypassing daemon rules.
 */
export interface StarClient {
  /** Discovers native models and harness health observed for a working directory. */
  listModels(
    input?: ListModelsInput,
    options?: RequestCallOptions,
  ): Promise<ModelsResponse>;

  /** Inspects node diagnostics (`refresh: false` stays strictly passive and never starts a stopped daemon). */
  doctor(
    input?: DoctorInput,
    options?: RequestCallOptions,
  ): Promise<DoctorResponse>;

  /** Reads cached or refreshed per-harness quota snapshots and refresh states. */
  getQuota(
    input?: GetQuotaInput,
    options?: RequestCallOptions,
  ): Promise<QuotaResponse>;

  /** Lists local agent sessions with repository/harness/summary-status filters and keyset cursor pagination (default limit 50, max 1000). */
  listSessions(
    input?: ListSessionsInput,
    options?: RequestCallOptions,
  ): Promise<ListSessionsResponse>;

  /** Lists paginated turn summaries for a session in ascending `turnSeq` order (default limit 50, max 1000). */
  listTurns(
    input: ListTurnsInput,
    options?: RequestCallOptions,
  ): Promise<TurnsPageResponse>;

  getSessionStatus(
    input: GetSessionStatusInput,
    options?: RequestCallOptions,
  ): Promise<SessionStatusResponse>;

  getTurnStatus(
    input: GetTurnStatusInput,
    options?: RequestCallOptions,
  ): Promise<TurnStatusResponse>;

  getStatus(
    input: GetStatusInput,
    options?: RequestCallOptions,
  ): Promise<StatusResult>;

  /** Passively inspects daemon status, node identity, and effective config without starting a daemon. */
  getDaemonStatus(options?: RequestCallOptions): Promise<DaemonStatusResult>;

  /** Starts the local node daemon (or returns the active compatible daemon identity). */
  startDaemon(options?: RequestCallOptions): Promise<DaemonStatusResult>;

  /** Safely stops the local node daemon (or passively confirms it is already stopped) without force-killing active turns. */
  stopDaemon(options?: RequestCallOptions): Promise<DaemonStopResult>;

  /** Safely stops and restarts the local node daemon, pre-validating on-disk configuration before stopping a running daemon. */
  restartDaemon(options?: RequestCallOptions): Promise<DaemonStatusResult>;

  /** Non-interactively validates, persists, and live-applies node configuration without starting the daemon. */
  configureNode(
    input: NodeSetupInput,
    options?: RequestCallOptions,
  ): Promise<NodeSetupResult>;

  interrupt(
    input: InterruptInput,
    options?: RequestCallOptions,
  ): Promise<InterruptResponse>;

  closeSession(
    input: CloseSessionInput,
    options?: RequestCallOptions,
  ): Promise<CloseSessionResponse>;

  gc(input?: GcInput, options?: RequestCallOptions): Promise<GcResponse>;

  /** Lists tool calls for a session or turn with keyset pagination (default limit 50, max 1000). */
  listToolCalls(
    input: ListToolCallsInput,
    options?: RequestCallOptions,
  ): Promise<ToolsPageResponse>;

  /** Inspects one tool call within a session or turn scope, strictly verifying ownership and evidence. */
  getToolCall(
    input: GetToolCallInput,
    options?: RequestCallOptions,
  ): Promise<ToolCallDetailResponse>;

  /** Lists transcript entry index items for a session or turn with keyset pagination (default limit 50, max 1000). */
  listTranscript(
    input: ListTranscriptInput,
    options?: RequestCallOptions,
  ): Promise<TranscriptPageResponse>;

  getTranscriptEntry(
    input: GetTranscriptEntryInput,
    options?: RequestCallOptions,
  ): Promise<TranscriptEntryDetailResponse>;

  getAttachment(
    input: GetAttachmentInput & { readonly outputPath: string },
    options?: RequestCallOptions,
  ): Promise<GetAttachmentFileResult>;
  getAttachment(
    input: GetAttachmentInput & { readonly outputPath?: undefined },
    options?: RequestCallOptions,
  ): Promise<GetAttachmentBytesResult>;
  getAttachment(
    input: GetAttachmentInput,
    options?: RequestCallOptions,
  ): Promise<AttachmentDeliveryResult>;

  /** Lists sparse usage ledger entries and per-page linked quota snapshots for a session or turn with keyset pagination (default limit 50, max 1000). */
  listLedger(
    input: ListLedgerInput,
    options?: RequestCallOptions,
  ): Promise<LedgerPageResponse>;

  /**
   * Exports a local session as an offline bundle to `input.outputDir`.
   * Rejects destinations already containing `transcript.jsonl` or `attachments`
   * with `StarClientError` (`category: "state_conflict"`,
   * `code: "EXPORT_DESTINATION_EXISTS"`) without overwriting existing items.
   */
  exportSession(
    input: ExportSessionInput,
    options?: RequestCallOptions,
  ): Promise<ExportSessionResult>;

  createSession(
    input: CreateSessionInput,
    options?: RequestCallOptions,
  ): Promise<CreateSessionResult>;

  sendTurn(
    input: SendTurnInput,
    options?: RequestCallOptions,
  ): Promise<SendTurnResult>;

  sendTurnAndWait(
    input: SendTurnAndWaitInput,
    options?: DispatchAndWaitCallOptions,
  ): Promise<SendTurnAndWaitResult>;

  invoke(
    input: InvokeInput,
    options?: RequestCallOptions,
  ): Promise<InvokeResult>;

  invokeAndWait(
    input: InvokeAndWaitInput,
    options?: DispatchAndWaitCallOptions,
  ): Promise<InvokeAndWaitResult>;

  waitForTurns(
    input: WaitForTurnsInput,
    options?: RequestCallOptions,
  ): Promise<WaitResponse>;

  subscribeMilestones(
    input: SubscribeMilestonesInput,
    options?: RequestCallOptions,
  ): AsyncIterable<MilestoneStreamFrame>;
}
