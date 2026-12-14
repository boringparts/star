import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { describe, it } from "node:test";

import {
  evaluateDaemonStopSafety,
  type StopSafetyProcessEnvironment,
  type StopSafetyTurnInput,
} from "../../src/daemon/stop-safety.ts";
import {
  listLinuxDescendantProcesses,
  parseLinuxProcessStat,
  readCurrentProcessGroupId,
  readLinuxProcessStat,
} from "../../src/shared/process.ts";

void describe("daemon stop safety three-state evaluation", () => {
  const currentDaemonInstanceId = "dmn_current_0001";
  const baseEnv: StopSafetyProcessEnvironment = {
    platform: "linux" as const,
    currentPid: 5000,
    currentPgid: 5000,
    managedProcesses: [{ pid: 5100, pgid: 5100 }],
    currentDaemonChildProcessTree: [{ pid: 5100, pgrp: 5100 }],
    readProcessStat: () => undefined,
  };

  void it("blocks current daemon running, stopping, and current/in-memory unknown turns with active-turn code", () => {
    const turns: StopSafetyTurnInput[] = [
      {
        sessionId: "sess_1",
        turnId: "turn_running",
        status: "running",
        ownerDaemonInstanceId: currentDaemonInstanceId,
        workerPid: 5100,
        workerPgid: 5100,
      },
      {
        sessionId: "sess_2",
        turnId: "turn_stopping",
        status: "stopping",
        ownerDaemonInstanceId: currentDaemonInstanceId,
        workerPid: 5100,
        workerPgid: 5100,
      },
      {
        sessionId: "sess_3",
        turnId: "turn_own_unknown",
        status: "unknown",
        ownerDaemonInstanceId: currentDaemonInstanceId,
        workerPid: 5200,
        workerPgid: 5200,
      },
      {
        sessionId: "sess_4",
        turnId: "turn_inflight_unknown",
        status: "unknown",
        ownerDaemonInstanceId: "dmn_previous_0001",
        workerPid: 9100,
        workerPgid: 9100,
      },
    ];

    const decision = evaluateDaemonStopSafety({
      turns,
      currentDaemonInstanceId,
      activeInMemoryTurnIds: new Set(["turn_inflight_unknown"]),
      processEnv: baseEnv,
    });

    assert.equal(decision.allowed, false);
    assert.equal(decision.errorCode, "DAEMON_STOP_BLOCKED_ACTIVE_TURNS");
    assert.deepStrictEqual(
      decision.blockingTurns.map((b) => [b.turnId, b.reason]),
      [
        ["turn_running", "running_turn"],
        ["turn_stopping", "stopping_turn"],
        ["turn_own_unknown", "current_daemon_unknown_turn"],
        ["turn_inflight_unknown", "current_daemon_unknown_turn"],
      ],
    );
    for (const blocker of decision.blockingTurns) {
      assert.equal(typeof blocker.detail, "string");
      assert.ok((blocker.detail?.length ?? 0) > 10);
    }
    assert.deepStrictEqual(decision.ignoredLegacyUnknownTurnIds, []);
  });

  void it("blocks legacy unknown turns with unclear impact when ownerDaemonInstanceId, workerPid, or POSIX workerPgid is missing", () => {
    const cases: StopSafetyTurnInput[] = [
      {
        sessionId: "sess_no_owner",
        turnId: "turn_no_owner",
        status: "unknown",
        workerPid: 9001,
        workerPgid: 9001,
      },
      {
        sessionId: "sess_no_pid",
        turnId: "turn_no_pid",
        status: "unknown",
        ownerDaemonInstanceId: "dmn_old",
        workerPgid: 9002,
      },
      {
        sessionId: "sess_no_pgid",
        turnId: "turn_no_pgid",
        status: "unknown",
        ownerDaemonInstanceId: "dmn_old",
        workerPid: 9003,
      },
      {
        sessionId: "sess_pid_1",
        turnId: "turn_pid_1",
        status: "unknown",
        ownerDaemonInstanceId: "dmn_old",
        workerPid: 1,
        workerPgid: 9004,
      },
    ];

    for (const candidate of cases) {
      const decision = evaluateDaemonStopSafety({
        turns: [candidate],
        currentDaemonInstanceId,
        activeInMemoryTurnIds: new Set(),
        processEnv: baseEnv,
      });

      assert.equal(decision.allowed, false);
      assert.equal(decision.errorCode, "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS");
      assert.equal(decision.blockingTurns.length, 1);
      assert.equal(
        decision.blockingTurns[0]?.reason,
        "legacy_unknown_impact_unclear",
      );
      assert.equal(decision.blockingTurns[0]?.turnId, candidate.turnId);
    }
  });

  void it("blocks legacy unknown turns that may affect the current daemon via PID, PGID, managed worker, or /proc parent/group overlap", () => {
    const overlappingCases: readonly {
      readonly name: string;
      readonly turn: StopSafetyTurnInput;
      readonly env: typeof baseEnv;
    }[] = [
      {
        name: "workerPid equals currentPid",
        turn: {
          sessionId: "sess_1",
          turnId: "turn_same_pid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 5000,
          workerPgid: 9001,
        },
        env: baseEnv,
      },
      {
        name: "workerPgid equals currentPgid",
        turn: {
          sessionId: "sess_2",
          turnId: "turn_same_pgid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 9002,
          workerPgid: 5000,
        },
        env: baseEnv,
      },
      {
        name: "worker overlaps managed worker pid",
        turn: {
          sessionId: "sess_3",
          turnId: "turn_managed_pid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 5100,
          workerPgid: 9003,
        },
        env: baseEnv,
      },
      {
        name: "worker overlaps managed worker pgid",
        turn: {
          sessionId: "sess_4",
          turnId: "turn_managed_pgid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 9004,
          workerPgid: 5100,
        },
        env: baseEnv,
      },
      {
        name: "/proc stat reports live ppid === currentPid",
        turn: {
          sessionId: "sess_5",
          turnId: "turn_proc_ppid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 9005,
          workerPgid: 9005,
        },
        env: {
          ...baseEnv,
          readProcessStat: (pid: number) =>
            pid === 9005
              ? { state: "S", ppid: 5000, pgrp: 9005, startTicks: 123 }
              : undefined,
        },
      },
      {
        name: "/proc stat reports live pgrp overlapping current daemon pgid",
        turn: {
          sessionId: "sess_6",
          turnId: "turn_proc_pgrp",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 9006,
          workerPgid: 9006,
        },
        env: {
          ...baseEnv,
          readProcessStat: (pid: number) =>
            pid === 9006
              ? { state: "R", ppid: 1, pgrp: 5000, startTicks: 456 }
              : undefined,
        },
      },
      {
        name: "descendant process under current daemon shares workerPgid",
        turn: {
          sessionId: "sess_7",
          turnId: "turn_descendant_pgid",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 9007,
          workerPgid: 7777,
        },
        env: {
          ...baseEnv,
          currentDaemonChildProcessTree: [
            { pid: 5100, pgrp: 5100 },
            { pid: 7788, pgrp: 7777 },
          ],
        },
      },
    ];

    for (const entry of overlappingCases) {
      const decision = evaluateDaemonStopSafety({
        turns: [entry.turn],
        currentDaemonInstanceId,
        activeInMemoryTurnIds: new Set(),
        processEnv: entry.env,
      });

      assert.equal(decision.allowed, false, entry.name);
      assert.equal(
        decision.errorCode,
        "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS",
        entry.name,
      );
      assert.equal(
        decision.blockingTurns[0]?.reason,
        "legacy_unknown_may_affect",
        entry.name,
      );
      assert.equal(decision.blockingTurns[0]?.turnId, entry.turn.turnId);
    }
  });

  void it("allows stop when legacy unknown turns are definitely unaffected and preserves both ignored and blocking lists", () => {
    const unaffectedTurn: StopSafetyTurnInput = {
      sessionId: "sess_clean",
      turnId: "turn_clean_legacy",
      status: "unknown",
      ownerDaemonInstanceId: "dmn_previous_dead",
      workerPid: 8801,
      workerPgid: 8801,
    };

    const allowedDecision = evaluateDaemonStopSafety({
      turns: [unaffectedTurn],
      currentDaemonInstanceId,
      activeInMemoryTurnIds: new Set(),
      processEnv: baseEnv,
    });
    assert.equal(allowedDecision.allowed, true);
    assert.deepStrictEqual(allowedDecision.blockingTurns, []);
    assert.deepStrictEqual(allowedDecision.ignoredLegacyUnknownTurnIds, [
      "turn_clean_legacy",
    ]);
    assert.deepStrictEqual(allowedDecision.ignoredLegacyUnknownTurns, [
      {
        sessionId: "sess_clean",
        turnId: "turn_clean_legacy",
        status: "unknown",
        ownerDaemonInstanceId: "dmn_previous_dead",
        workerPid: 8801,
        workerPgid: 8801,
      },
    ]);

    const mixedDecision = evaluateDaemonStopSafety({
      turns: [
        unaffectedTurn,
        {
          sessionId: "sess_unclear",
          turnId: "turn_unclear",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_previous_dead",
          workerPid: 8802,
        },
      ],
      currentDaemonInstanceId,
      activeInMemoryTurnIds: new Set(),
      processEnv: baseEnv,
    });
    assert.equal(mixedDecision.allowed, false);
    assert.equal(mixedDecision.errorCode, "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS");
    assert.deepStrictEqual(mixedDecision.ignoredLegacyUnknownTurnIds, [
      "turn_clean_legacy",
    ]);
    assert.deepStrictEqual(
      mixedDecision.blockingTurns.map((b) => b.turnId),
      ["turn_unclear"],
    );
  });

  void it("detects real child process relationships and disjoint detached groups via /proc on Linux", async (t) => {
    if (process.platform !== "linux") {
      t.skip("Linux /proc inspection test only applies on Linux");
      return;
    }

    const selfStat = readLinuxProcessStat(process.pid);
    assert.ok(selfStat !== undefined);
    assert.ok(Number.isSafeInteger(selfStat.ppid));
    assert.ok((readCurrentProcessGroupId() ?? 0) > 1);

    const attachedChild = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000)"],
      {
        stdio: "ignore",
        detached: false,
      },
    );
    const detachedChild = spawn(
      process.execPath,
      ["-e", "setTimeout(() => {}, 10000)"],
      {
        stdio: "ignore",
        detached: true,
      },
    );

    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(attachedChild.pid !== undefined);
      assert.ok(detachedChild.pid !== undefined);

      const attachedStat = readLinuxProcessStat(attachedChild.pid);
      const detachedStat = readLinuxProcessStat(detachedChild.pid);
      assert.equal(attachedStat?.ppid, process.pid);
      assert.equal(detachedStat?.pgrp, detachedChild.pid);

      const descendants = listLinuxDescendantProcesses(process.pid);
      assert.ok(descendants.some((d) => d.pid === attachedChild.pid));

      const decisionAttached = evaluateDaemonStopSafety({
        turns: [
          {
            sessionId: "sess_attached",
            turnId: "turn_attached",
            status: "unknown",
            ownerDaemonInstanceId: "dmn_old",
            workerPid: attachedChild.pid,
            workerPgid: attachedStat?.pgrp,
          },
        ],
        currentDaemonInstanceId,
        activeInMemoryTurnIds: new Set(),
      });
      assert.equal(decisionAttached.allowed, false);
      assert.equal(
        decisionAttached.blockingTurns[0]?.reason,
        "legacy_unknown_may_affect",
      );

      // Double-forked detached grandchild (intermediate parent exits -> reparented to PID 1 / reaper)
      // proves genuine OS isolation on Linux without colliding with the current daemon tree.
      const grandchildPid = await new Promise<number>((resolve, reject) => {
        const helper = spawn(
          process.execPath,
          [
            "-e",
            [
              'const { spawn } = require("node:child_process");',
              'const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore", detached: true });',
              "g.unref();",
              'process.stdout.write(String(g.pid) + "\\n");',
            ].join(" "),
          ],
          { stdio: ["ignore", "pipe", "ignore"] },
        );
        let stdout = "";
        helper.stdout.setEncoding("utf8");
        helper.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        helper.once("error", reject);
        helper.once("exit", (code) => {
          const parsed = Number.parseInt(stdout.trim(), 10);
          if (code === 0 && Number.isSafeInteger(parsed) && parsed > 1) {
            resolve(parsed);
          } else {
            reject(new Error(`Helper exited with ${String(code)}: ${stdout}`));
          }
        });
      });

      try {
        // Wait briefly so the reparenting kernel state is reflected in /proc/<pid>/stat.
        await new Promise((resolve) => setTimeout(resolve, 60));
        const grandchildStat = readLinuxProcessStat(grandchildPid);
        assert.ok(grandchildStat !== undefined);
        assert.notEqual(grandchildStat.ppid, process.pid);
        assert.equal(grandchildStat.pgrp, grandchildPid);

        const decisionGrandchild = evaluateDaemonStopSafety({
          turns: [
            {
              sessionId: "sess_disjoint_os",
              turnId: "turn_disjoint_os",
              status: "unknown",
              ownerDaemonInstanceId: "dmn_previous_dead",
              workerPid: grandchildPid,
              workerPgid: grandchildStat.pgrp,
            },
          ],
          currentDaemonInstanceId,
          activeInMemoryTurnIds: new Set(),
        });
        assert.equal(decisionGrandchild.allowed, true);
        assert.deepStrictEqual(decisionGrandchild.ignoredLegacyUnknownTurnIds, [
          "turn_disjoint_os",
        ]);
      } finally {
        try {
          process.kill(-grandchildPid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
    } finally {
      attachedChild.kill("SIGKILL");
      detachedChild.kill("SIGKILL");
      await Promise.all([
        new Promise((resolve) => attachedChild.once("exit", resolve)),
        new Promise((resolve) => detachedChild.once("exit", resolve)),
      ]);
    }
  });

  void it("allows legacy unknown turns without workerPgid only on win32 when PID is disjoint", () => {
    const decision = evaluateDaemonStopSafety({
      turns: [
        {
          sessionId: "sess_win",
          turnId: "turn_win",
          status: "unknown",
          ownerDaemonInstanceId: "dmn_old",
          workerPid: 8901,
        },
      ],
      currentDaemonInstanceId,
      activeInMemoryTurnIds: new Set(),
      processEnv: {
        ...baseEnv,
        platform: "win32",
        currentPgid: undefined,
      },
    });
    assert.equal(decision.allowed, true);
    assert.deepStrictEqual(decision.ignoredLegacyUnknownTurnIds, ["turn_win"]);
  });

  void it("parses Linux /proc/<pid>/stat strings including spaces and nested parentheses in comm", () => {
    const parsedNested = parseLinuxProcessStat(
      "1234 (my (worker) 1) S 100 200 200 0 -1 4194304 10 0 0 0 1 0 0 0 20 0 1 0 987654 1000 50\n",
    );
    assert.deepStrictEqual(parsedNested, {
      state: "S",
      ppid: 100,
      pgrp: 200,
      startTicks: 987654,
    });

    const parsedEmptyComm = parseLinuxProcessStat(
      "4321 () Z 1 4321 4321 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 42",
    );
    assert.deepStrictEqual(parsedEmptyComm, {
      state: "Z",
      ppid: 1,
      pgrp: 4321,
      startTicks: 42,
    });

    assert.equal(parseLinuxProcessStat(""), undefined);
    assert.equal(parseLinuxProcessStat("1234 (unclosed S 1 2 3"), undefined);
    assert.equal(
      parseLinuxProcessStat(
        "notpid (worker) S 1 2 3 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 10",
      ),
      undefined,
    );
    assert.equal(parseLinuxProcessStat("1234 (worker) S 1 2"), undefined);
  });
});
