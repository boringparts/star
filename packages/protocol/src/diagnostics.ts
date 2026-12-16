import { z } from "zod";

import { harnessHealthSchema } from "./catalog.ts";
import {
  isoTimestampSchema,
  nodeIdSchema,
  sessionIdSchema,
  turnIdSchema,
} from "./identifiers.ts";
import { archiveModeSchema, turnStatusSchema } from "./session.ts";
import { harnessSchema } from "./target.ts";

/** Local IPC protocol version checked during client/daemon `/healthz` handshake. */
export const LOCAL_IPC_PROTOCOL_VERSION = 2 as const;

export const daemonHealthResponseSchema = z.object({
  status: z.literal("ok"),
  protocolVersion: z.number().int(),
  pid: z.number().int().positive(),
  nodeId: nodeIdSchema,
  daemonInstanceId: z.string().min(1),
  stateDirRealpathHash: z.string().min(16),
  shuttingDown: z.boolean().default(false),
  configState: z.enum(["ok", "corrupt"]).default("ok"),
});
export type DaemonHealthResponse = z.output<typeof daemonHealthResponseSchema>;

export const healthzResponseSchema = daemonHealthResponseSchema;
export type HealthzResponse = DaemonHealthResponse;

export const daemonOwnerRecordSchema = z.object({
  pid: z.number().int().positive(),
  nodeId: nodeIdSchema.optional(),
  daemonInstanceId: z.string().min(1),
  ipcEndpoint: z.string().min(1),
  stateDirRealpath: z.string().min(1),
  stateDirRealpathHash: z.string().min(16),
  protocolVersion: z.number().int(),
  startedAt: isoTimestampSchema,
  shuttingDown: z.boolean().default(false),
});
export type DaemonOwnerRecord = z.output<typeof daemonOwnerRecordSchema>;

export const daemonConfigStateSchema = z.enum(["ok", "corrupt", "missing"]);
export type DaemonConfigState = z.output<typeof daemonConfigStateSchema>;

export const effectiveArchiveSourceSchema = z.enum([
  "persisted",
  "ephemeral_env",
  "none",
]);
export type EffectiveArchiveSource = z.output<
  typeof effectiveArchiveSourceSchema
>;

export const daemonConfigSummarySchema = z.object({
  configPath: z.string().min(1),
  configState: daemonConfigStateSchema,
  configError: z.string().optional(),
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  archiveConfigError: z.string().optional(),
  effectiveSource: effectiveArchiveSourceSchema,
  hasPendingConfigChanges: z.boolean().default(false),
});
export type DaemonConfigSummary = z.output<typeof daemonConfigSummarySchema>;

export const daemonStopBlockerReasonSchema = z.enum([
  "running_turn",
  "stopping_turn",
  "current_daemon_unknown_turn",
  "legacy_unknown_may_affect",
  "legacy_unknown_impact_unclear",
]);
export type DaemonStopBlockerReason = z.output<
  typeof daemonStopBlockerReasonSchema
>;

export const daemonStopBlockerSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: turnStatusSchema,
  ownerDaemonInstanceId: z.string().min(1).optional(),
  reason: daemonStopBlockerReasonSchema.optional(),
  detail: z.string().min(1).optional(),
  workerPid: z.number().int().positive().optional(),
  workerPgid: z.number().int().positive().optional(),
});
export type DaemonStopBlocker = z.output<typeof daemonStopBlockerSchema>;

export const ignoredLegacyUnknownTurnSchema = z.object({
  sessionId: sessionIdSchema,
  turnId: turnIdSchema,
  status: z.literal("unknown"),
  ownerDaemonInstanceId: z.string().min(1),
  workerPid: z.number().int().positive(),
  workerPgid: z.number().int().positive().optional(),
});
export type IgnoredLegacyUnknownTurn = z.output<
  typeof ignoredLegacyUnknownTurnSchema
>;

export const daemonStopHttpResponseSchema = z.strictObject({
  stopping: z.literal(true),
  pid: z.number().int().positive(),
  daemonInstanceId: z.string().min(1),
  nodeId: nodeIdSchema,
  ignoredLegacyUnknownTurnIds: z.array(turnIdSchema),
  ignoredLegacyUnknownTurns: z.array(ignoredLegacyUnknownTurnSchema),
});
export type DaemonStopHttpResponse = z.output<
  typeof daemonStopHttpResponseSchema
>;

export const daemonStopResultSchema = z.object({
  stopped: z.literal(true),
  alreadyStopped: z.boolean(),
  pid: z.number().int().positive().optional(),
  daemonInstanceId: z.string().min(1).optional(),
  nodeId: nodeIdSchema.optional(),
  stateDir: z.string().min(1),
  stateDirRealpath: z.string().min(1),
  stateDirRealpathHash: z.string().min(16),
  ipcEndpoint: z.string().min(1),
  ownerSocketPath: z.string().min(1),
  ignoredLegacyUnknownTurnIds: z.array(turnIdSchema),
  ignoredLegacyUnknownTurns: z.array(ignoredLegacyUnknownTurnSchema),
});
export type DaemonStopResult = z.output<typeof daemonStopResultSchema>;

export const daemonRuntimeSummarySchema = z.object({
  startedAt: isoTimestampSchema,
  openSessionsCount: z.number().int().nonnegative(),
  activeTurnsCount: z.number().int().nonnegative(),
  unknownTurnsCount: z.number().int().nonnegative(),
  activeLogSubscribers: z.number().int().nonnegative(),
  managedWorkersCount: z.number().int().nonnegative(),
  stopBlockers: z.array(daemonStopBlockerSchema),
});
export type DaemonRuntimeSummary = z.output<typeof daemonRuntimeSummarySchema>;

export const daemonStatusResultSchema = z.object({
  status: z.enum(["running", "not_running"]),
  running: z.boolean(),
  alreadyRunning: z.boolean().optional(),
  protocolVersion: z.number().int().positive().optional(),
  pid: z.number().int().positive().optional(),
  daemonInstanceId: z.string().min(1).optional(),
  nodeId: nodeIdSchema.optional(),
  shuttingDown: z.boolean().optional(),
  stateDir: z.string().min(1),
  stateDirRealpath: z.string().min(1),
  stateDirRealpathHash: z.string().min(16),
  worktreesDir: z.string().min(1),
  ipcEndpoint: z.string().min(1),
  ownerSocketPath: z.string().min(1),
  config: daemonConfigSummarySchema,
  runtime: daemonRuntimeSummarySchema.optional(),
});
export type DaemonStatusResult = z.output<typeof daemonStatusResultSchema>;

export const hubHealthzResponseSchema = z.object({
  status: z.literal("ok"),
});
export type HubHealthzResponse = z.output<typeof hubHealthzResponseSchema>;

export const managedWorkerProcessSchema = z.object({
  pid: z.number().int().positive(),
  harness: harnessSchema,
  activeSessions: z.number().int().nonnegative(),
  idleSince: isoTimestampSchema.optional(),
});
export type ManagedWorkerProcess = z.output<typeof managedWorkerProcessSchema>;

export const hubOutboxAuthStateSchema = z.enum([
  "ok",
  "missing_token",
  "rejected",
]);
export type HubOutboxAuthState = z.output<typeof hubOutboxAuthStateSchema>;

export const hubOutboxAuthSourceSchema = z.enum([
  "persisted",
  "ephemeral",
  "none",
]);
export type HubOutboxAuthSource = z.output<typeof hubOutboxAuthSourceSchema>;

export const hubOutboxSyncStatusSchema = z.object({
  hubUrl: z.string().min(1),
  isDefault: z.boolean().optional(),
  authState: hubOutboxAuthStateSchema,
  authAvailable: z.boolean().optional(),
  authSource: hubOutboxAuthSourceSchema.optional(),
  pendingCount: z.number().int().nonnegative(),
  pendingBytes: z.number().int().nonnegative(),
  ackedCount: z.number().int().nonnegative(),
  lastFactAckAt: isoTimestampSchema.optional(),
  lastHeartbeatAt: isoTimestampSchema.optional(),
  lastSyncAt: isoTimestampSchema.optional(),
  lastSyncError: z.string().optional(),
});
export type HubOutboxSyncStatus = z.output<typeof hubOutboxSyncStatusSchema>;

export const daemonDiagnosticsSchema = z.object({
  nodeId: nodeIdSchema,
  pid: z.number().int().positive(),
  startedAt: isoTimestampSchema,
  observedAt: isoTimestampSchema,
  observedCwd: z.string().min(1).optional(),
  tracingEnabled: z.boolean(),
  traceEventCount: z.number().int().nonnegative().optional(),
  activeLogSubscribers: z.number().int().nonnegative().optional(),
  workerPool: z.object({
    hits: z.number().int().nonnegative(),
    misses: z.number().int().nonnegative(),
    evictions: z.number().int().nonnegative(),
    managedProcesses: z.array(managedWorkerProcessSchema),
  }),
  phaseTimingsMs: z.record(z.string(), z.number().nonnegative()),
  storage: z.object({
    dbBytes: z.number().int().nonnegative(),
    blobBytes: z.number().int().nonnegative(),
    availableDiskBytes: z.number().int().nonnegative().optional(),
    capacityBlocked: z.boolean(),
  }),
  outbox: z.object({
    configuredHubUrl: z.string().min(1).optional(),
    pendingCount: z.number().int().nonnegative(),
    pendingBytes: z.number().int().nonnegative(),
    ackedCount: z.number().int().nonnegative(),
    lastFactAckAt: isoTimestampSchema.optional(),
    lastHeartbeatAt: isoTimestampSchema.optional(),
    lastSyncAt: isoTimestampSchema.optional(),
    lastSyncError: z.string().optional(),
    hubs: z.array(hubOutboxSyncStatusSchema).optional(),
  }),
  harnesses: z.array(harnessHealthSchema),
  transcriptGapsCount: z.number().int().nonnegative(),
});
export type DaemonDiagnostics = z.output<typeof daemonDiagnosticsSchema>;

export const hubNodeDiagnosticsSnapshotSchema = z.object({
  nodeId: nodeIdSchema,
  lastHeartbeatAt: isoTimestampSchema,
  diagnosticsObservedAt: isoTimestampSchema.optional(),
  catalogObservedAt: isoTimestampSchema.optional(),
  diagnostics: daemonDiagnosticsSchema.optional(),
});
export type HubNodeDiagnosticsSnapshot = z.output<
  typeof hubNodeDiagnosticsSnapshotSchema
>;

export const hubDiagnosticsSchema = z.object({
  observedAt: isoTimestampSchema,
  storage: z.object({
    dbBytes: z.number().int().nonnegative(),
    blobBytes: z.number().int().nonnegative(),
    compressedBlobBytes: z.number().int().nonnegative().optional(),
    attachmentBytes: z.number().int().nonnegative(),
    sessionsCount: z.number().int().nonnegative(),
    turnsCount: z.number().int().nonnegative(),
    transcriptEntriesCount: z.number().int().nonnegative(),
    transcriptGapsCount: z.number().int().nonnegative(),
    usageLedgerCount: z.number().int().nonnegative().optional(),
  }),
  nodes: z.array(hubNodeDiagnosticsSnapshotSchema),
});
export type HubDiagnostics = z.output<typeof hubDiagnosticsSchema>;

export const doctorSnapshotStatusSchema = z.enum([
  "live",
  "cached",
  "persisted_stale",
  "missing_cold_cache",
  "missing_daemon_stopped",
]);
export type DoctorSnapshotStatus = z.output<typeof doctorSnapshotStatusSchema>;

export const doctorOverallStatusSchema = z.enum([
  "ready",
  "degraded",
  "unhealthy",
  "unknown",
]);
export type DoctorOverallStatus = z.output<typeof doctorOverallStatusSchema>;

export const doctorNodeSummarySchema = z.object({
  nodeId: nodeIdSchema.optional(),
  daemonRunning: z.boolean(),
  pid: z.number().int().positive().optional(),
  daemonInstanceId: z.string().min(1).optional(),
  startedAt: isoTimestampSchema.optional(),
  shuttingDown: z.boolean().optional(),
  stateDirRealpath: z.string().min(1),
  worktreesDir: z.string().min(1),
});
export type DoctorNodeSummary = z.output<typeof doctorNodeSummarySchema>;

export const doctorHarnessesSummarySchema = z.object({
  probeTriggered: z.boolean(),
  snapshotAvailable: z.boolean(),
  totalCount: z.number().int().nonnegative(),
  readyCount: z.number().int().nonnegative(),
  unavailableCount: z.number().int().nonnegative(),
  allReady: z.boolean(),
  anyReady: z.boolean(),
  canDispatch: z.boolean(),
  harnesses: z.array(harnessHealthSchema),
});
export type DoctorHarnessesSummary = z.output<
  typeof doctorHarnessesSummarySchema
>;

export const doctorWorktreeOwnershipStatusSchema = z.enum([
  "owned_by_self",
  "unclaimed_empty",
  "upgradeable_self",
  "conflict",
]);
export type DoctorWorktreeOwnershipStatus = z.output<
  typeof doctorWorktreeOwnershipStatusSchema
>;

export const doctorStorageSummarySchema = z.object({
  dbPath: z.string().min(1),
  dbExists: z.boolean(),
  dbBytes: z.number().int().nonnegative(),
  blobBytes: z.number().int().nonnegative(),
  availableDiskBytes: z.number().int().nonnegative().optional(),
  capacityBlocked: z.boolean(),
  worktreesDir: z.string().min(1),
  worktreeOwnershipStatus: doctorWorktreeOwnershipStatusSchema,
  worktreeOwnershipError: z.string().min(1).optional(),
  configPermissionsTooBroad: z.boolean(),
  configPermissionsMode: z.string().min(1).optional(),
  identityPermissionsTooBroad: z.boolean(),
  identityPermissionsMode: z.string().min(1).optional(),
  warnings: z.array(z.string().min(1)),
});
export type DoctorStorageSummary = z.output<typeof doctorStorageSummarySchema>;

export const doctorConfiguredHubEntrySchema = z.object({
  hubUrl: z.string().min(1),
  isDefault: z.boolean(),
  hasIngestToken: z.boolean(),
});
export type DoctorConfiguredHubEntry = z.output<
  typeof doctorConfiguredHubEntrySchema
>;

export const doctorCallerEnvSummarySchema = z.object({
  archiveMode: archiveModeSchema,
  hubUrl: z.string().min(1).optional(),
  hasIngestToken: z.boolean(),
  hasReadToken: z.boolean(),
  ingestTokenFingerprint: z.string().min(1).optional(),
  nodeName: z.string().min(1).optional(),
  configError: z.string().min(1).optional(),
  differsFromEffective: z.boolean(),
  diffReasons: z.array(z.string().min(1)),
});
export type DoctorCallerEnvSummary = z.output<
  typeof doctorCallerEnvSummarySchema
>;

export const doctorPersistedConfigSummarySchema = z.object({
  configPath: z.string().min(1),
  state: daemonConfigStateSchema,
  error: z.string().min(1).optional(),
  archiveMode: archiveModeSchema,
  defaultHubUrl: z.string().min(1).optional(),
  configuredHubUrls: z.array(z.string().min(1)),
  configuredHubs: z.array(doctorConfiguredHubEntrySchema),
  nodeId: nodeIdSchema.optional(),
  digest: z.string().min(1).optional(),
});
export type DoctorPersistedConfigSummary = z.output<
  typeof doctorPersistedConfigSummarySchema
>;

export const doctorEffectiveConfigSummarySchema = z.object({
  source: effectiveArchiveSourceSchema,
  archiveMode: archiveModeSchema,
  archiveHubUrl: z.string().min(1).optional(),
  configuredHubUrls: z.array(z.string().min(1)),
  digest: z.string().min(1).nullable().optional(),
});
export type DoctorEffectiveConfigSummary = z.output<
  typeof doctorEffectiveConfigSummarySchema
>;

export const doctorConfigReportSchema = z.object({
  identityState: daemonConfigStateSchema,
  identityError: z.string().min(1).optional(),
  persisted: doctorPersistedConfigSummarySchema,
  callerEnv: doctorCallerEnvSummarySchema,
  effective: doctorEffectiveConfigSummarySchema,
  hasPendingConfigChanges: z.boolean(),
});
export type DoctorConfigReport = z.output<typeof doctorConfigReportSchema>;

export const doctorArchiveSummarySchema = z.object({
  defaultHubUrl: z.string().min(1).optional(),
  hubs: z.array(hubOutboxSyncStatusSchema),
  scopeNote: z.string().min(1).optional(),
});
export type DoctorArchiveSummary = z.output<typeof doctorArchiveSummarySchema>;
