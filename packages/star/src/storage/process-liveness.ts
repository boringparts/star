import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type WorkerProcessEvidence = {
  readonly pid?: number | undefined;
  readonly pgid?: number | undefined;
  readonly startTicks?: number | undefined;
  readonly startedAt?: string | undefined;
};

export type WorkerLivenessAssessment =
  | {
      readonly state: "stopped";
      readonly reason: "process_and_group_exited" | "pid_reused_process_exited";
      readonly detail: string;
    }
  | {
      readonly state: "uncertain";
      readonly reason:
        | "missing_worker_pid"
        | "missing_worker_pgid"
        | "invalid_worker_pid"
        | "worker_process_alive"
        | "worker_group_alive"
        | "unverified_legacy_pid"
        | "permission_denied";
      readonly detail: string;
    };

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

function hasLinuxNonZombieProcessInGroup(pgid: number): boolean {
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

function probeSignalTarget(target: number): "alive" | "esrch" | "eperm" {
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
 * Evaluates whether a recorded harness worker process and its associated
 * process group have provably exited, using Linux `/proc/<pid>/stat` start
 * ticks to prevent PID-reuse misclassification.
 */
export function inspectWorkerProcessExecution(
  evidence: WorkerProcessEvidence,
): WorkerLivenessAssessment {
  const { pid, pgid, startTicks } = evidence;

  if (pid === undefined) {
    return {
      state: "uncertain",
      reason: "missing_worker_pid",
      detail:
        "Worker process ID was not recorded; execution state cannot be confirmed stopped.",
    };
  }
  if (!Number.isInteger(pid) || pid <= 1) {
    return {
      state: "uncertain",
      reason: "invalid_worker_pid",
      detail: `Recorded worker process ID (${String(pid)}) is invalid; execution state cannot be verified.`,
    };
  }

  if (pid === process.pid) {
    const selfStat = readLinuxProcessStat(process.pid);
    if (
      startTicks !== undefined &&
      selfStat !== undefined &&
      selfStat.startTicks !== startTicks
    ) {
      if (
        process.platform === "win32" ||
        pgid === pid ||
        (pgid !== undefined &&
          pgid > 1 &&
          (probeSignalTarget(-pgid) === "esrch" ||
            (process.platform === "linux" &&
              !hasLinuxNonZombieProcessInGroup(pgid))))
      ) {
        return {
          state: "stopped",
          reason: "pid_reused_process_exited",
          detail: `Original worker process (pid=${String(pid)}) exited and PID was reused.`,
        };
      }
    }
    return {
      state: "uncertain",
      reason: "invalid_worker_pid",
      detail: `Recorded worker process ID (${String(pid)}) collides with the current daemon process without matching start-time evidence.`,
    };
  }

  if (
    process.platform !== "win32" &&
    (pgid === undefined || !Number.isInteger(pgid) || pgid <= 1)
  ) {
    return {
      state: "uncertain",
      reason: "missing_worker_pgid",
      detail:
        "Worker process group ID is missing; cannot confirm associated tool processes stopped.",
    };
  }

  const pidProbe = probeSignalTarget(pid);
  const procStat = readLinuxProcessStat(pid);

  // If recorded start ticks disagree with `/proc/<pid>/stat`, the original worker exited and OS reused the PID.
  if (
    startTicks !== undefined &&
    procStat !== undefined &&
    procStat.startTicks !== startTicks
  ) {
    if (
      process.platform === "win32" ||
      pgid === pid ||
      (pgid !== undefined &&
        (probeSignalTarget(-pgid) === "esrch" ||
          (process.platform === "linux" &&
            !hasLinuxNonZombieProcessInGroup(pgid))))
    ) {
      return {
        state: "stopped",
        reason: "pid_reused_process_exited",
        detail: `Original worker process (pid=${String(pid)}) exited and PID was reused.`,
      };
    }
    return {
      state: "uncertain",
      reason: "worker_group_alive",
      detail: `Worker PID ${String(pid)} was reused, but process group (pgid=${String(pgid)}) still has active processes.`,
    };
  }

  if (pidProbe === "eperm") {
    return {
      state: "uncertain",
      reason: "permission_denied",
      detail: `Worker process (pid=${String(pid)}) accessibility could not be verified (EPERM).`,
    };
  }

  const pidIsZombieOrDead =
    procStat !== undefined &&
    (procStat.state === "Z" || procStat.state === "X");
  if (pidProbe === "alive" && !pidIsZombieOrDead) {
    if (startTicks === undefined) {
      return {
        state: "uncertain",
        reason: "unverified_legacy_pid",
        detail: `Live process (pid=${String(pid)}) cannot be verified as the original worker because process start time was not recorded.`,
      };
    }
    return {
      state: "uncertain",
      reason: "worker_process_alive",
      detail:
        pgid !== undefined
          ? `Worker process (pid=${String(pid)}, pgid=${String(pgid)}) is still running.`
          : `Worker process (pid=${String(pid)}) is still running.`,
    };
  }

  if (process.platform === "win32" || pgid === undefined) {
    return {
      state: "stopped",
      reason: "process_and_group_exited",
      detail: `Worker process (pid=${String(pid)}) exited.`,
    };
  }

  if (pgid === process.pid) {
    return {
      state: "uncertain",
      reason: "invalid_worker_pid",
      detail: `Recorded worker process group (${String(pgid)}) collides with the current daemon process.`,
    };
  }

  const pgidProbe = probeSignalTarget(-pgid);
  if (pgidProbe === "esrch") {
    return {
      state: "stopped",
      reason: "process_and_group_exited",
      detail: `Worker process (pid=${String(pid)}) and process group (pgid=${String(pgid)}) exited.`,
    };
  }
  if (pgidProbe === "eperm") {
    return {
      state: "uncertain",
      reason: "permission_denied",
      detail: `Worker process (pid=${String(pid)}) exited, but process group (pgid=${String(pgid)}) could not be verified (EPERM).`,
    };
  }

  if (process.platform === "linux" && !hasLinuxNonZombieProcessInGroup(pgid)) {
    return {
      state: "stopped",
      reason: "process_and_group_exited",
      detail: `Worker process (pid=${String(pid)}) and process group (pgid=${String(pgid)}) exited.`,
    };
  }

  return {
    state: "uncertain",
    reason: "worker_group_alive",
    detail: `Worker process (pid=${String(pid)}) exited, but associated process group (pgid=${String(pgid)}) is still active.`,
  };
}

/**
 * Returns true when a liveness assessment confirms that the original worker
 * process or an associated process in its process group is still running.
 */
export function isLiveManagedWorkerAssessment(
  assessment: WorkerLivenessAssessment,
): boolean {
  return (
    assessment.state === "uncertain" &&
    (assessment.reason === "worker_process_alive" ||
      assessment.reason === "worker_group_alive")
  );
}

export function isWorkerProcessOrGroupAlive(
  pid: number | undefined,
  pgid: number | undefined,
): boolean {
  return inspectWorkerProcessExecution({ pid, pgid }).state !== "stopped";
}
