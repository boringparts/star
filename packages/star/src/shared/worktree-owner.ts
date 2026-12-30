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
import {
  LEGACY_STATE_DIR_UNSUPPORTED,
  UPGRADE_ORDER_HINT,
} from "./state-generation.ts";

export const worktreeOwnerMarkerFileName = ".star-worktree-owner.json";

export const SHARED_IN_USE_KEEP_WORKTREE_SUFFIX =
  " keepWorktree is enabled; it will transition to terminal explicit_keep after the last active shared session closes.";

export const worktreeOwnerFileSchema = z.object({
  schemaVersion: z.literal(3),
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
      readonly status: "unclaimed_empty";
      readonly realWorktreesDir: string;
      readonly realStateDir: string;
      readonly expectedHash: string;
    }
  | {
      readonly status: "conflict";
      readonly realWorktreesDir: string;
      readonly realStateDir: string;
      readonly expectedHash: string;
      readonly code:
        | "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
        | typeof LEGACY_STATE_DIR_UNSUPPORTED;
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
  readonly code?:
    | "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
    | typeof LEGACY_STATE_DIR_UNSUPPORTED;
  readonly message: string;
  readonly owner?: WorktreeOwnerMarker;
}): WorktreesDirOwnershipInspection {
  return {
    status: "conflict",
    realWorktreesDir: options.realWorktreesDir,
    realStateDir: options.realStateDir,
    expectedHash: options.expectedHash,
    code: options.code ?? "WORKTREES_DIR_OWNED_BY_OTHER_NODE",
    message: options.message,
    ...(options.owner !== undefined ? { owner: options.owner } : {}),
  };
}

/**
 * Inspects ownership of `worktreesDir` without modifying files on disk.
 * Resolves symlink aliases on both `worktreesDir` and `stateDir`, rejects
 * generation 1 (`schemaVersion: 1`) and development v2 (`schemaVersion: 2`)
 * ownership markers and unmarked non-empty worktrees directories, and never
 * auto-adopts legacy worktrees.
 */
export function inspectWorktreesDirOwnership(options: {
  readonly worktreesDir: string;
  readonly ownership: WorktreesDirOwnershipContext;
}): WorktreesDirOwnershipInspection {
  const realWorktreesDir = canonicalizePath(options.worktreesDir);
  const realStateDir = canonicalizePath(options.ownership.stateDir);
  const expectedHash = sha256Hex(realStateDir);
  const conflict = (
    message: string,
    owner?: WorktreeOwnerMarker,
    code?:
      | "WORKTREES_DIR_OWNED_BY_OTHER_NODE"
      | typeof LEGACY_STATE_DIR_UNSUPPORTED,
  ) =>
    ownershipConflict({
      realWorktreesDir,
      realStateDir,
      expectedHash,
      ...(code !== undefined ? { code } : {}),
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
      const markerStat = lstatSync(ownerPath);
      if (markerStat.isSymbolicLink() || !markerStat.isFile()) {
        return conflict(
          `Worktrees root '${realWorktreesDir}' has a non-regular ownership marker '${worktreeOwnerMarkerFileName}'; refusing to modify or clean up.`,
        );
      }
      const raw: unknown = JSON.parse(readFileSync(ownerPath, "utf8"));
      if (
        typeof raw === "object" &&
        raw !== null &&
        !Array.isArray(raw) &&
        "schemaVersion" in raw &&
        (raw.schemaVersion === 1 || raw.schemaVersion === 2)
      ) {
        const genLabel =
          raw.schemaVersion === 1 ? "generation 1" : "development v2";
        return conflict(
          `Worktrees root '${realWorktreesDir}' uses a ${genLabel} ownership marker ('${worktreeOwnerMarkerFileName}' schemaVersion=${String(raw.schemaVersion)}); refusing to adopt, modify, or reclaim legacy worktrees. ${UPGRADE_ORDER_HINT}`,
          undefined,
          LEGACY_STATE_DIR_UNSUPPORTED,
        );
      }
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

  return conflict(
    `Worktrees root '${realWorktreesDir}' is non-empty and lacks a valid schemaVersion=3 ownership marker for stateDir '${realStateDir}'; refusing to adopt, access, or clean up legacy or unverified directories.`,
  );
}
