import type {
  DaemonStopBlocker,
  DaemonStopBlockerReason,
  IgnoredLegacyUnknownTurn,
  TurnStatus,
} from "@star/protocol";

import {
  listLinuxDescendantProcesses,
  type LinuxProcessStat,
  readCurrentProcessGroupId,
  readLinuxProcessStat,
} from "../shared/process.ts";

export type StopSafetyTurnInput = {
  readonly sessionId: string;
  readonly turnId: string;
  readonly status: TurnStatus;
  readonly ownerDaemonInstanceId?: string | undefined;
  readonly workerPid?: number | undefined;
  readonly workerPgid?: number | undefined;
};

export type ManagedProcessTarget = {
  readonly pid: number;
  readonly pgid?: number | undefined;
};

export type StopSafetyProcessEnvironment = {
  readonly platform?: NodeJS.Platform | undefined;
  readonly currentPid?: number | undefined;
  readonly currentPgid?: number | undefined;
  readonly managedProcesses?: readonly ManagedProcessTarget[] | undefined;
  readonly currentDaemonChildProcessTree?:
    | readonly { readonly pid: number; readonly pgrp: number }[]
    | undefined;
  readonly readProcessStat?:
    | ((pid: number) => LinuxProcessStat | undefined)
    | undefined;
};

export type DaemonStopSafetyDecision =
  | {
      readonly allowed: true;
      readonly blockingTurns: readonly [];
      readonly ignoredLegacyUnknownTurns: readonly IgnoredLegacyUnknownTurn[];
      readonly ignoredLegacyUnknownTurnIds: readonly string[];
    }
  | {
      readonly allowed: false;
      readonly errorCode:
        | "DAEMON_STOP_BLOCKED_ACTIVE_TURNS"
        | "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS";
      readonly blockingTurns: readonly DaemonStopBlocker[];
      readonly ignoredLegacyUnknownTurns: readonly IgnoredLegacyUnknownTurn[];
      readonly ignoredLegacyUnknownTurnIds: readonly string[];
    };

function buildBlocker(
  turn: StopSafetyTurnInput,
  reason: DaemonStopBlockerReason,
  detail: string,
): DaemonStopBlocker {
  return {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    status: turn.status,
    ...(turn.ownerDaemonInstanceId !== undefined
      ? { ownerDaemonInstanceId: turn.ownerDaemonInstanceId }
      : {}),
    reason,
    detail,
    ...(turn.workerPid !== undefined ? { workerPid: turn.workerPid } : {}),
    ...(turn.workerPgid !== undefined ? { workerPgid: turn.workerPgid } : {}),
  };
}

function resolveProtectedProcessSets(options: {
  readonly platform: NodeJS.Platform;
  readonly currentPid: number;
  readonly currentPgid: number | undefined;
  readonly managedProcesses: readonly ManagedProcessTarget[];
  readonly currentDaemonChildProcessTree: readonly {
    readonly pid: number;
    readonly pgrp: number;
  }[];
  readonly readProcessStat: (pid: number) => LinuxProcessStat | undefined;
}): {
  readonly protectedPids: ReadonlySet<number>;
  readonly protectedPgids: ReadonlySet<number>;
} {
  const protectedPids = new Set<number>([options.currentPid]);
  const protectedPgids = new Set<number>();
  if (options.currentPgid !== undefined && options.currentPgid > 1) {
    protectedPgids.add(options.currentPgid);
  }

  for (const target of options.managedProcesses) {
    if (Number.isInteger(target.pid) && target.pid > 1) {
      protectedPids.add(target.pid);
    }
    if (
      target.pgid !== undefined &&
      Number.isInteger(target.pgid) &&
      target.pgid > 1
    ) {
      protectedPgids.add(target.pgid);
    } else if (options.platform === "linux" && target.pid > 1) {
      const stat = options.readProcessStat(target.pid);
      if (
        stat !== undefined &&
        stat.state !== "Z" &&
        stat.state !== "X" &&
        stat.pgrp > 1
      ) {
        protectedPgids.add(stat.pgrp);
      }
    }
  }

  for (const child of options.currentDaemonChildProcessTree) {
    if (child.pid > 1) {
      protectedPids.add(child.pid);
    }
    if (child.pgrp > 1) {
      protectedPgids.add(child.pgrp);
    }
  }

  return { protectedPids, protectedPgids };
}

/**
 * Evaluates whether the local daemon may safely stop given current non-terminal turns.
 * Current-daemon turns (`running`, `stopping`, or `unknown` owned by this daemon or still
 * tracked in-memory) always block shutdown; legacy `unknown` turns use strict three-state
 * isolation verification so unclear or overlapping worker process groups never get orphaned.
 */
export function evaluateDaemonStopSafety(options: {
  readonly turns: readonly StopSafetyTurnInput[];
  readonly currentDaemonInstanceId: string;
  readonly activeInMemoryTurnIds: ReadonlySet<string>;
  readonly processEnv?: StopSafetyProcessEnvironment | undefined;
}): DaemonStopSafetyDecision {
  const blockingTurns: DaemonStopBlocker[] = [];
  const ignoredLegacyUnknownTurns: IgnoredLegacyUnknownTurn[] = [];
  const ignoredLegacyUnknownTurnIds: string[] = [];
  let hasCurrentDaemonActiveBlocker = false;

  const platform = options.processEnv?.platform ?? process.platform;
  const currentPid = options.processEnv?.currentPid ?? process.pid;
  const readStat =
    options.processEnv?.readProcessStat ??
    (platform === "linux" ? readLinuxProcessStat : () => undefined);

  let lazyProtectedSets:
    | {
        readonly protectedPids: ReadonlySet<number>;
        readonly protectedPgids: ReadonlySet<number>;
      }
    | undefined;

  const getProtectedSets = () => {
    if (lazyProtectedSets !== undefined) {
      return lazyProtectedSets;
    }
    const currentPgid =
      options.processEnv !== undefined && "currentPgid" in options.processEnv
        ? options.processEnv.currentPgid
        : readCurrentProcessGroupId();
    const managedProcesses = options.processEnv?.managedProcesses ?? [];
    const childTree =
      options.processEnv?.currentDaemonChildProcessTree ??
      listLinuxDescendantProcesses(currentPid);
    lazyProtectedSets = resolveProtectedProcessSets({
      platform,
      currentPid,
      currentPgid,
      managedProcesses,
      currentDaemonChildProcessTree: childTree,
      readProcessStat: readStat,
    });
    return lazyProtectedSets;
  };

  for (const turn of options.turns) {
    if (turn.status === "running") {
      hasCurrentDaemonActiveBlocker = true;
      blockingTurns.push(
        buildBlocker(
          turn,
          "running_turn",
          "Turn is currently running under this daemon.",
        ),
      );
      continue;
    }
    if (turn.status === "stopping") {
      hasCurrentDaemonActiveBlocker = true;
      blockingTurns.push(
        buildBlocker(
          turn,
          "stopping_turn",
          "Turn is currently stopping under this daemon.",
        ),
      );
      continue;
    }
    if (turn.status !== "unknown") {
      continue;
    }

    const ownedByCurrentDaemon =
      turn.ownerDaemonInstanceId === options.currentDaemonInstanceId ||
      options.activeInMemoryTurnIds.has(turn.turnId);
    if (ownedByCurrentDaemon) {
      hasCurrentDaemonActiveBlocker = true;
      blockingTurns.push(
        buildBlocker(
          turn,
          "current_daemon_unknown_turn",
          "Unknown turn belongs to the current daemon instance and may still have a live local worker.",
        ),
      );
      continue;
    }

    const missingFields: string[] = [];
    if (
      turn.ownerDaemonInstanceId === undefined ||
      turn.ownerDaemonInstanceId.length === 0
    ) {
      missingFields.push("ownerDaemonInstanceId");
    }
    if (
      turn.workerPid === undefined ||
      !Number.isInteger(turn.workerPid) ||
      turn.workerPid <= 1
    ) {
      missingFields.push("workerPid");
    }
    if (
      platform !== "win32" &&
      (turn.workerPgid === undefined ||
        !Number.isInteger(turn.workerPgid) ||
        turn.workerPgid <= 1)
    ) {
      missingFields.push("workerPgid");
    }

    if (missingFields.length > 0) {
      blockingTurns.push(
        buildBlocker(
          turn,
          "legacy_unknown_impact_unclear",
          `Legacy unknown turn lacks ${missingFields.join(", ")} evidence required to verify process isolation.`,
        ),
      );
      continue;
    }

    const ownerDaemonInstanceId = turn.ownerDaemonInstanceId!;
    const workerPid = turn.workerPid!;
    const workerPgid = turn.workerPgid;
    const { protectedPids, protectedPgids } = getProtectedSets();

    let overlapDetail: string | undefined;
    if (protectedPids.has(workerPid) || protectedPgids.has(workerPid)) {
      overlapDetail = `Legacy unknown worker PID ${String(workerPid)} overlaps current daemon or its managed child processes.`;
    } else if (
      workerPgid !== undefined &&
      (protectedPgids.has(workerPgid) || protectedPids.has(workerPgid))
    ) {
      overlapDetail = `Legacy unknown worker PGID ${String(workerPgid)} overlaps current daemon process group or managed child processes.`;
    } else if (platform === "linux") {
      const liveStat = readStat(workerPid);
      if (
        liveStat !== undefined &&
        liveStat.state !== "Z" &&
        liveStat.state !== "X"
      ) {
        if (liveStat.ppid === currentPid || protectedPids.has(liveStat.ppid)) {
          overlapDetail = `Live worker PID ${String(workerPid)} has parent PID ${String(liveStat.ppid)} inside the current daemon process tree.`;
        } else if (
          protectedPgids.has(liveStat.pgrp) ||
          protectedPids.has(liveStat.pgrp)
        ) {
          overlapDetail = `Live worker PID ${String(workerPid)} belongs to process group ${String(liveStat.pgrp)} shared with the current daemon or its managed workers.`;
        }
      }
    }

    if (overlapDetail !== undefined) {
      blockingTurns.push(
        buildBlocker(turn, "legacy_unknown_may_affect", overlapDetail),
      );
      continue;
    }

    ignoredLegacyUnknownTurns.push({
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      status: "unknown",
      ownerDaemonInstanceId,
      workerPid,
      ...(workerPgid !== undefined ? { workerPgid } : {}),
    });
    ignoredLegacyUnknownTurnIds.push(turn.turnId);
  }

  if (blockingTurns.length > 0) {
    return {
      allowed: false,
      errorCode: hasCurrentDaemonActiveBlocker
        ? "DAEMON_STOP_BLOCKED_ACTIVE_TURNS"
        : "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS",
      blockingTurns,
      ignoredLegacyUnknownTurns,
      ignoredLegacyUnknownTurnIds,
    };
  }

  return {
    allowed: true,
    blockingTurns: [],
    ignoredLegacyUnknownTurns,
    ignoredLegacyUnknownTurnIds,
  };
}
