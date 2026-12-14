import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type LinuxProcessStat = {
  readonly state: string;
  readonly ppid: number;
  readonly pgrp: number;
  readonly startTicks: number;
};

/**
 * Parses a raw `/proc/<pid>/stat` line into state, parent PID, process group
 * ID, and immutable kernel start ticks (field 22). Uses the last `)` so
 * process names containing spaces or nested parentheses do not shift fields.
 */
export function parseLinuxProcessStat(
  raw: string,
): LinuxProcessStat | undefined {
  const openParen = raw.indexOf("(");
  const closeParen = raw.lastIndexOf(")");
  if (openParen <= 0 || closeParen <= openParen) {
    return undefined;
  }
  const pidPrefix = raw.slice(0, openParen).trim();
  if (!/^\d+$/u.test(pidPrefix)) {
    return undefined;
  }
  const afterComm = raw.slice(closeParen + 1).trim();
  if (afterComm.length === 0) {
    return undefined;
  }
  const fields = afterComm.split(/\s+/u);
  const state = fields[0];
  const ppidRaw = fields[1];
  const pgrpRaw = fields[2];
  const startTicksRaw = fields[19];
  if (
    state === undefined ||
    !/^[A-Za-z]$/u.test(state) ||
    ppidRaw === undefined ||
    !/^\d+$/u.test(ppidRaw) ||
    pgrpRaw === undefined ||
    !/^-?\d+$/u.test(pgrpRaw) ||
    startTicksRaw === undefined ||
    !/^\d+$/u.test(startTicksRaw)
  ) {
    return undefined;
  }
  const ppid = Number.parseInt(ppidRaw, 10);
  const pgrp = Number.parseInt(pgrpRaw, 10);
  const startTicks = Number.parseInt(startTicksRaw, 10);
  if (
    !Number.isSafeInteger(ppid) ||
    !Number.isSafeInteger(pgrp) ||
    !Number.isSafeInteger(startTicks)
  ) {
    return undefined;
  }
  return { state, ppid, pgrp, startTicks };
}

/**
 * Reads process state, parent PID, process group ID, and immutable kernel
 * start ticks (field 22 of `/proc/<pid>/stat`) on Linux to guard against PID reuse.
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
    return parseLinuxProcessStat(raw);
  } catch {
    return undefined;
  }
}

/**
 * Reads the current process's PGID on Linux when `/proc` is available.
 */
export function readCurrentProcessGroupId(): number | undefined {
  if (process.platform === "win32") {
    return undefined;
  }
  const stat = readLinuxProcessStat(process.pid);
  if (stat !== undefined && stat.pgrp > 1) {
    return stat.pgrp;
  }
  return undefined;
}

/**
 * Enumerates live non-zombie descendant processes of `rootPid` on Linux via `/proc`.
 */
export function listLinuxDescendantProcesses(
  rootPid: number,
): readonly { readonly pid: number; readonly pgrp: number }[] {
  if (
    process.platform !== "linux" ||
    !Number.isInteger(rootPid) ||
    rootPid <= 0
  ) {
    return [];
  }
  try {
    const childrenByParent = new Map<
      number,
      { readonly pid: number; readonly pgrp: number }[]
    >();
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/u.test(entry)) {
        continue;
      }
      const pid = Number.parseInt(entry, 10);
      const stat = readLinuxProcessStat(pid);
      if (stat === undefined || stat.state === "Z" || stat.state === "X") {
        continue;
      }
      let siblings = childrenByParent.get(stat.ppid);
      if (siblings === undefined) {
        siblings = [];
        childrenByParent.set(stat.ppid, siblings);
      }
      siblings.push({ pid, pgrp: stat.pgrp });
    }

    const descendants: { readonly pid: number; readonly pgrp: number }[] = [];
    const seen = new Set<number>([rootPid]);
    const queue: number[] = [rootPid];
    while (queue.length > 0) {
      const parentPid = queue.shift()!;
      const children = childrenByParent.get(parentPid);
      if (children === undefined) {
        continue;
      }
      for (const child of children) {
        if (seen.has(child.pid)) {
          continue;
        }
        seen.add(child.pid);
        descendants.push(child);
        queue.push(child.pid);
      }
    }
    return descendants;
  } catch {
    return [];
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
