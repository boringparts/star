import { z } from "zod";

export const workspaceModeSchema = z.enum(["worktree", "inherit"]);
export type WorkspaceMode = z.output<typeof workspaceModeSchema>;

export const workspaceDirtyStateSchema = z.object({
  staged: z.boolean(),
  unstaged: z.boolean(),
  untrackedProtected: z.boolean(),
  ignoredOnly: z.boolean(),
});
export type WorkspaceDirtyState = z.output<typeof workspaceDirtyStateSchema>;

export const workspaceSchema = z.object({
  mode: workspaceModeSchema,
  requestedCwd: z.string().min(1),
  effectiveCwd: z.string().min(1),
  repoRoot: z.string().min(1).optional(),
  repoRelativeCwd: z.string().optional(),
  worktreePath: z.string().min(1).optional(),
  baseCommit: z.string().min(1).optional(),
  headCommit: z.string().min(1).optional(),
  dirty: workspaceDirtyStateSchema.optional(),
  keepWorktree: z.boolean(),
  worktreeRetained: z.boolean(),
  preservedGitRef: z.string().min(1).optional(),
});
export type Workspace = z.output<typeof workspaceSchema>;
