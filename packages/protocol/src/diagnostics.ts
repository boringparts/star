import { z } from "zod";

import { harnessHealthSchema } from "./catalog.ts";
import { isoTimestampSchema, nodeIdSchema } from "./identifiers.ts";
import { harnessSchema } from "./target.ts";

export const healthzResponseSchema = z.object({
  status: z.literal("ok"),
  pid: z.number().int().positive(),
  nodeId: nodeIdSchema,
});
export type HealthzResponse = z.output<typeof healthzResponseSchema>;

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
