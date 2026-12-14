import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const maxSymlinkHops = 40;

function getFsErrorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function splitRelativeSegments(relPath: string): string[] {
  return relPath.split(/[\\/]+/u).filter((segment) => segment.length > 0);
}

/**
 * Resolves `targetPath` to its canonical physical path by inspecting symlinks
 * segment-by-segment with `lstatSync` / `readlinkSync` (bounded by a finite hop
 * depth to prevent `ELOOP`), resolving symlinks to not-yet-created targets.
 */
export function canonicalizePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  const remaining = splitRelativeSegments(resolved.slice(parsed.root.length));
  let hops = 0;

  while (remaining.length > 0) {
    const segment = remaining.shift()!;
    if (segment === ".") {
      continue;
    }
    if (segment === "..") {
      current = path.dirname(current);
      continue;
    }

    const candidate = path.join(current, segment);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch (error) {
      const code = getFsErrorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        return path.resolve(candidate, ...remaining);
      }
      return resolved;
    }

    if (stat.isSymbolicLink()) {
      hops += 1;
      if (hops > maxSymlinkHops) {
        return resolved;
      }
      let rawLink: string;
      try {
        rawLink = readlinkSync(candidate);
      } catch {
        return resolved;
      }
      if (path.isAbsolute(rawLink)) {
        const parsedLink = path.parse(rawLink);
        current = parsedLink.root;
        remaining.unshift(
          ...splitRelativeSegments(rawLink.slice(parsedLink.root.length)),
        );
      } else {
        remaining.unshift(...splitRelativeSegments(rawLink));
      }
      continue;
    }

    current = candidate;
  }

  return current;
}

/**
 * Resolves the managed worktree root (`<realWorktreesDir>/<repoBucket>/<sessionId>`)
 * when `targetCwd` points to that worktree root, any subdirectory inside it, or a
 * symlink alias into it; returns `undefined` for ordinary external directories.
 */
export function findManagedWorktreeRoot(
  targetCwd: string,
  worktreesDir: string,
): string | undefined {
  const realTarget = canonicalizePath(targetCwd);
  const realWorktreesDir = canonicalizePath(worktreesDir);
  const rel = path.relative(realWorktreesDir, realTarget);
  if (
    rel.length === 0 ||
    rel === "." ||
    rel.startsWith("..") ||
    path.isAbsolute(rel)
  ) {
    return undefined;
  }
  const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
  if (segments.length < 2) {
    return undefined;
  }
  return path.join(realWorktreesDir, segments[0]!, segments[1]!);
}

/** Validates that `cwd` exists on disk and is a directory. */
export function resolveExistingDirectory(cwd: string): string | undefined {
  const resolved = path.resolve(cwd);
  try {
    const stat = statSync(resolved);
    return stat.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

export type StarPaths = {
  readonly stateDir: string;
  readonly worktreesDir: string;
  readonly dbPath: string;
  readonly lockPath: string;
  readonly endpointRecordPath: string;
  readonly ipcEndpoint: string;
};

const maxUnixSocketBytes = 96;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function nonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = env[key];
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Resolves all local daemon state paths and the short IPC endpoint (`<= 96` UTF-8 bytes
 * on Unix, named pipe on Windows) without ever falling back to TCP.
 */
export function resolveStarPaths(
  env: Readonly<Record<string, string | undefined>>,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = typeof process.getuid === "function"
    ? process.getuid()
    : undefined,
): StarPaths {
  const xdgData = nonEmptyEnv(env, "XDG_DATA_HOME");
  const stateDirInput = nonEmptyEnv(env, "STAR_STATE_DIR");
  const stateDir = path.resolve(
    stateDirInput ??
      path.join(xdgData ?? path.join(homeDir, ".local", "share"), "star"),
  );
  const worktreesDir = path.resolve(
    nonEmptyEnv(env, "STAR_WORKTREES_DIR") ?? path.join(stateDir, "worktrees"),
  );
  const dbPath = path.join(stateDir, "star.sqlite");
  const lockPath = path.join(stateDir, "daemon.lock");
  const endpointRecordPath = path.join(stateDir, "daemon.endpoint");

  const stateHash = sha256Hex(stateDir);

  let ipcEndpoint: string;
  if (platform === "win32") {
    ipcEndpoint = `\\\\.\\pipe\\star-daemon-${stateHash.slice(0, 16)}`;
  } else {
    const explicitSocket = nonEmptyEnv(env, "STAR_SOCKET_PATH");
    if (explicitSocket !== undefined) {
      if (Buffer.byteLength(explicitSocket, "utf8") > maxUnixSocketBytes) {
        throw new Error(
          `STAR_SOCKET_PATH exceeds the ${String(maxUnixSocketBytes)}-byte Unix socket path limit.`,
        );
      }
      ipcEndpoint = explicitSocket;
    } else {
      const runtimeBase = nonEmptyEnv(env, "XDG_RUNTIME_DIR") ?? tmpdir();
      const userSuffix = uid === undefined ? "u" : String(uid);
      const sockName = `d-${stateHash.slice(0, 12)}.sock`;
      const candidate = path.join(runtimeBase, `star-${userSuffix}`, sockName);
      if (Buffer.byteLength(candidate, "utf8") <= maxUnixSocketBytes) {
        ipcEndpoint = candidate;
      } else {
        ipcEndpoint = path.join("/tmp", `star-${userSuffix}`, sockName);
      }
    }
  }

  return {
    stateDir,
    worktreesDir,
    dbPath,
    lockPath,
    endpointRecordPath,
    ipcEndpoint,
  };
}
