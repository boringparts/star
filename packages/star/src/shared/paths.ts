import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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
