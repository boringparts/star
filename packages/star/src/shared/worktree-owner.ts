import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { z } from "zod";

import { canonicalizePath, sha256Hex } from "./paths.ts";

export const worktreeOwnerMarkerFileName = ".star-worktree-owner.json";

export const worktreeOwnerFileSchema = z.object({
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
