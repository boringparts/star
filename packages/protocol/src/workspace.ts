import { z } from "zod";

import { isoTimestampSchema, sessionIdSchema } from "./identifiers.ts";

export const workspaceModeSchema = z.enum(["worktree", "inherit"]);
export type WorkspaceMode = z.output<typeof workspaceModeSchema>;

export const worktreeRetentionReasonSchema = z.enum([
  "explicit_keep",
  "shared_in_use",
  "dirty_workspace",
  "git_inspection_failed",
  "ref_preservation_failed",
  "git_remove_failed",
  "active_session",
  "ownership_unverified",
]);
export type WorktreeRetentionReason = z.output<
  typeof worktreeRetentionReasonSchema
>;

export const retainedWorktreeEntrySchema = z.object({
  path: z.string().min(1),
  reason: worktreeRetentionReasonSchema,
  detail: z.string().min(1),
  sessionId: z.string().min(1).optional(),
});
export type RetainedWorktreeEntry = z.output<
  typeof retainedWorktreeEntrySchema
>;

/**
 * Historical evidence captured at the moment a derived Git worktree was
 * reclaimed and deleted. Does not represent live repository state.
 */
export const worktreeReclamationEvidenceSchema = z.object({
  reclaimedAt: isoTimestampSchema,
  commitHash: z.string().min(1),
  preservedGitRef: z.string().min(1),
});
export type WorktreeReclamationEvidence = z.output<
  typeof worktreeReclamationEvidenceSchema
>;

/** Per-worktree historical reclamation record emitted by `gc`. */
export const reclaimedWorktreeEntrySchema =
  worktreeReclamationEvidenceSchema.extend({
    sessionId: z.string().min(1),
    worktreePath: z.string().min(1),
  });
export type ReclaimedWorktreeEntry = z.output<
  typeof reclaimedWorktreeEntrySchema
>;

export const workspaceSchema = z.object({
  mode: workspaceModeSchema,
  requestedCwd: z.string().min(1),
  effectiveCwd: z.string().min(1),
  repoRoot: z.string().min(1).optional(),
  repoRelativeCwd: z.string().optional(),
  worktreePath: z.string().min(1).optional(),
  baseCommit: z.string().min(1).optional(),
  keepWorktree: z.boolean(),
  worktreeRetained: z.boolean(),
  worktreeRetainedFinal: z.boolean().optional(),
  worktreeRetainedReason: worktreeRetentionReasonSchema.optional(),
  worktreeRetainedDetail: z.string().min(1).optional(),
  creatorSessionId: sessionIdSchema.optional(),
  activeUserSessionIds: z.array(sessionIdSchema).readonly().optional(),
  reclamation: worktreeReclamationEvidenceSchema.optional(),
});
export type Workspace = z.output<typeof workspaceSchema>;
