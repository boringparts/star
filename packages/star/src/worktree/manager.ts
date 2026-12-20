import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  ReclaimedWorktreeEntry,
  RetainedWorktreeEntry,
  Workspace,
  WorkspaceMode,
  WorktreeReclamationEvidence,
  WorktreeRetentionReason,
} from "@star/protocol";

import {
  canonicalizePath,
  findManagedWorktreeRoot,
  resolveExistingDirectory,
} from "../shared/paths.ts";
import { type LEGACY_STATE_DIR_UNSUPPORTED } from "../shared/state-generation.ts";
import {
  inspectWorktreesDirOwnership,
  worktreeOwnerMarkerFileName,
  type WorktreeOwnerMarker,
  type WorktreesDirOwnershipContext,
  type WorktreesDirOwnershipInspection,
} from "../shared/worktree-owner.ts";
import { resolveMainRepoRoot } from "./repo-root.ts";

export {
  findManagedWorktreeRoot,
  inspectWorktreesDirOwnership,
  type WorktreeOwnerMarker,
  type WorktreesDirOwnershipContext,
  type WorktreesDirOwnershipInspection,
};

export type EnsureWorktreesDirOwnershipOutcome =
  | {
      readonly ok: true;
      readonly realWorktreesDir: string;
      readonly owner: WorktreeOwnerMarker;
    }
  | {
      readonly ok: false;
      readonly code:
        | "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
        | typeof LEGACY_STATE_DIR_UNSUPPORTED;
      readonly message: string;
    };

function getFsErrorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Verifies that `worktreesDir` exclusively belongs to `ownership.stateDir`,
 * atomically claiming empty or DB-verified directories with `.star-worktree-owner.json`.
 */
export function ensureWorktreesDirOwnership(options: {
  readonly worktreesDir: string;
  readonly ownership: WorktreesDirOwnershipContext;
}): EnsureWorktreesDirOwnershipOutcome {
  let tmpPath: string | undefined;
  let resolvedRoot = canonicalizePath(options.worktreesDir);
  try {
    const inspected = inspectWorktreesDirOwnership(options);
    resolvedRoot = inspected.realWorktreesDir;
    if (inspected.status === "conflict") {
      return {
        ok: false,
        code: inspected.code,
        message: inspected.message,
      };
    }
    if (inspected.status === "owned_by_self") {
      return {
        ok: true,
        realWorktreesDir: inspected.realWorktreesDir,
        owner: inspected.owner,
      };
    }

    mkdirSync(inspected.realWorktreesDir, { recursive: true, mode: 0o700 });
    const ownerPath = path.join(
      inspected.realWorktreesDir,
      worktreeOwnerMarkerFileName,
    );
    const marker: WorktreeOwnerMarker = {
      schemaVersion: 3,
      stateDirRealpathHash: inspected.expectedHash,
      stateDirRealpath: inspected.realStateDir,
      nodeId: options.ownership.nodeId,
      createdAt: new Date().toISOString(),
    };
    tmpPath = path.join(
      inspected.realWorktreesDir,
      `.star-worktree-owner.json.tmp-${String(process.pid)}-${randomUUID()}`,
    );
    writeFileSync(tmpPath, `${JSON.stringify(marker, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    linkSync(tmpPath, ownerPath);
    return {
      ok: true,
      realWorktreesDir: inspected.realWorktreesDir,
      owner: marker,
    };
  } catch (error) {
    if (getFsErrorCode(error) === "EEXIST") {
      const rechecked = inspectWorktreesDirOwnership(options);
      if (rechecked.status === "owned_by_self") {
        return {
          ok: true,
          realWorktreesDir: rechecked.realWorktreesDir,
          owner: rechecked.owner,
        };
      }
      if (rechecked.status === "conflict") {
        return {
          ok: false,
          code: rechecked.code,
          message: rechecked.message,
        };
      }
    }
    return {
      ok: false,
      code: "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
      message: `Failed to verify or claim worktrees root '${resolvedRoot}': ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (tmpPath !== undefined) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Temp file already cleaned up or never created.
      }
    }
  }
}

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

export type WorktreeStatusFlags = {
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untrackedProtected: boolean;
  readonly ignoredOnly: boolean;
};

/**
 * Parses `git status --porcelain=v1 --ignored=matching -z` output into
 * reclamation safety flags without shell quoting ambiguities.
 */
export function parsePorcelainStatusZ(output: string): WorktreeStatusFlags {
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
  dirty: WorktreeStatusFlags | undefined,
): boolean {
  if (dirty === undefined) {
    return false;
  }
  return dirty.staged || dirty.unstaged || dirty.untrackedProtected;
}

async function resolveHeadCommitStrict(cwd: string): Promise<string> {
  const { stdout } = await runGit(cwd, ["rev-parse", "--verify", "HEAD"]);
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    throw new Error(`Empty HEAD revision returned for '${cwd}'.`);
  }
  return trimmed;
}

async function resolveHeadCommit(cwd: string): Promise<string | undefined> {
  try {
    return await resolveHeadCommitStrict(cwd);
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

async function inspectGitDirtyState(cwd: string): Promise<WorktreeStatusFlags> {
  const { stdout } = await runGit(cwd, [
    "status",
    "--porcelain=v1",
    "--ignored=matching",
    "-z",
  ]);
  return parsePorcelainStatusZ(stdout);
}

async function findProtectingBranchRef(
  repoRoot: string,
  commitSha: string,
): Promise<string | undefined> {
  const { stdout } = await runGit(repoRoot, [
    "for-each-ref",
    "--format=%(refname)",
    "--contains",
    commitSha,
    "refs/heads",
  ]);
  const refs = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .toSorted();
  return refs[0];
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
    const { stdout } = await runGit(repoRoot, [
      "rev-parse",
      "--verify",
      refName,
    ]);
    const resolved = stdout.trim();
    if (resolved !== commitSha) {
      return {
        ok: false,
        message: `Preserved ref '${refName}' resolved to '${resolved}' instead of '${commitSha}'.`,
      };
    }
    return { ok: true, refName };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

function tryRemoveEmptyParentDir(dirPath: string, stopAt: string): void {
  const resolvedParent = canonicalizePath(dirPath);
  const resolvedStop = canonicalizePath(stopAt);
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

function formatDirtyRetentionDetail(
  worktreePath: string,
  dirty: WorktreeStatusFlags,
): string {
  const flags: string[] = [];
  if (dirty.staged) flags.push("staged");
  if (dirty.unstaged) flags.push("unstaged");
  if (dirty.untrackedProtected) flags.push("untrackedProtected");
  return `Retained worktree at '${worktreePath}': uncommitted changes present (${flags.join(", ")}); verify manually with \`git -C ${worktreePath} status\` before removing.`;
}

export type LiveWorktreeGitCheck =
  | {
      readonly ok: true;
      readonly repoRoot: string;
      readonly headCommit: string;
      readonly dirty: WorktreeStatusFlags;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

/**
 * Runs on-demand live Git verification inside a derived worktree immediately
 * before reclamation. Never used for routine status or turn snapshots.
 */
export async function inspectWorktreeLiveGit(
  worktreePath: string,
  expectedRepoRoot?: string,
): Promise<LiveWorktreeGitCheck> {
  if (!existsSync(path.join(worktreePath, ".git"))) {
    return {
      ok: false,
      error: `Missing '.git' pointer in worktree '${worktreePath}'.`,
    };
  }
  try {
    const topOut = await runGit(worktreePath, ["rev-parse", "--show-toplevel"]);
    const topLevel = topOut.stdout.trim();
    if (
      topLevel.length === 0 ||
      canonicalizePath(topLevel) !== canonicalizePath(worktreePath)
    ) {
      return {
        ok: false,
        error: `Worktree '${worktreePath}' does not resolve to its own Git top-level ('${topLevel}').`,
      };
    }

    const resolvedRepoRoot = await resolveMainRepoRoot(worktreePath);
    if (resolvedRepoRoot === undefined) {
      return {
        ok: false,
        error: `Unable to resolve main Git repository root for '${worktreePath}'.`,
      };
    }
    if (
      expectedRepoRoot !== undefined &&
      canonicalizePath(resolvedRepoRoot) !== canonicalizePath(expectedRepoRoot)
    ) {
      return {
        ok: false,
        error: `Worktree '${worktreePath}' resolves to repository '${resolvedRepoRoot}' instead of expected '${expectedRepoRoot}'.`,
      };
    }

    const headCommit = await resolveHeadCommitStrict(worktreePath);
    const dirty = await inspectGitDirtyState(worktreePath);
    return {
      ok: true,
      repoRoot: expectedRepoRoot ?? resolvedRepoRoot,
      headCommit,
      dirty,
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function preserveAndRemoveCleanWorktree(options: {
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly headCommit: string;
  readonly worktreesDir?: string;
}): Promise<ReclaimWorktreeResult> {
  let protectingBranchRef: string | undefined;
  try {
    protectingBranchRef = await findProtectingBranchRef(
      options.repoRoot,
      options.headCommit,
    );
  } catch (error) {
    const detail = `Retained worktree at '${options.worktreePath}': failed to verify whether commit '${options.headCommit}' is reachable from a local branch (${error instanceof Error ? error.message : String(error)}); verify manually with \`git -C ${options.worktreePath} status\` and \`git -C ${options.repoRoot} branch --contains ${options.headCommit}\`.`;
    return {
      worktreeRetained: true,
      removed: false,
      retentionReason: "git_inspection_failed",
      retentionDetail: detail,
    };
  }

  let preservedGitRef: string;
  if (protectingBranchRef !== undefined) {
    preservedGitRef = protectingBranchRef;
  } else {
    const refResult = await createPreservedSessionRef(
      options.repoRoot,
      options.sessionId,
      options.headCommit,
    );
    if (!refResult.ok) {
      const detail = `Retained worktree at '${options.worktreePath}': failed to create preservation Git ref 'refs/star/sessions/${options.sessionId}' for commit '${options.headCommit}' (${refResult.message}); verify commit manually with \`git -C ${options.worktreePath} log -1\` before removing.`;
      return {
        worktreeRetained: true,
        removed: false,
        retentionReason: "ref_preservation_failed",
        retentionDetail: detail,
        refPreserveError: refResult.message,
      };
    }
    preservedGitRef = refResult.refName;
  }

  try {
    await runGit(options.repoRoot, [
      "worktree",
      "remove",
      "--force",
      options.worktreePath,
    ]);
  } catch (error) {
    const detail = `Retained worktree at '${options.worktreePath}': git worktree remove failed (${error instanceof Error ? error.message : String(error)}); verify manually with \`git -C ${options.worktreePath} status\` before removing.`;
    return {
      worktreeRetained: true,
      removed: false,
      retentionReason: "git_remove_failed",
      retentionDetail: detail,
    };
  }

  if (options.worktreesDir !== undefined) {
    tryRemoveEmptyParentDir(
      path.dirname(options.worktreePath),
      options.worktreesDir,
    );
  }

  return {
    worktreeRetained: false,
    removed: true,
    reclamation: {
      reclaimedAt: new Date().toISOString(),
      commitHash: options.headCommit,
      preservedGitRef,
    },
  };
}

export type PrepareWorkspaceOutcome =
  | { readonly ok: true; readonly workspace: Workspace }
  | {
      readonly ok: false;
      readonly code:
        | "INVALID_CWD"
        | "NOT_A_GIT_REPOSITORY"
        | "NO_BASE_COMMIT"
        | "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
        | typeof LEGACY_STATE_DIR_UNSUPPORTED;
      readonly message: string;
    };

/**
 * Prepares the session filesystem context (`inherit` or external detached
 * `worktree` under `worktreesDir/<repoSlug>-<repoHash8>/<sessionId>`),
 * recording only the creation baseline `baseCommit` without capturing
 * routine dirty or live HEAD snapshots.
 */
export async function prepareWorkspace(options: {
  readonly mode: WorkspaceMode;
  readonly requestedCwd: string;
  readonly sessionId: string;
  readonly worktreesDir: string;
  readonly ownership?: WorktreesDirOwnershipContext;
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
    const baseCommit =
      repoRoot !== undefined
        ? await resolveHeadCommit(resolvedRequestedCwd)
        : undefined;
    return {
      ok: true,
      workspace: {
        mode: "inherit",
        requestedCwd: options.requestedCwd,
        effectiveCwd: resolvedRequestedCwd,
        ...(repoRoot !== undefined ? { repoRoot } : {}),
        ...(repoRelativeCwd !== undefined ? { repoRelativeCwd } : {}),
        ...(baseCommit !== undefined ? { baseCommit } : {}),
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

  let worktreesBase = path.resolve(options.worktreesDir);
  if (options.ownership !== undefined) {
    const owned = ensureWorktreesDirOwnership({
      worktreesDir: options.worktreesDir,
      ownership: options.ownership,
    });
    if (!owned.ok) {
      return {
        ok: false,
        code: owned.code,
        message: owned.message,
      };
    }
    worktreesBase = owned.realWorktreesDir;
  }

  const repoRelativeCwd = await resolveRepoRelativeCwd(resolvedRequestedCwd);
  const repoSlug = sanitizeRepoSlug(path.basename(repoRoot));
  const repoHash8 = sha256Hex(repoRoot).slice(0, 8);
  const worktreePath = path.join(
    worktreesBase,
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
    const draftWorkspace: Workspace = {
      mode: "worktree",
      requestedCwd: options.requestedCwd,
      effectiveCwd,
      repoRoot,
      repoRelativeCwd,
      worktreePath,
      baseCommit,
      keepWorktree: false,
      worktreeRetained: true,
    };
    const cleanup = await reclaimWorktreeIfSafe({
      sessionId: options.sessionId,
      workspace: draftWorkspace,
      forceKeepWorktree: false,
      worktreesDir: options.worktreesDir,
      ...(options.ownership !== undefined
        ? { ownership: options.ownership }
        : {}),
    });
    const retainedSuffix = cleanup.worktreeRetained
      ? ` ${cleanup.retentionDetail ?? `Retained temporary worktree at '${worktreePath}'.`}`
      : "";
    return {
      ok: false,
      code: "INVALID_CWD",
      message: `Subdirectory '${repoRelativeCwd}' does not exist in base commit '${baseCommit}'.${retainedSuffix}`,
    };
  }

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
      keepWorktree: false,
      worktreeRetained: true,
    },
  };
}

/**
 * Runs a best-effort `git worktree prune` on `repoRoot` when a repository still
 * exists on disk. Never throws or mutates Star database or outbox state.
 */
export async function pruneRepoWorktreesBestEffort(
  repoRoot: string,
): Promise<void> {
  if (!existsSync(repoRoot)) {
    return;
  }
  try {
    await runGit(repoRoot, ["worktree", "prune"]);
  } catch {
    // Best-effort git admin metadata prune.
  }
}

export type ReclaimWorktreeResult = {
  readonly worktreeRetained: boolean;
  readonly removed: boolean;
  readonly reclamation?: WorktreeReclamationEvidence;
  readonly retentionReason?: WorktreeRetentionReason;
  readonly retentionDetail?: string;
  readonly refPreserveError?: string;
};

/**
 * Shared worktree preservation and reclamation procedure used by `close`, `kill`,
 * creation rollback, and `gc`. Never touches `inherit` directories, inspects live
 * Git status only at reclamation time, retains worktrees with staged, unstaged,
 * unignored untracked files, explicit `keepWorktree`, or failed Git checks/ref
 * preservation, records branch protection or creates `refs/star/sessions/<sessionId>`
 * before deleting a clean worktree, and returns historical reclamation evidence.
 */
export async function reclaimWorktreeIfSafe(options: {
  readonly sessionId: string;
  readonly workspace: Workspace;
  readonly forceKeepWorktree?: boolean;
  readonly worktreesDir?: string;
  readonly ownership?: WorktreesDirOwnershipContext;
}): Promise<ReclaimWorktreeResult> {
  const { workspace } = options;
  if (workspace.mode !== "worktree") {
    return {
      worktreeRetained: false,
      removed: false,
    };
  }

  if (options.ownership !== undefined && options.worktreesDir !== undefined) {
    const owned = ensureWorktreesDirOwnership({
      worktreesDir: options.worktreesDir,
      ownership: options.ownership,
    });
    if (!owned.ok) {
      return {
        worktreeRetained: true,
        removed: false,
        retentionReason: "ownership_unverified",
        retentionDetail: owned.message,
        refPreserveError: owned.message,
      };
    }
  }

  const keep = Boolean(options.forceKeepWorktree) || workspace.keepWorktree;
  const worktreePath = workspace.worktreePath;
  if (worktreePath === undefined || !existsSync(worktreePath)) {
    if (workspace.reclamation !== undefined) {
      return {
        worktreeRetained: false,
        removed: false,
        reclamation: workspace.reclamation,
      };
    }
    if (keep) {
      return {
        worktreeRetained: true,
        removed: false,
        retentionReason: "git_inspection_failed",
        retentionDetail:
          worktreePath === undefined
            ? "Retained worktree: missing worktree path before explicit keep could be verified."
            : `Retained worktree at '${worktreePath}': directory is missing before explicit keep could be verified; verify manually.`,
      };
    }
    if (workspace.repoRoot !== undefined) {
      await pruneRepoWorktreesBestEffort(workspace.repoRoot);
    }
    return {
      worktreeRetained: false,
      removed: false,
    };
  }

  const live = await inspectWorktreeLiveGit(worktreePath, workspace.repoRoot);
  if (!live.ok) {
    const detail = `Retained worktree at '${worktreePath}': live Git inspection failed (${live.error}); verify directory contents and run \`git -C ${worktreePath} status\` manually before removing.`;
    return {
      worktreeRetained: true,
      removed: false,
      retentionReason: "git_inspection_failed",
      retentionDetail: detail,
    };
  }

  // Explicit keep still requires ownership and live Git verification above,
  // but intentionally permits uncommitted changes inside the retained directory.
  if (keep) {
    return {
      worktreeRetained: true,
      removed: false,
      retentionReason: "explicit_keep",
      retentionDetail: `Retained worktree at '${worktreePath}': keepWorktree is enabled; verify manually with \`git -C ${worktreePath} status\`.`,
    };
  }

  if (isProtectedDirtyState(live.dirty)) {
    return {
      worktreeRetained: true,
      removed: false,
      retentionReason: "dirty_workspace",
      retentionDetail: formatDirtyRetentionDetail(worktreePath, live.dirty),
    };
  }

  return await preserveAndRemoveCleanWorktree({
    sessionId: options.sessionId,
    worktreePath,
    repoRoot: live.repoRoot,
    headCommit: live.headCommit,
    ...(options.worktreesDir !== undefined
      ? { worktreesDir: options.worktreesDir }
      : {}),
  });
}

/**
 * Scans `worktreesDir` for untracked orphan Git worktree directories not owned
 * by any recorded session and safely reclaims only those without protected dirty
 * state, recording branch protection or creating `refs/star/sessions/<dirName>`.
 */
export async function reclaimOrphanWorktrees(options: {
  readonly worktreesDir: string;
  readonly isTrackedSession: (
    sessionId: string,
    candidatePath: string,
  ) => boolean;
  readonly ownership?: WorktreesDirOwnershipContext;
  readonly withWorktreePathLock?: <T>(
    worktreePath: string,
    fn: () => Promise<T>,
  ) => Promise<T>;
}): Promise<{
  readonly removedPaths: readonly string[];
  readonly retainedPaths: readonly string[];
  readonly retainedWorktrees: readonly RetainedWorktreeEntry[];
  readonly preservedGitRefs: readonly string[];
  readonly reclaimedWorktrees: readonly ReclaimedWorktreeEntry[];
}> {
  const removedPaths: string[] = [];
  const retainedPaths: string[] = [];
  const retainedWorktrees: RetainedWorktreeEntry[] = [];
  const preservedGitRefs: string[] = [];
  const reclaimedWorktrees: ReclaimedWorktreeEntry[] = [];

  let worktreesRoot = options.worktreesDir;
  if (options.ownership !== undefined) {
    const owned = ensureWorktreesDirOwnership({
      worktreesDir: options.worktreesDir,
      ownership: options.ownership,
    });
    if (!owned.ok) {
      return {
        removedPaths,
        retainedPaths,
        retainedWorktrees,
        preservedGitRefs,
        reclaimedWorktrees,
      };
    }
    worktreesRoot = owned.realWorktreesDir;
  }

  if (!existsSync(worktreesRoot)) {
    return {
      removedPaths,
      retainedPaths,
      retainedWorktrees,
      preservedGitRefs,
      reclaimedWorktrees,
    };
  }

  const runUnderLock =
    options.withWorktreePathLock ??
    (async <T>(_path: string, fn: () => Promise<T>) => await fn());

  for (const repoGroupEntry of readdirSync(worktreesRoot, {
    withFileTypes: true,
  })) {
    if (!repoGroupEntry.isDirectory()) {
      continue;
    }
    const repoGroupDir = path.join(worktreesRoot, repoGroupEntry.name);
    for (const sessionEntry of readdirSync(repoGroupDir, {
      withFileTypes: true,
    })) {
      if (!sessionEntry.isDirectory()) {
        continue;
      }
      const sessionId = sessionEntry.name;
      const candidatePath = path.join(repoGroupDir, sessionId);
      if (options.isTrackedSession(sessionId, candidatePath)) {
        continue;
      }

      await runUnderLock(candidatePath, async () => {
        if (
          !existsSync(candidatePath) ||
          options.isTrackedSession(sessionId, candidatePath)
        ) {
          return;
        }

        const liveGit = await inspectWorktreeLiveGit(candidatePath);
        if (options.isTrackedSession(sessionId, candidatePath)) {
          return;
        }
        if (!liveGit.ok) {
          retainedPaths.push(candidatePath);
          retainedWorktrees.push({
            path: candidatePath,
            reason: "git_inspection_failed",
            detail: `Retained worktree at '${candidatePath}': live Git inspection failed (${liveGit.error}); verify directory contents and run \`git -C ${candidatePath} status\` manually before removing.`,
          });
          return;
        }

        if (isProtectedDirtyState(liveGit.dirty)) {
          retainedPaths.push(candidatePath);
          retainedWorktrees.push({
            path: candidatePath,
            reason: "dirty_workspace",
            detail: formatDirtyRetentionDetail(candidatePath, liveGit.dirty),
          });
          return;
        }

        if (options.isTrackedSession(sessionId, candidatePath)) {
          return;
        }

        const reclaimed = await preserveAndRemoveCleanWorktree({
          sessionId,
          worktreePath: candidatePath,
          repoRoot: liveGit.repoRoot,
          headCommit: liveGit.headCommit,
          worktreesDir: worktreesRoot,
        });
        if (reclaimed.removed && reclaimed.reclamation !== undefined) {
          removedPaths.push(candidatePath);
          preservedGitRefs.push(reclaimed.reclamation.preservedGitRef);
          reclaimedWorktrees.push({
            sessionId,
            worktreePath: candidatePath,
            ...reclaimed.reclamation,
          });
          return;
        }
        retainedPaths.push(candidatePath);
        retainedWorktrees.push({
          path: candidatePath,
          reason: reclaimed.retentionReason ?? "git_remove_failed",
          detail:
            reclaimed.retentionDetail ??
            `Retained worktree at '${candidatePath}'.`,
        });
      });
    }
  }

  return {
    removedPaths,
    retainedPaths,
    retainedWorktrees,
    preservedGitRefs,
    reclaimedWorktrees,
  };
}
