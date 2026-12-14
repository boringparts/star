import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type LinuxProcessStat = {
  readonly state: string;
  readonly pgrp: number;
  readonly startTicks: number;
};

/**
 * Reads process state, process group ID, and immutable kernel start ticks
 * (field 22 of `/proc/<pid>/stat`) on Linux to guard against PID reuse.
 */
export function readLinuxProcessStat(
  pid: number,
): LinuxProcessStat | undefined {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return undefined;
  }
  try {
    const raw = readFileSync(
      path.posix.join("/proc", String(pid), "stat"),
      "utf8",
    );
    const closeParen = raw.lastIndexOf(")");
    if (closeParen < 0) {
      return undefined;
    }
    const fields = raw
      .slice(closeParen + 2)
      .trim()
      .split(/\s+/u);
    const state = fields[0];
    const pgrpRaw = fields[2];
    const startTicksRaw = fields[19];
    if (
      state === undefined ||
      pgrpRaw === undefined ||
      startTicksRaw === undefined
    ) {
      return undefined;
    }
    const pgrp = Number.parseInt(pgrpRaw, 10);
    const startTicks = Number.parseInt(startTicksRaw, 10);
    if (!Number.isSafeInteger(pgrp) || !Number.isSafeInteger(startTicks)) {
      return undefined;
    }
    return { state, pgrp, startTicks };
  } catch {
    return undefined;
  }
}

/**
 * Reads the process start ticks for a live non-zombie process on Linux.
 * Returns `undefined` when `/proc` is unavailable or the process has exited.
 */
export function readLinuxProcessStartTicks(pid: number): number | undefined {
  const stat = readLinuxProcessStat(pid);
  if (stat === undefined || stat.state === "Z" || stat.state === "X") {
    return undefined;
  }
  return stat.startTicks;
}

/**
 * Checks `/proc` on Linux to distinguish genuinely live processes in `pgid`
 * from unreaped zombie children that still answer `kill(-pgid, 0)`.
 */
export function hasLinuxNonZombieProcessInGroup(pgid: number): boolean {
  if (process.platform !== "linux" || !Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    const entries = readdirSync("/proc");
    for (const entry of entries) {
      if (!/^\d+$/u.test(entry)) {
        continue;
      }
      const stat = readLinuxProcessStat(Number.parseInt(entry, 10));
      if (
        stat !== undefined &&
        stat.pgrp === pgid &&
        stat.state !== "Z" &&
        stat.state !== "X"
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Sends signal 0 to `target` (PID or `-PGID`) to test kernel existence and
 * permission boundaries.
 */
export function probeSignalTarget(target: number): "alive" | "esrch" | "eperm" {
  try {
    process.kill(target, 0);
    return "alive";
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { readonly code?: unknown }).code
        : undefined;
    return code === "ESRCH" ? "esrch" : "eperm";
  }
}

/**
 * Checks whether any live non-zombie process remains in `pgid`.
 */
export function isProcessGroupAlive(pgid: number | undefined): boolean {
  if (
    process.platform === "win32" ||
    pgid === undefined ||
    !Number.isInteger(pgid) ||
    pgid <= 1 ||
    pgid === process.pid
  ) {
    return false;
  }
  const probed = probeSignalTarget(-pgid);
  if (probed === "esrch") {
    return false;
  }
  if (probed === "alive" && process.platform === "linux") {
    return hasLinuxNonZombieProcessInGroup(pgid);
  }
  return true;
}
