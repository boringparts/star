import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  Workspace,
  WorkspaceDirtyState,
  WorkspaceMode,
  WorktreeRetainedReason,
} from "@star/protocol";

import { resolveExistingDirectory } from "../shared/paths.ts";
import { resolveMainRepoRoot } from "./repo-root.ts";

const execFileAsync = promisify(execFile);
const gitTimeoutMs = 10_000;
const gitMaxBuffer = 16 * 1024 * 1024;

async function runGit(
  cwd: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    timeout: gitTimeoutMs,
    maxBuffer: gitMaxBuffer,
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function sanitizeRepoSlug(name: string): string {
  const sanitized = name
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return sanitized.length > 0 ? sanitized : "repo";
}

/**
 * Parses `git status --porcelain=v1 --ignored=matching -z` output into
 * `WorkspaceDirtyState` without shell quoting ambiguities.
 */
export function parsePorcelainStatusZ(output: string): WorkspaceDirtyState {
  const tokens = output.split("\0");
  let staged = false;
  let unstaged = false;
  let untrackedProtected = false;
  let hasIgnored = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry === undefined || entry.length < 3) {
      continue;
    }
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";

    if (x === "!" && y === "!") {
      hasIgnored = true;
      continue;
    }
    if (x === "?" && y === "?") {
      untrackedProtected = true;
      continue;
    }

    if (x !== " " && x !== "?" && x !== "!") {
      staged = true;
    }
    if (y !== " " && y !== "?" && y !== "!") {
      unstaged = true;
    }
    if (x === "R" || x === "C") {
      // Porcelain -z appends an extra NUL-terminated source path for renames/copies.
      i += 1;
    }
  }

  return {
    staged,
    unstaged,
    untrackedProtected,
    ignoredOnly: hasIgnored && !staged && !unstaged && !untrackedProtected,
  };
}

export function isProtectedDirtyState(
  dirty: WorkspaceDirtyState | undefined,
): boolean {
  if (dirty === undefined) {
    return false;
  }
  return dirty.staged || dirty.unstaged || dirty.untrackedProtected;
}

async function resolveHeadCommit(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
    const trimmed = stdout.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

async function resolveRepoRelativeCwd(cwd: string): Promise<string> {
  try {
    const { stdout } = await runGit(cwd, ["rev-parse", "--show-prefix"]);
    const normalized = stdout
      .trim()
      .replace(/\/+$/u, "")
      .split("/")
      .filter((segment) => segment.length > 0);
    return normalized.join(path.sep);
  } catch {
    return "";
  }
}

async function inspectGitDirtyState(cwd: string): Promise<WorkspaceDirtyState> {
  const { stdout } = await runGit(cwd, [
    "status",
    "--porcelain=v1",
    "--ignored=matching",
    "-z",
  ]);
  return parsePorcelainStatusZ(stdout);
}

async function isCommitProtectedByBranch(
  repoRoot: string,
  commitSha: string,
): Promise<boolean> {
  const { stdout } = await runGit(repoRoot, [
    "for-each-ref",
    "--contains",
    commitSha,
    "refs/heads",
  ]);
  return stdout.trim().length > 0;
}

async function createPreservedSessionRef(
  repoRoot: string,
  sessionId: string,
  commitSha: string,
): Promise<
  | { readonly ok: true; readonly refName: string }
  | { readonly ok: false; readonly message: string }
> {
  const refName = `refs/star/sessions/${sessionId}`;
  try {
    await runGit(repoRoot, ["update-ref", refName, commitSha]);
    return { ok: true, refName };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function tryRemoveEmptyParentDir(dirPath: string, stopAt: string): void {
  const resolvedParent = path.resolve(dirPath);
  const resolvedStop = path.resolve(stopAt);
  if (
    resolvedParent === resolvedStop ||
    !resolvedParent.startsWith(`${resolvedStop}${path.sep}`)
  ) {
    return;
  }
  try {
    rmdirSync(resolvedParent);
  } catch {
    // Non-empty or already removed; keep intact.
  }
}

export type PrepareWorkspaceOutcome =
  | { readonly ok: true; readonly workspace: Workspace }
  | {
      readonly ok: false;
      readonly code: "INVALID_CWD" | "NOT_A_GIT_REPOSITORY" | "NO_BASE_COMMIT";
      readonly message: string;
    };

/**
 * Prepares the session filesystem context (`inherit` or external detached
 * `worktree` under `worktreesDir/<repoSlug>-<repoHash8>/<sessionId>`),
 * checking out committed Git contents only.
 */
export async function prepareWorkspace(options: {
  readonly mode: WorkspaceMode;
  readonly requestedCwd: string;
  readonly sessionId: string;
  readonly worktreesDir: string;
}): Promise<PrepareWorkspaceOutcome> {
  const resolvedRequestedCwd = resolveExistingDirectory(options.requestedCwd);
  if (resolvedRequestedCwd === undefined) {
    return {
      ok: false,
      code: "INVALID_CWD",
      message: `Working directory does not exist or is not a directory: ${options.requestedCwd}`,
    };
  }

  const repoRoot = await resolveMainRepoRoot(resolvedRequestedCwd);

  if (options.mode === "inherit") {
    const repoRelativeCwd =
      repoRoot !== undefined
        ? await resolveRepoRelativeCwd(resolvedRequestedCwd)
        : undefined;
    const headCommit =
      repoRoot !== undefined
        ? await resolveHeadCommit(resolvedRequestedCwd)
        : undefined;
    let dirty: WorkspaceDirtyState | undefined;
    if (repoRoot !== undefined) {
      try {
        dirty = await inspectGitDirtyState(resolvedRequestedCwd);
      } catch {
        dirty = undefined;
      }
    }
    return {
      ok: true,
      workspace: {
        mode: "inherit",
        requestedCwd: options.requestedCwd,
        effectiveCwd: resolvedRequestedCwd,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        ...(repoRelativeCwd !== undefined ? { repoRelativeCwd } : {}),
        ...(headCommit !== undefined
          ? { baseCommit: headCommit, headCommit }
          : {}),
        ...(dirty !== undefined ? { dirty } : {}),
        keepWorktree: false,
        worktreeRetained: false,
      },
    };
  }

  if (repoRoot === undefined) {
    return {
      ok: false,
      code: "NOT_A_GIT_REPOSITORY",
      message: `Cannot create isolated worktree outside a Git repository: ${options.requestedCwd}`,
    };
  }

  const baseCommit = await resolveHeadCommit(resolvedRequestedCwd);
  if (baseCommit === undefined) {
    return {
      ok: false,
      code: "NO_BASE_COMMIT",
      message: `Git repository at '${repoRoot}' has no HEAD commit to create a detached worktree from.`,
    };
  }

  const repoRelativeCwd = await resolveRepoRelativeCwd(resolvedRequestedCwd);
  const repoSlug = sanitizeRepoSlug(path.basename(repoRoot));
  const repoHash8 = sha256Hex(repoRoot).slice(0, 8);
  const worktreePath = path.join(
    path.resolve(options.worktreesDir),
    `${repoSlug}-${repoHash8}`,
    options.sessionId,
  );

  await runGit(repoRoot, [
    "worktree",
    "add",
    "--detach",
    "--quiet",
    worktreePath,
    baseCommit,
  ]);

  const effectiveCwd =
    repoRelativeCwd.length > 0
      ? path.join(worktreePath, repoRelativeCwd)
      : worktreePath;

  if (resolveExistingDirectory(effectiveCwd) === undefined) {
    try {
      await runGit(repoRoot, ["worktree", "remove", "--force", worktreePath]);
    } catch {
      // Best-effort cleanup of unusable freshly checked-out worktree.
    }
    return {
      ok: false,
      code: "INVALID_CWD",
      message: `Subdirectory '${repoRelativeCwd}' does not exist in base commit '${baseCommit}'.`,
    };
  }

  const dirty = await inspectGitDirtyState(worktreePath);

  return {
    ok: true,
    workspace: {
      mode: "worktree",
      requestedCwd: options.requestedCwd,
      effectiveCwd,
      repoRoot,
      repoRelativeCwd,
      worktreePath,
      baseCommit,
      headCommit: baseCommit,
      dirty,
      keepWorktree: false,
      worktreeRetained: true,
    },
  };
}

/**
 * Refreshes live `headCommit`, `dirty`, and `worktreeRetained` status for a
 * session workspace without mutating files on disk.
 */
export async function inspectWorkspaceLiveState(workspace: Workspace): Promise<{
  readonly worktreeRetained: boolean;
  readonly headCommit?: string;
  readonly dirty?: WorkspaceDirtyState;
}> {
  if (workspace.mode === "inherit") {
    if (
      workspace.repoRoot === undefined ||
      resolveExistingDirectory(workspace.effectiveCwd) === undefined
    ) {
      return {
        worktreeRetained: false,
        ...(workspace.headCommit !== undefined
          ? { headCommit: workspace.headCommit }
          : {}),
        ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
      };
    }
    const headCommit = await resolveHeadCommit(workspace.effectiveCwd);
    let dirty: WorkspaceDirtyState | undefined;
    try {
      dirty = await inspectGitDirtyState(workspace.effectiveCwd);
    } catch {
      dirty = workspace.dirty;
    }
    return {
      worktreeRetained: false,
      ...(headCommit !== undefined
        ? { headCommit }
        : workspace.headCommit !== undefined
          ? { headCommit: workspace.headCommit }
          : {}),
      ...(dirty !== undefined ? { dirty } : {}),
    };
  }

  if (
    workspace.worktreePath === undefined ||
    resolveExistingDirectory(workspace.worktreePath) === undefined
  ) {
    return {
      worktreeRetained: false,
      ...(workspace.headCommit !== undefined
        ? { headCommit: workspace.headCommit }
        : {}),
      ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
    };
  }

  const headCommit =
    (await resolveHeadCommit(workspace.worktreePath)) ?? workspace.headCommit;
  let dirty: WorkspaceDirtyState | undefined;
  try {
    dirty = await inspectGitDirtyState(workspace.worktreePath);
  } catch {
    dirty = workspace.dirty;
  }

  return {
    worktreeRetained: true,
    ...(headCommit !== undefined ? { headCommit } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
  };
}

export type ReclaimWorktreeResult = {
  readonly worktreeRetained: boolean;
  readonly retainedReason?: WorktreeRetainedReason | undefined;
  readonly removed: boolean;
  readonly headCommit?: string;
  readonly dirty?: WorkspaceDirtyState;
  readonly preservedGitRef?: string;
  readonly refPreserveError?: string;
};

/**
 * Shared worktree preservation and reclamation procedure used by `close`, `kill`,
 * and `gc`. Never touches `inherit` directories, retains worktrees with staged,
 * unstaged, or unignored untracked files or explicit `keepWorktree`, and creates
 * `refs/star/sessions/<sessionId>` before removing a worktree with unbranched commits.
 */
export async function reclaimWorktreeIfSafe(options: {
  readonly sessionId: string;
  readonly workspace: Workspace;
  readonly forceKeepWorktree?: boolean;
  readonly worktreesDir?: string;
}): Promise<ReclaimWorktreeResult> {
  const { workspace } = options;
  if (workspace.mode !== "worktree") {
    const live = await inspectWorkspaceLiveState(workspace);
    return {
      worktreeRetained: false,
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
    };
  }

  const worktreePath = workspace.worktreePath;
  if (worktreePath === undefined || !existsSync(worktreePath)) {
    if (workspace.repoRoot !== undefined && existsSync(workspace.repoRoot)) {
      try {
        await runGit(workspace.repoRoot, ["worktree", "prune"]);
      } catch {
        // Best-effort git admin metadata prune.
      }
    }
    return {
      worktreeRetained: false,
      removed: false,
      ...(workspace.headCommit !== undefined
        ? { headCommit: workspace.headCommit }
        : {}),
      ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
    };
  }

  const live = await inspectWorkspaceLiveState(workspace);
  const keep = Boolean(options.forceKeepWorktree) || workspace.keepWorktree;
  const protectedDirty = isProtectedDirtyState(live.dirty);

  if (keep || protectedDirty) {
    return {
      worktreeRetained: true,
      retainedReason: keep ? "keep_worktree" : "dirty_worktree",
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
    };
  }

  let preservedGitRef = workspace.preservedGitRef;
  if (
    workspace.repoRoot !== undefined &&
    live.headCommit !== undefined &&
    workspace.baseCommit !== undefined &&
    live.headCommit !== workspace.baseCommit
  ) {
    let protectedByBranch = false;
    try {
      protectedByBranch = await isCommitProtectedByBranch(
        workspace.repoRoot,
        live.headCommit,
      );
    } catch {
      protectedByBranch = false;
    }

    if (!protectedByBranch) {
      const refResult = await createPreservedSessionRef(
        workspace.repoRoot,
        options.sessionId,
        live.headCommit,
      );
      if (!refResult.ok) {
        return {
          worktreeRetained: true,
          retainedReason: "git_ref_preserve_failed",
          removed: false,
          headCommit: live.headCommit,
          ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
          ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
          refPreserveError: refResult.message,
        };
      }
      preservedGitRef = refResult.refName;
    }
  }

  if (workspace.repoRoot === undefined) {
    return {
      worktreeRetained: true,
      retainedReason: "missing_repo_root",
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
      ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
    };
  }

  try {
    await runGit(workspace.repoRoot, [
      "worktree",
      "remove",
      "--force",
      worktreePath,
    ]);
  } catch {
    return {
      worktreeRetained: true,
      retainedReason: "git_worktree_remove_failed",
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
      ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
    };
  }

  if (options.worktreesDir !== undefined) {
    tryRemoveEmptyParentDir(path.dirname(worktreePath), options.worktreesDir);
  }

  return {
    worktreeRetained: false,
    removed: true,
    ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
    ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
    ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
  };
}

/**
 * Scans `worktreesDir` for untracked orphan Git worktree directories not owned
 * by any recorded session and safely reclaims only those without protected dirty
 * state, preserving unbranched HEAD commits via `refs/star/sessions/<dirName>`.
 */
export async function reclaimOrphanWorktrees(options: {
  readonly worktreesDir: string;
  readonly isTrackedSession: (sessionId: string) => boolean;
}): Promise<{
  readonly removedPaths: readonly string[];
  readonly retainedPaths: readonly string[];
  readonly preservedGitRefs: readonly string[];
}> {
  const removedPaths: string[] = [];
  const retainedPaths: string[] = [];
  const preservedGitRefs: string[] = [];

  if (!existsSync(options.worktreesDir)) {
    return { removedPaths, retainedPaths, preservedGitRefs };
  }

  for (const repoGroupEntry of readdirSync(options.worktreesDir, {
    withFileTypes: true,
  })) {
    if (!repoGroupEntry.isDirectory()) {
      continue;
    }
    const repoGroupDir = path.join(options.worktreesDir, repoGroupEntry.name);
    for (const sessionEntry of readdirSync(repoGroupDir, {
      withFileTypes: true,
    })) {
      if (!sessionEntry.isDirectory()) {
        continue;
      }
      const sessionId = sessionEntry.name;
      if (options.isTrackedSession(sessionId)) {
        continue;
      }
      const candidatePath = path.join(repoGroupDir, sessionId);
      const repoRoot = await resolveMainRepoRoot(candidatePath);
      if (options.isTrackedSession(sessionId)) {
        continue;
      }
      if (
        repoRoot === undefined ||
        !existsSync(path.join(candidatePath, ".git"))
      ) {
        retainedPaths.push(candidatePath);
        continue;
      }

      const headCommit = await resolveHeadCommit(candidatePath);
      let dirty: WorkspaceDirtyState | undefined;
      try {
        dirty = await inspectGitDirtyState(candidatePath);
      } catch {
        retainedPaths.push(candidatePath);
        continue;
      }

      if (isProtectedDirtyState(dirty)) {
        retainedPaths.push(candidatePath);
        continue;
      }

      if (options.isTrackedSession(sessionId)) {
        continue;
      }

      let preservedGitRef: string | undefined;
      if (headCommit !== undefined) {
        let protectedByBranch = false;
        try {
          protectedByBranch = await isCommitProtectedByBranch(
            repoRoot,
            headCommit,
          );
        } catch {
          protectedByBranch = false;
        }
        if (options.isTrackedSession(sessionId)) {
          continue;
        }
        if (!protectedByBranch) {
          const refRes = await createPreservedSessionRef(
            repoRoot,
            sessionId,
            headCommit,
          );
          if (!refRes.ok) {
            retainedPaths.push(candidatePath);
            continue;
          }
          preservedGitRef = refRes.refName;
        }
      }

      // Re-check live session tracking right before destructive removal.
      if (options.isTrackedSession(sessionId)) {
        continue;
      }

      try {
        await runGit(repoRoot, [
          "worktree",
          "remove",
          "--force",
          candidatePath,
        ]);
        removedPaths.push(candidatePath);
        if (preservedGitRef !== undefined) {
          preservedGitRefs.push(preservedGitRef);
        }
        tryRemoveEmptyParentDir(repoGroupDir, options.worktreesDir);
      } catch {
        retainedPaths.push(candidatePath);
      }
    }
  }

  return { removedPaths, retainedPaths, preservedGitRefs };
}
