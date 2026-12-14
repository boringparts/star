import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  RetainedWorktreeEntry,
  Workspace,
  WorkspaceDirtyState,
  WorkspaceMode,
  WorktreeRetentionReason,
} from "@star/protocol";
import { z } from "zod";

import {
  canonicalizePath,
  findManagedWorktreeRoot,
  resolveExistingDirectory,
} from "../shared/paths.ts";
import { resolveMainRepoRoot } from "./repo-root.ts";

export { findManagedWorktreeRoot };

const worktreeOwnerMarkerFileName = ".star-worktree-owner.json";

const worktreeOwnerFileSchema = z.object({
  schemaVersion: z.literal(1),
  stateDirRealpathHash: z.string().min(16),
  stateDirRealpath: z.string().min(1),
  nodeId: z.string().min(1),
  createdAt: z.string().min(1),
});

export type WorktreeOwnerMarker = z.output<typeof worktreeOwnerFileSchema>;

export type WorktreesDirOwnershipContext = {
  readonly stateDir: string;
  readonly nodeId: string;
  readonly isKnownSessionWorktreePath?: (candidatePath: string) => boolean;
};

export type WorktreesDirOwnershipInspection =
  | {
      readonly status: "owned_by_self";
      readonly realWorktreesDir: string;
      readonly realStateDir: string;
      readonly expectedHash: string;
      readonly owner: WorktreeOwnerMarker;
    }
  | {
      readonly status: "unclaimed_empty" | "upgradeable_self";
      readonly realWorktreesDir: string;
      readonly realStateDir: string;
      readonly expectedHash: string;
    }
  | {
      readonly status: "conflict";
      readonly realWorktreesDir: string;
      readonly realStateDir: string;
      readonly expectedHash: string;
      readonly code: "WORKTREES_DIR_OWNED_BY_OTHER_NODE";
      readonly message: string;
      readonly owner?: WorktreeOwnerMarker;
    };

export type EnsureWorktreesDirOwnershipOutcome =
  | {
      readonly ok: true;
      readonly realWorktreesDir: string;
      readonly owner: WorktreeOwnerMarker;
    }
  | {
      readonly ok: false;
      readonly code: "WORKTREES_DIR_OWNED_BY_OTHER_NODE";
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

function ownershipConflict(options: {
  readonly realWorktreesDir: string;
  readonly realStateDir: string;
  readonly expectedHash: string;
  readonly message: string;
  readonly owner?: WorktreeOwnerMarker;
}): WorktreesDirOwnershipInspection {
  return {
    status: "conflict",
    realWorktreesDir: options.realWorktreesDir,
    realStateDir: options.realStateDir,
    expectedHash: options.expectedHash,
    code: "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
    message: options.message,
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
  };
}

/**
 * Inspects ownership of `worktreesDir` without modifying files on disk.
 * Resolves symlink aliases on both `worktreesDir` and `stateDir` before
 * validating `.star-worktree-owner.json` or verifying legacy upgrades.
 */
export function inspectWorktreesDirOwnership(options: {
  readonly worktreesDir: string;
  readonly ownership: WorktreesDirOwnershipContext;
}): WorktreesDirOwnershipInspection {
  const realWorktreesDir = canonicalizePath(options.worktreesDir);
  const realStateDir = canonicalizePath(options.ownership.stateDir);
  const expectedHash = sha256Hex(realStateDir);
  const conflict = (message: string, owner?: WorktreeOwnerMarker) =>
    ownershipConflict({
      realWorktreesDir,
      realStateDir,
      expectedHash,
      message,
      ...(owner !== undefined ? { owner } : {}),
    });

  try {
    lstatSync(realWorktreesDir);
  } catch (error) {
    if (getFsErrorCode(error) === "ENOENT") {
      return {
        status: "unclaimed_empty",
        realWorktreesDir,
        realStateDir,
        expectedHash,
      };
    }
    return conflict(
      `Worktrees root '${realWorktreesDir}' cannot be accessed (${error instanceof Error ? error.message : String(error)}); refusing to modify or clean up.`,
    );
  }

  let dirStat;
  try {
    dirStat = statSync(realWorktreesDir);
  } catch (error) {
    return conflict(
      `Worktrees root '${realWorktreesDir}' cannot be accessed (${error instanceof Error ? error.message : String(error)}); refusing to modify or clean up.`,
    );
  }

  if (!dirStat.isDirectory()) {
    return conflict(
      `Worktrees root '${realWorktreesDir}' exists and is not a directory.`,
    );
  }

  const ownerPath = path.join(realWorktreesDir, worktreeOwnerMarkerFileName);
  if (existsSync(ownerPath)) {
    let parsedOwner: WorktreeOwnerMarker;
    try {
      const raw: unknown = JSON.parse(readFileSync(ownerPath, "utf8"));
      parsedOwner = worktreeOwnerFileSchema.parse(raw);
    } catch (error) {
      return conflict(
        `Worktrees root '${realWorktreesDir}' has an invalid or unreadable ownership marker '${worktreeOwnerMarkerFileName}' (${error instanceof Error ? error.message : String(error)}); refusing to modify or clean up.`,
      );
    }

    if (parsedOwner.stateDirRealpathHash !== expectedHash) {
      return conflict(
        `Worktrees root '${realWorktreesDir}' is owned by node '${parsedOwner.nodeId}' (${parsedOwner.stateDirRealpath}); current node stateDir is '${realStateDir}'.`,
        parsedOwner,
      );
    }

    return {
      status: "owned_by_self",
      realWorktreesDir,
      realStateDir,
      expectedHash,
      owner: parsedOwner,
    };
  }

  let topEntries;
  try {
    topEntries = readdirSync(realWorktreesDir, { withFileTypes: true });
  } catch (error) {
    return conflict(
      `Worktrees root '${realWorktreesDir}' cannot be read (${error instanceof Error ? error.message : String(error)}); refusing to modify or clean up.`,
    );
  }
  if (topEntries.length === 0) {
    return {
      status: "unclaimed_empty",
      realWorktreesDir,
      realStateDir,
      expectedHash,
    };
  }

  // Non-empty directory without an owner marker: allow adoption only if every
  // contained worktree directory matches a session recorded in this node's DB.
  let knownCount = 0;
  let allKnown = true;
  for (const bucketEntry of topEntries) {
    if (!bucketEntry.isDirectory()) {
      allKnown = false;
      break;
    }
    const bucketPath = path.join(realWorktreesDir, bucketEntry.name);
    let sessionEntries;
    try {
      sessionEntries = readdirSync(bucketPath, { withFileTypes: true });
    } catch (error) {
      return conflict(
        `Worktrees bucket '${bucketPath}' cannot be read (${error instanceof Error ? error.message : String(error)}); refusing to modify or clean up.`,
      );
    }
    if (sessionEntries.length === 0) {
      allKnown = false;
      break;
    }
    for (const sessionEntry of sessionEntries) {
      if (!sessionEntry.isDirectory()) {
        allKnown = false;
        break;
      }
      const candidatePath = canonicalizePath(
        path.join(bucketPath, sessionEntry.name),
      );
      if (
        options.ownership.isKnownSessionWorktreePath?.(candidatePath) !== true
      ) {
        allKnown = false;
        break;
      }
      knownCount += 1;
    }
    if (!allKnown) {
      break;
    }
  }

  if (allKnown && knownCount > 0) {
    return {
      status: "upgradeable_self",
      realWorktreesDir,
      realStateDir,
      expectedHash,
    };
  }

  return conflict(
    `Worktrees root '${realWorktreesDir}' is non-empty and lacks a valid ownership marker for stateDir '${realStateDir}'; refusing to access or clean up unverified directories.`,
  );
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
      schemaVersion: 1,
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
  dirty: WorkspaceDirtyState,
): string {
  const flags: string[] = [];
  if (dirty.staged) flags.push("staged");
  if (dirty.unstaged) flags.push("unstaged");
  if (dirty.untrackedProtected) flags.push("untrackedProtected");
  return `Retained worktree at '${worktreePath}': uncommitted changes present (${flags.join(", ")}).`;
}

type LiveWorktreeGitCheck =
  | {
      readonly ok: true;
      readonly repoRoot: string;
      readonly headCommit: string;
      readonly dirty: WorkspaceDirtyState;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

async function inspectWorktreeLiveGit(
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
  readonly baseCommit?: string;
  readonly dirty: WorkspaceDirtyState;
  readonly existingPreservedGitRef?: string;
  readonly worktreesDir?: string;
}): Promise<ReclaimWorktreeResult> {
  let preservedGitRef = options.existingPreservedGitRef;

  if (
    options.baseCommit === undefined ||
    options.headCommit !== options.baseCommit
  ) {
    let protectedByBranch: boolean;
    try {
      protectedByBranch = await isCommitProtectedByBranch(
        options.repoRoot,
        options.headCommit,
      );
    } catch (error) {
      const detail = `Retained worktree at '${options.worktreePath}': failed to verify whether commit '${options.headCommit}' is reachable from a branch (${error instanceof Error ? error.message : String(error)}).`;
      return {
        worktreeRetained: true,
        removed: false,
        headCommit: options.headCommit,
        dirty: options.dirty,
        ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
        retentionReason: "git_inspection_failed",
        retentionDetail: detail,
      };
    }

    if (!protectedByBranch) {
      const refResult = await createPreservedSessionRef(
        options.repoRoot,
        options.sessionId,
        options.headCommit,
      );
      if (!refResult.ok) {
        const detail = `Retained worktree at '${options.worktreePath}': failed to create preservation Git ref 'refs/star/sessions/${options.sessionId}' for commit '${options.headCommit}' (${refResult.message}).`;
        return {
          worktreeRetained: true,
          removed: false,
          headCommit: options.headCommit,
          dirty: options.dirty,
          ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
          retentionReason: "ref_preservation_failed",
          retentionDetail: detail,
          refPreserveError: refResult.message,
        };
      }
      preservedGitRef = refResult.refName;
    }
  }

  try {
    await runGit(options.repoRoot, [
      "worktree",
      "remove",
      "--force",
      options.worktreePath,
    ]);
  } catch (error) {
    const detail = `Retained worktree at '${options.worktreePath}': git worktree remove failed (${error instanceof Error ? error.message : String(error)}).`;
    return {
      worktreeRetained: true,
      removed: false,
      headCommit: options.headCommit,
      dirty: options.dirty,
      ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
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
    headCommit: options.headCommit,
    dirty: options.dirty,
    ...(preservedGitRef !== undefined ? { preservedGitRef } : {}),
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
        | "WORKTREE_INSPECTION_FAILED";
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
      headCommit: baseCommit,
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

  let dirty: WorkspaceDirtyState;
  try {
    dirty = await inspectGitDirtyState(worktreePath);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "WORKTREE_INSPECTION_FAILED",
      message: `Prepared worktree at '${worktreePath}' but live Git inspection failed (${reason}); retained directory intact.`,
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
      headCommit: baseCommit,
      dirty,
      keepWorktree: false,
      worktreeRetained: true,
    },
  };
}

/**
 * Refreshes live `headCommit`, `dirty`, and `worktreeRetained` status for a
 * session workspace without mutating files on disk or falling back to stale
 * cached dirty state when live Git inspection fails.
 */
export async function inspectWorkspaceLiveState(workspace: Workspace): Promise<{
  readonly worktreeRetained: boolean;
  readonly headCommit?: string;
  readonly dirty?: WorkspaceDirtyState;
  readonly liveGitChecked: boolean;
  readonly liveGitError?: string;
}> {
  if (workspace.mode === "inherit") {
    if (
      workspace.repoRoot === undefined ||
      resolveExistingDirectory(workspace.effectiveCwd) === undefined
    ) {
      return {
        worktreeRetained: false,
        liveGitChecked: false,
        ...(workspace.headCommit !== undefined
          ? { headCommit: workspace.headCommit }
          : {}),
        ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
      };
    }
    try {
      const headCommit = await resolveHeadCommitStrict(workspace.effectiveCwd);
      const dirty = await inspectGitDirtyState(workspace.effectiveCwd);
      return {
        worktreeRetained: false,
        liveGitChecked: true,
        headCommit,
        dirty,
      };
    } catch (error) {
      return {
        worktreeRetained: false,
        liveGitChecked: false,
        liveGitError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (
    workspace.worktreePath === undefined ||
    resolveExistingDirectory(workspace.worktreePath) === undefined
  ) {
    return {
      worktreeRetained: false,
      liveGitChecked: false,
      ...(workspace.headCommit !== undefined
        ? { headCommit: workspace.headCommit }
        : {}),
      ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
    };
  }

  const checked = await inspectWorktreeLiveGit(
    workspace.worktreePath,
    workspace.repoRoot,
  );
  if (!checked.ok) {
    return {
      worktreeRetained: true,
      liveGitChecked: false,
      liveGitError: checked.error,
    };
  }

  return {
    worktreeRetained: true,
    liveGitChecked: true,
    headCommit: checked.headCommit,
    dirty: checked.dirty,
  };
}

export type ReclaimWorktreeResult = {
  readonly worktreeRetained: boolean;
  readonly removed: boolean;
  readonly headCommit?: string;
  readonly dirty?: WorkspaceDirtyState;
  readonly preservedGitRef?: string;
  readonly retentionReason?: WorktreeRetentionReason;
  readonly retentionDetail?: string;
  readonly refPreserveError?: string;
};

/**
 * Shared worktree preservation and reclamation procedure used by `close`, `kill`,
 * creation rollback, and `gc`. Never touches `inherit` directories, requires fresh
 * live Git evidence (never falling back to stale cached snapshots), retains
 * worktrees with staged, unstaged, unignored untracked files, explicit `keepWorktree`,
 * or failed Git checks/ref preservation, and creates `refs/star/sessions/<sessionId>`
 * before removing a clean worktree with unbranched commits.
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
    const live = await inspectWorkspaceLiveState(workspace);
    return {
      worktreeRetained: false,
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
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
        ...(workspace.headCommit !== undefined
          ? { headCommit: workspace.headCommit }
          : {}),
        ...(workspace.dirty !== undefined ? { dirty: workspace.dirty } : {}),
        ...(workspace.preservedGitRef !== undefined
          ? { preservedGitRef: workspace.preservedGitRef }
          : {}),
        retentionReason: "ownership_unverified",
        retentionDetail: owned.message,
        refPreserveError: owned.message,
      };
    }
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

  if (keep) {
    return {
      worktreeRetained: true,
      removed: false,
      ...(live.headCommit !== undefined ? { headCommit: live.headCommit } : {}),
      ...(live.dirty !== undefined ? { dirty: live.dirty } : {}),
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
      retentionReason: "explicit_keep",
      retentionDetail: `Retained worktree at '${worktreePath}': keepWorktree is enabled.`,
    };
  }

  if (
    !live.liveGitChecked ||
    live.dirty === undefined ||
    live.headCommit === undefined
  ) {
    const detail = `Retained worktree at '${worktreePath}': live Git inspection failed (${live.liveGitError ?? "unknown Git error"}).`;
    return {
      worktreeRetained: true,
      removed: false,
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
      retentionReason: "git_inspection_failed",
      retentionDetail: detail,
    };
  }

  if (isProtectedDirtyState(live.dirty)) {
    return {
      worktreeRetained: true,
      removed: false,
      headCommit: live.headCommit,
      dirty: live.dirty,
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
      retentionReason: "dirty_workspace",
      retentionDetail: formatDirtyRetentionDetail(worktreePath, live.dirty),
    };
  }

  const repoRoot =
    workspace.repoRoot ?? (await resolveMainRepoRoot(worktreePath));
  if (repoRoot === undefined) {
    return {
      worktreeRetained: true,
      removed: false,
      headCommit: live.headCommit,
      dirty: live.dirty,
      ...(workspace.preservedGitRef !== undefined
        ? { preservedGitRef: workspace.preservedGitRef }
        : {}),
      retentionReason: "git_inspection_failed",
      retentionDetail: `Retained worktree at '${worktreePath}': unable to determine owning Git repository root.`,
    };
  }

  return await preserveAndRemoveCleanWorktree({
    sessionId: options.sessionId,
    worktreePath,
    repoRoot,
    headCommit: live.headCommit,
    ...(workspace.baseCommit !== undefined
      ? { baseCommit: workspace.baseCommit }
      : {}),
    dirty: live.dirty,
    ...(workspace.preservedGitRef !== undefined
      ? { existingPreservedGitRef: workspace.preservedGitRef }
      : {}),
    ...(options.worktreesDir !== undefined
      ? { worktreesDir: options.worktreesDir }
      : {}),
  });
}

/**
 * Scans `worktreesDir` for untracked orphan Git worktree directories not owned
 * by any recorded session and safely reclaims only those without protected dirty
 * state, preserving unbranched HEAD commits via `refs/star/sessions/<dirName>`.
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
}> {
  const removedPaths: string[] = [];
  const retainedPaths: string[] = [];
  const retainedWorktrees: RetainedWorktreeEntry[] = [];
  const preservedGitRefs: string[] = [];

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
            detail: `Retained worktree at '${candidatePath}': live Git inspection failed (${liveGit.error}).`,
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
          dirty: liveGit.dirty,
          worktreesDir: worktreesRoot,
        });
        if (reclaimed.removed) {
          removedPaths.push(candidatePath);
          if (reclaimed.preservedGitRef !== undefined) {
            preservedGitRefs.push(reclaimed.preservedGitRef);
          }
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
  };
}
