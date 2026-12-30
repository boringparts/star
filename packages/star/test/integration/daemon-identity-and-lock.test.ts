import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import net from "node:net";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createStarClient,
  isStarClientError,
  StarClientError,
} from "@boringparts/star/client";
import {
  daemonHealthResponseSchema,
  daemonOwnerRecordSchema,
  daemonStatusResultSchema,
  LOCAL_IPC_PROTOCOL_VERSION,
} from "@star/protocol";

import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { sanitizeHostnameForNodeId } from "../../src/shared/node-config.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";
import {
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
} from "../support/test-harness.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 4000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function probeOwnerSocket(
  ownerSocketPath: string,
  timeoutMs = 500,
): Promise<{
  readonly alive: boolean;
  readonly raw?: string;
  readonly errorCode?: string;
}> {
  return await new Promise((resolve) => {
    const socket = net.connect(ownerSocketPath);
    let data = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve({ alive: false, errorCode: "ETIMEDOUT" });
      }
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      data += chunk;
    });
    socket.once("end", () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ alive: true, raw: data.trim() });
      }
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          alive: false,
          ...(error.code !== undefined ? { errorCode: error.code } : {}),
        });
      }
    });
  });
}

function spawnDaemonEntryDirect(options: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        path.join(packageRoot, "src", "daemon", "entry.ts"),
      ],
      {
        cwd: options.cwd,
        env: { ...options.env },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

void describe("Daemon lifetime owner lock, IPC v2 handshake payloads, and stable node identity", () => {
  void it(
    "holds a state-dir lifetime owner lock across STAR_SOCKET_PATH and symlink aliases so a second daemon cannot corrupt inflight turns or hijack another node's socket",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-lock-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "slk-"));
      const repoDir = path.join(rootDir, "repo");
      const realStateDir = path.join(rootDir, "real-state");
      const symlinkStateDir = path.join(rootDir, "link-state");
      const otherStateDir = path.join(rootDir, "other-state");
      const binDir = path.join(rootDir, "bin");
      const fakeCfgPath = path.join(rootDir, "fake.json");
      const socket1 = path.join(sockDir, "s1.sock");
      const socket2 = path.join(sockDir, "s2.sock");
      const homeDir = path.join(rootDir, "home");

      mkdirSync(repoDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      symlinkSync(realStateDir, symlinkStateDir);

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "lock@star.local"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "user.name", "Star Lock"], {
        cwd: repoDir,
      });
      writeFileSync(path.join(repoDir, "README.md"), "# lock test\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const turnStartedFile = path.join(rootDir, "turn-started.flag");
      const turnGateFile = path.join(rootDir, "turn-complete.gate");

      installFakeAcpBinaries({
        binDir,
        configPath: fakeCfgPath,
        installMcode: true,
      });
      writeFileSync(
        fakeCfgPath,
        JSON.stringify({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "hold-inflight",
              turnStartedFile,
              waitForFileBeforeTurnComplete: turnGateFile,
              resultText: "COMPLETED_SAFELY",
            },
          ],
        }),
        "utf8",
      );

      const sanitizedPath = buildIsolatedPathWithoutHarnesses(
        process.env.PATH,
        new Set(["codex", "opencode", "agy", "mcode"]),
        rootDir,
      );
      const baseEnv = sanitizeIsolatedBaseEnv(process.env, {
        PATH: [binDir, ...(sanitizedPath ? [sanitizedPath] : [])].join(
          path.delimiter,
        ),
        HOME: homeDir,
        STAR_FAKE_ACP_CONFIG: fakeCfgPath,
      });

      let daemon1Pid: number | undefined;

      t.after(async () => {
        if (daemon1Pid !== undefined && isPidAlive(daemon1Pid)) {
          try {
            process.kill(daemon1Pid, "SIGTERM");
            await waitForPidExit(daemon1Pid, 4000);
          } catch {
            // Already gone.
          }
          if (isPidAlive(daemon1Pid)) {
            try {
              process.kill(daemon1Pid, "SIGKILL");
              await waitForPidExit(daemon1Pid, 2000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      // Start Daemon 1 via the initially dangling symlink STAR_STATE_DIR.
      const env1 = {
        ...baseEnv,
        STAR_STATE_DIR: symlinkStateDir,
        STAR_SOCKET_PATH: socket1,
      };
      const conn1 = await ensureDaemonClient({ env: env1 });
      const health1Res = await conn1.client.healthz.$get();
      assert.equal(health1Res.status, 200);
      const health1 = daemonHealthResponseSchema.parse(await health1Res.json());
      daemon1Pid = health1.pid;
      assert.equal(health1.protocolVersion, LOCAL_IPC_PROTOCOL_VERSION);
      assert.ok(health1.daemonInstanceId.startsWith("dmn_"));

      const paths1 = resolveStarPaths(env1, homeDir);
      assert.equal(existsSync(realStateDir), true);
      assert.equal(health1.stateDirRealpathHash, paths1.stateDirRealpathHash);
      assert.equal(existsSync(paths1.ownerRecordPath), true);
      assert.equal(statSync(paths1.ownerRecordPath).mode & 0o077, 0);

      const ownerFile = daemonOwnerRecordSchema.parse(
        JSON.parse(readFileSync(paths1.ownerRecordPath, "utf8")),
      );
      assert.equal(ownerFile.pid, daemon1Pid);
      assert.equal(ownerFile.nodeId, health1.nodeId);
      assert.equal(ownerFile.daemonInstanceId, health1.daemonInstanceId);
      assert.equal(ownerFile.ipcEndpoint, socket1);

      const ownerProbe = await probeOwnerSocket(paths1.ownerSocketPath);
      assert.equal(ownerProbe.alive, true);
      const ownerFromSock = daemonOwnerRecordSchema.parse(
        JSON.parse(ownerProbe.raw ?? "{}"),
      );
      assert.equal(ownerFromSock.pid, daemon1Pid);
      assert.equal(ownerFromSock.ipcEndpoint, socket1);

      // Start an inflight turn on Daemon 1 and wait deterministically until harness starts it.
      const invokeRes = await conn1.client.v1.sessions.invoke.$post({
        json: {
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "hold-inflight",
        },
      });
      assert.equal(invokeRes.status, 201);
      const accepted = await invokeRes.json();

      const startWaitDeadline = Date.now() + 8_000;
      while (!existsSync(turnStartedFile) && Date.now() < startWaitDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(existsSync(turnStartedFile), true);

      // Queue two probes whose peers leave before the daemon can write its owner record.
      process.kill(daemon1Pid, "SIGSTOP");
      try {
        for (let i = 0; i < 2; i++) {
          const probe = await probeOwnerSocket(paths1.ownerSocketPath, 50);
          assert.equal(probe.errorCode, "ETIMEDOUT");
        }
      } finally {
        process.kill(daemon1Pid, "SIGCONT");
      }
      const nextProbe = await probeOwnerSocket(paths1.ownerSocketPath);
      assert.ok(nextProbe.raw, nextProbe.errorCode);
      assert.equal(
        daemonOwnerRecordSchema.parse(JSON.parse(nextProbe.raw)).pid,
        daemon1Pid,
      );

      // Reproduce findings §1.4: spawn a second daemon targeting the canonical realStateDir
      // with a DIFFERENT STAR_SOCKET_PATH and DIFFERENT TMPDIR.
      const envSameDirDiffSock = {
        ...baseEnv,
        STAR_STATE_DIR: realStateDir,
        STAR_SOCKET_PATH: socket2,
        TMPDIR: path.join(rootDir, "alt-tmp"),
      };
      mkdirSync(envSameDirDiffSock.TMPDIR, { recursive: true });
      const raceSameDir = await spawnDaemonEntryDirect({
        cwd: repoDir,
        env: envSameDirDiffSock,
      });
      assert.notEqual(raceSameDir.exitCode, 0);
      assert.match(raceSameDir.stderr, /STATE_DIR_ALREADY_MANAGED/u);
      assert.equal(existsSync(socket2), false);

      // Second client targeting the same stateDir with a different STAR_SOCKET_PATH while turn is `running`
      // must fail with STATE_DIR_ALREADY_MANAGED and must NOT flip the inflight turn to `unknown`.
      const secondSockClient = createStarClient({
        env: envSameDirDiffSock,
        cwd: repoDir,
      });
      await assert.rejects(
        () => secondSockClient.listSessions({ allRepos: true }),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "node_conflict" &&
          err.code === "STATE_DIR_ALREADY_MANAGED" &&
          err.details?.ownerIpcEndpoint === socket1 &&
          err.details?.pid === daemon1Pid,
      );
      assert.equal(existsSync(socket2), false);

      // Verify inflight turn on Daemon 1 remained `running` (NOT flipped to `unknown`!)
      // and appears in GET /v1/daemon/status stopBlockers.
      const duringRes = await conn1.client.v1.turns[":turnId"].status.$get({
        param: { turnId: accepted.turn.turnId },
      });
      assert.equal(duringRes.status, 200);
      assert.equal((await duringRes.json()).turn.status, "running");

      const statusDuringTurnRes = await conn1.client.v1.daemon.status.$get();
      assert.equal(statusDuringTurnRes.status, 200);
      const statusDuringTurn = daemonStatusResultSchema.parse(
        await statusDuringTurnRes.json(),
      );
      assert.equal(statusDuringTurn.runtime?.activeTurnsCount, 1);
      assert.equal(statusDuringTurn.runtime?.ownerWriteFailuresCount, 2);
      assert.match(
        statusDuringTurn.runtime?.lastOwnerWriteErrorCode ?? "",
        /^(?:EPIPE|ECONNRESET)$/u,
      );
      assert.equal(
        statusDuringTurn.runtime?.stopBlockers.some(
          (b) => b.turnId === accepted.turn.turnId && b.status === "running",
        ),
        true,
      );

      // Release the harness gate so the inflight turn settles normally as `completed`.
      writeFileSync(turnGateFile, "go\n", "utf8");

      // Reproduce cross-node socket collision: different STAR_STATE_DIR with SAME STAR_SOCKET_PATH.
      const socket1InoBefore = statSync(socket1).ino;
      const envDiffDirSameSock = {
        ...baseEnv,
        STAR_STATE_DIR: otherStateDir,
        STAR_SOCKET_PATH: socket1,
      };
      const raceDiffDir = await spawnDaemonEntryDirect({
        cwd: repoDir,
        env: envDiffDirSameSock,
      });
      assert.notEqual(raceDiffDir.exitCode, 0);
      assert.match(raceDiffDir.stderr, /SOCKET_OWNED_BY_OTHER_NODE/u);
      assert.equal(statSync(socket1).ino, socket1InoBefore);
      assert.equal(existsSync(path.join(otherStateDir, "star.sqlite")), false);
      const otherPaths = resolveStarPaths(envDiffDirSameSock, homeDir);
      assert.equal(existsSync(otherPaths.ownerSocketPath), false);

      // Wait for the inflight turn on Daemon 1 to settle normally as `completed`.
      const waitRes = await conn1.client.v1.turns.wait.$post({
        json: {
          targets: [accepted.turn.turnId],
          mode: "all",
          timeoutMs: 10_000,
        },
      });
      assert.equal(waitRes.status, 200);
      const waited = await waitRes.json();
      assert.equal(waited.satisfied, true);
      assert.equal(waited.turns[0]?.status, "completed");
      assert.equal(waited.turns[0]?.resultText, "COMPLETED_SAFELY");

      // Check GET /v1/daemon/status payload.
      const closeRes = await conn1.client.v1.sessions[":sessionId"].close.$post(
        {
          param: { sessionId: accepted.session.sessionId },
          json: {},
        },
      );
      assert.equal(closeRes.status, 200);

      const statusRes = await conn1.client.v1.daemon.status.$get();
      assert.equal(statusRes.status, 200);
      const daemonStatus = daemonStatusResultSchema.parse(
        await statusRes.json(),
      );
      assert.equal(daemonStatus.running, true);
      assert.equal(daemonStatus.pid, daemon1Pid);
      assert.equal(daemonStatus.nodeId, health1.nodeId);
      assert.equal(daemonStatus.daemonInstanceId, health1.daemonInstanceId);

      // Graceful shutdown removes daemon.owner.json and ownerSocketPath.
      process.kill(daemon1Pid, "SIGTERM");
      assert.equal(await waitForPidExit(daemon1Pid, 4000), true);
      daemon1Pid = undefined;
      assert.equal(existsSync(paths1.ownerRecordPath), false);
      assert.equal(existsSync(paths1.ownerSocketPath), false);
      assert.equal(existsSync(socket1), false);

      // Concurrent startup race across nested symlinked stateDir alias vs realParent with different STAR_SOCKET_PATH:
      // ownerServer responds immediately with pid/daemonInstanceId/ipcEndpoint/stateDirRealpathHash even during startup,
      // so one wins and the other fails deterministically with STATE_DIR_ALREADY_MANAGED (never exiting 0 silently).
      const raceRealParent = path.join(rootDir, "a", "b", "real-parent");
      mkdirSync(raceRealParent, { recursive: true });
      const raceAliasParent = path.join(rootDir, "alias-parent");
      symlinkSync(raceRealParent, raceAliasParent);
      symlinkSync(
        "../shared-race-state",
        path.join(raceRealParent, "state-link"),
      );

      const raceSockA = path.join(sockDir, "race-a.sock");
      const raceSockB = path.join(sockDir, "race-b.sock");
      const raceEnvA = {
        ...baseEnv,
        STAR_STATE_DIR: path.join(raceAliasParent, "state-link"),
        STAR_SOCKET_PATH: raceSockA,
      };
      const raceEnvB = {
        ...baseEnv,
        STAR_STATE_DIR: path.join(raceRealParent, "state-link"),
        STAR_SOCKET_PATH: raceSockB,
      };

      const raceCliPrefix = [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        path.join(packageRoot, "src", "cli.ts"),
      ];
      const [raceResA, raceResB] = await Promise.all([
        spawnCliProcess({
          executable: process.execPath,
          prefix: raceCliPrefix,
          args: ["daemon", "start"],
          cwd: repoDir,
          env: raceEnvA,
        }),
        spawnCliProcess({
          executable: process.execPath,
          prefix: raceCliPrefix,
          args: ["daemon", "start"],
          cwd: repoDir,
          env: raceEnvB,
        }),
      ]);
      const racePair = [raceResA, raceResB];
      const winners = racePair.filter((r) => r.exitCode === 0);
      const losers = racePair.filter((r) => r.exitCode !== 0);
      assert.equal(winners.length, 1);
      assert.equal(losers.length, 1);
      const winnerData = JSON.parse(winners[0]!.stdout).data as {
        readonly pid: number;
        readonly daemonInstanceId: string;
        readonly ipcEndpoint: string;
        readonly stateDirRealpathHash: string;
        readonly stateDirRealpath: string;
      };
      daemon1Pid = winnerData.pid;
      assert.equal(
        winnerData.stateDirRealpath.endsWith(
          path.join("a", "b", "shared-race-state"),
        ),
        true,
      );
      assert.equal(existsSync(path.join(rootDir, "shared-race-state")), false);
      const loserErr = JSON.parse(losers[0]!.stderr) as {
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly pid?: number;
          readonly daemonInstanceId?: string;
          readonly ownerIpcEndpoint?: string;
        };
      };
      assert.equal(losers[0]!.exitCode, 1);
      assert.equal(loserErr.variant, "nodeConflict");
      assert.equal(loserErr.data.code, "STATE_DIR_ALREADY_MANAGED");
      assert.equal(loserErr.data.pid, winnerData.pid);
      assert.equal(loserErr.data.daemonInstanceId, winnerData.daemonInstanceId);
      assert.equal(loserErr.data.ownerIpcEndpoint, winnerData.ipcEndpoint);
    },
  );

  void it("refuses to claim the state directory when the owner probe cannot establish absence", async (t) => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-owner-"));
    const env = sanitizeIsolatedBaseEnv(process.env, {
      HOME: rootDir,
      STAR_STATE_DIR: path.join(rootDir, "state"),
      STAR_SOCKET_PATH: path.join(rootDir, "main.sock"),
    });
    const { ownerSocketPath, stateDir } = resolveStarPaths(env, rootDir);
    mkdirSync(path.dirname(ownerSocketPath), { recursive: true, mode: 0o700 });
    // ELOOP is deterministic even for root, unlike a permission-denied socket.
    symlinkSync(ownerSocketPath, ownerSocketPath);
    t.after(() => {
      rmSync(ownerSocketPath, { force: true });
      rmSync(rootDir, { recursive: true, force: true });
    });
    const sdk = createStarClient({ env, cwd: rootDir });
    for (const request of [
      () => sdk.getDaemonStatus(),
      () => sdk.startDaemon(),
    ]) {
      await assert.rejects(
        request,
        (error: unknown) =>
          isStarClientError(error) &&
          error.code === "STATE_DIR_ALREADY_MANAGED",
      );
    }
    assert.equal(readlinkSync(ownerSocketPath), ownerSocketPath);
    assert.equal(existsSync(stateDir), false);
  });

  void it(
    "generates cwd-independent nodeIds for same-named repos, preserves identity across restarts, and rejects conflicting STAR_NODE_NAME",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-id-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "sid-"));
      const homeDir = path.join(rootDir, "home");
      const repoParentA = path.join(rootDir, "ws-a", "same-repo");
      const repoParentB = path.join(rootDir, "ws-b", "same-repo");
      const stateA = path.join(rootDir, "state-a");
      const stateB = path.join(rootDir, "state-b");
      const sockA = path.join(sockDir, "a.sock");
      const sockB = path.join(sockDir, "b.sock");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(repoParentA, { recursive: true });
      mkdirSync(repoParentB, { recursive: true });

      const baseEnv = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
      });
      delete baseEnv.STAR_NODE_NAME;

      const pids: number[] = [];
      t.after(async () => {
        for (const pid of pids) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
              await waitForPidExit(pid, 3000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const expectedPrefix = sanitizeHostnameForNodeId(hostname());

      // Node A initialized without STAR_NODE_NAME from repoParentA.
      const connA1 = await ensureDaemonClient({
        env: { ...baseEnv, STAR_STATE_DIR: stateA, STAR_SOCKET_PATH: sockA },
      });
      const healthA1 = daemonHealthResponseSchema.parse(
        await (await connA1.client.healthz.$get()).json(),
      );
      pids.push(healthA1.pid);
      assert.equal(healthA1.nodeId.includes("same-repo"), false);
      assert.ok(healthA1.nodeId.startsWith(`${expectedPrefix}-`));

      // Node B initialized without STAR_NODE_NAME from repoParentB (same repo name -> distinct nodeId).
      const connB = await ensureDaemonClient({
        env: { ...baseEnv, STAR_STATE_DIR: stateB, STAR_SOCKET_PATH: sockB },
      });
      const healthB = daemonHealthResponseSchema.parse(
        await (await connB.client.healthz.$get()).json(),
      );
      pids.push(healthB.pid);
      assert.notEqual(healthA1.nodeId, healthB.nodeId);

      // Stop Node A, restart from a different cwd -> nodeId stays identical.
      process.kill(healthA1.pid, "SIGTERM");
      assert.equal(await waitForPidExit(healthA1.pid, 4000), true);

      // Direct spawn with conflicting STAR_NODE_NAME on initialized node A must be rejected without mutating nodeId!
      const conflictSpawn = await spawnDaemonEntryDirect({
        cwd: repoParentB,
        env: {
          ...baseEnv,
          STAR_STATE_DIR: stateA,
          STAR_SOCKET_PATH: sockA,
          STAR_NODE_NAME: "attempted-rename",
        },
      });
      assert.notEqual(conflictSpawn.exitCode, 0);
      assert.match(conflictSpawn.stderr, /NODE_IDENTITY_CONFLICT/u);

      // Restart normally without STAR_NODE_NAME -> original nodeId preserved.
      const connA2 = await ensureDaemonClient({
        env: { ...baseEnv, STAR_STATE_DIR: stateA, STAR_SOCKET_PATH: sockA },
      });
      const healthA2 = daemonHealthResponseSchema.parse(
        await (await connA2.client.healthz.$get()).json(),
      );
      pids.push(healthA2.pid);
      assert.equal(healthA2.nodeId, healthA1.nodeId);
    },
  );

  void it(
    "implements passive zero-side-effect SDK getDaemonStatus, shared-lifecycle concurrent startDaemon, protocol handshake, and shutdown handoff",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sdk-daemon-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "ssd-"));
      const homeDir = path.join(rootDir, "home");
      const repoDir = path.join(rootDir, "repo");
      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const sockPath = path.join(sockDir, "main.sock");
      const probeMarkerPath = path.join(rootDir, "harness-probed.txt");
      const binDir = path.join(rootDir, "bin");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(binDir, { recursive: true });

      // Put a canary `mcode` script that writes a marker if ever probed.
      const canaryPath = path.join(binDir, "mcode");
      writeFileSync(
        canaryPath,
        `#!/bin/sh\necho probed >> "${probeMarkerPath}"\nexit 1\n`,
        { encoding: "utf8", mode: 0o755 },
      );

      const env = sanitizeIsolatedBaseEnv(process.env, {
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        HOME: homeDir,
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        STAR_SOCKET_PATH: sockPath,
        STAR_NODE_NAME: "sdk-daemon-node",
      });

      const pidsToStop: number[] = [];
      t.after(async () => {
        for (const pid of pidsToStop) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
              await waitForPidExit(pid, 3000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      // 1. STAR_MANAGED blocks getDaemonStatus & startDaemon with zero side effects.
      assert.throws(
        () =>
          createStarClient({
            env: { ...env, STAR_MANAGED: "1" },
            cwd: repoDir,
          }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "managed_forbidden",
      );
      const mutableEnv: Record<string, string | undefined> = { ...env };
      const dynamicManagedSdk = createStarClient({
        env: mutableEnv,
        cwd: repoDir,
      });
      mutableEnv.STAR_MANAGED = "1";
      await assert.rejects(
        () => dynamicManagedSdk.getDaemonStatus(),
        (err: unknown) =>
          isStarClientError(err) && err.category === "managed_forbidden",
      );
      await assert.rejects(
        () => dynamicManagedSdk.startDaemon(),
        (err: unknown) =>
          isStarClientError(err) && err.category === "managed_forbidden",
      );
      assert.equal(existsSync(stateDir), false);

      // 2. Passive getDaemonStatus when not running creates nothing (no stateDir, SQLite, worktrees, or harness probes).
      const sdk = createStarClient({ env, cwd: repoDir });
      const stopped = await sdk.getDaemonStatus();
      assert.equal(stopped.status, "not_running");
      assert.equal(stopped.running, false);
      assert.equal(stopped.nodeId, undefined);
      assert.equal(existsSync(stateDir), false);
      assert.equal(existsSync(worktreesDir), false);
      assert.equal(existsSync(sockPath), false);
      assert.equal(existsSync(probeMarkerPath), false);

      // 3. Concurrent startDaemon + normal listSessions converge on a single owner daemon.
      const [startedA, startedB, sessionsRes] = await Promise.all([
        sdk.startDaemon(),
        sdk.startDaemon(),
        sdk.listSessions({ allRepos: true }),
      ]);
      assert.deepStrictEqual(sessionsRes.items, []);
      assert.equal(startedA.running, true);
      assert.equal(startedB.running, true);
      assert.ok(startedA.pid !== undefined);
      assert.equal(startedA.pid, startedB.pid);
      assert.equal(startedA.daemonInstanceId, startedB.daemonInstanceId);
      assert.equal(startedA.nodeId, "sdk-daemon-node");
      pidsToStop.push(startedA.pid);

      // Calling startDaemon again on existing compatible daemon reuses it and reports alreadyRunning: true.
      const reused = await sdk.startDaemon();
      assert.equal(reused.pid, startedA.pid);
      assert.equal(reused.alreadyRunning, true);

      // getDaemonStatus while running reports pid, instanceId, nodeId, config summary, and runtime info.
      const running = await sdk.getDaemonStatus();
      assert.equal(running.status, "running");
      assert.equal(running.running, true);
      assert.equal(running.pid, startedA.pid);
      assert.equal(running.daemonInstanceId, startedA.daemonInstanceId);
      assert.equal(running.nodeId, "sdk-daemon-node");
      assert.equal(running.config.archiveMode, "local_only");
      assert.equal(running.runtime?.openSessionsCount, 0);
      assert.equal(running.runtime?.ownerWriteFailuresCount, 0);
      assert.equal(running.runtime?.lastOwnerWriteErrorCode, undefined);

      // 4. Same stateDir + different STAR_SOCKET_PATH -> STATE_DIR_ALREADY_MANAGED on both status & start.
      const altSockClient = createStarClient({
        env: { ...env, STAR_SOCKET_PATH: path.join(sockDir, "alt.sock") },
        cwd: repoDir,
      });
      for (const fn of [
        () => altSockClient.getDaemonStatus(),
        () => altSockClient.startDaemon(),
      ]) {
        await assert.rejects(
          fn,
          (err: unknown) =>
            err instanceof StarClientError &&
            err.category === "node_conflict" &&
            err.code === "STATE_DIR_ALREADY_MANAGED" &&
            err.details?.ownerIpcEndpoint === sockPath &&
            err.details?.pid === startedA.pid,
        );
      }

      // 5. Different stateDir + same STAR_SOCKET_PATH -> SOCKET_OWNED_BY_OTHER_NODE without unlinking sockPath.
      const sockInode = statSync(sockPath).ino;
      const otherStateDir = path.join(rootDir, "other-state-sdk");
      const otherNodeClient = createStarClient({
        env: { ...env, STAR_STATE_DIR: otherStateDir },
        cwd: repoDir,
      });
      for (const fn of [
        () => otherNodeClient.getDaemonStatus(),
        () => otherNodeClient.startDaemon(),
      ]) {
        await assert.rejects(
          fn,
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "node_conflict" &&
            err.code === "SOCKET_OWNED_BY_OTHER_NODE",
        );
      }
      assert.equal(statSync(sockPath).ino, sockInode);
      assert.equal(existsSync(otherStateDir), false);

      // 6. Stop daemon, then verify shutdown handoff and external socket error states.
      process.kill(startedA.pid, "SIGTERM");
      assert.equal(await waitForPidExit(startedA.pid, 4000), true);

      // 6a. Protocol incompatible (legacy v1 missing protocolVersion, v2 from 0.1.x, & mismatched protocolVersion=99).
      const protoSock = path.join(sockDir, "proto.sock");
      const protoState = path.join(rootDir, "proto-state");
      let healthBody: Record<string, unknown> = {
        status: "ok",
        pid: process.pid,
        nodeId: "legacy-node",
      };
      const protoServer = http.createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(healthBody));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        protoServer.listen(protoSock, resolve),
      );
      const protoClient = createStarClient({
        env: {
          ...env,
          STAR_STATE_DIR: protoState,
          STAR_SOCKET_PATH: protoSock,
        },
      });
      try {
        for (const payload of [
          { status: "ok", pid: process.pid, nodeId: "legacy-node" },
          {
            status: "ok",
            protocolVersion: 2,
            pid: process.pid,
            nodeId: "v01-node",
            daemonInstanceId: "dmn_v01",
            stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
          },
          {
            status: "ok",
            protocolVersion: 99,
            pid: process.pid,
            nodeId: "future-node",
            daemonInstanceId: "dmn_future",
            stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
          },
        ]) {
          healthBody = payload;
          for (const fn of [
            () => protoClient.getDaemonStatus(),
            () => protoClient.startDaemon(),
          ]) {
            await assert.rejects(
              fn,
              (err: unknown) =>
                isStarClientError(err) &&
                err.category === "node_conflict" &&
                err.code === "PROTOCOL_INCOMPATIBLE" &&
                err.message.includes("star daemon restart"),
            );
          }
        }
        assert.equal(existsSync(protoSock), true);
        assert.equal(existsSync(protoState), false);
      } finally {
        await new Promise<void>((resolve) =>
          protoServer.close(() => resolve()),
        );
      }

      // 6b. Non-star listener occupying socket -> SOCKET_OCCUPIED_NON_STAR.
      const nonStarSock = path.join(sockDir, "nonstar.sock");
      const nonStarState = path.join(rootDir, "nonstar-state");
      const nonStarServer = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ service: "unrelated" }));
      });
      await new Promise<void>((resolve) =>
        nonStarServer.listen(nonStarSock, resolve),
      );
      const nonStarClient = createStarClient({
        env: {
          ...env,
          STAR_STATE_DIR: nonStarState,
          STAR_SOCKET_PATH: nonStarSock,
        },
      });
      try {
        for (const fn of [
          () => nonStarClient.getDaemonStatus(),
          () => nonStarClient.startDaemon(),
        ]) {
          await assert.rejects(
            fn,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "node_conflict" &&
              err.code === "SOCKET_OCCUPIED_NON_STAR",
          );
        }
        assert.equal(existsSync(nonStarSock), true);
        assert.equal(existsSync(nonStarState), false);
      } finally {
        await new Promise<void>((resolve) =>
          nonStarServer.close(() => resolve()),
        );
      }

      // 6c. Unresponsive endpoint (hangs without replying) -> DAEMON_UNRESPONSIVE.
      const hangSock = path.join(sockDir, "hang.sock");
      const hangState = path.join(rootDir, "hang-state");
      const hangSockets = new Set<net.Socket>();
      const hangServer = net.createServer((sock) => {
        hangSockets.add(sock);
        sock.once("close", () => hangSockets.delete(sock));
      });
      await new Promise<void>((resolve) =>
        hangServer.listen(hangSock, resolve),
      );
      const hangSockInode = statSync(hangSock).ino;
      const hangPaths = resolveStarPaths(
        { ...env, STAR_STATE_DIR: hangState, STAR_SOCKET_PATH: hangSock },
        homeDir,
      );
      const hangClient = createStarClient({
        env: { ...env, STAR_STATE_DIR: hangState, STAR_SOCKET_PATH: hangSock },
      });
      try {
        for (const fn of [
          () => hangClient.getDaemonStatus(),
          () => hangClient.startDaemon(),
        ]) {
          await assert.rejects(
            fn,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "transport_failed" &&
              err.code === "DAEMON_UNRESPONSIVE",
          );
        }
        assert.equal(existsSync(hangSock), true);
        assert.equal(statSync(hangSock).ino, hangSockInode);
        assert.equal(existsSync(path.join(hangState, "star.sqlite")), false);
        assert.equal(existsSync(hangPaths.ownerSocketPath), false);
      } finally {
        for (const s of hangSockets) {
          s.destroy();
        }
        await new Promise<void>((resolve) => hangServer.close(() => resolve()));
      }

      // 6c-2. Invalid STAR_NODE_NAME="bad name" is rejected cleanly by SDK without creating state.
      const invalidNameState = path.join(rootDir, "invalid-name-state");
      const invalidNameClient = createStarClient({
        env: {
          ...env,
          STAR_STATE_DIR: invalidNameState,
          STAR_NODE_NAME: "bad name",
        },
        cwd: repoDir,
      });
      for (const fn of [
        () => invalidNameClient.getDaemonStatus(),
        () => invalidNameClient.startDaemon(),
      ]) {
        await assert.rejects(
          fn,
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_NODE_NAME",
        );
      }
      assert.equal(existsSync(invalidNameState), false);

      // 6c-3. Rich status fallback only applies on HTTP 404 (not 5xx, invalid schema, or timeout).
      const richStubSock = path.join(sockDir, "rich-stub.sock");
      const richStubState = path.join(rootDir, "rich-stub-state");
      const richStubPaths = resolveStarPaths(
        {
          ...env,
          STAR_STATE_DIR: richStubState,
          STAR_SOCKET_PATH: richStubSock,
        },
        homeDir,
      );
      let richStatusMode: "404" | "503" | "invalid_schema" | "hang" = "404";
      const hangingStatusResponses = new Set<http.ServerResponse>();
      const richStubServer = http.createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "stub-v2-node",
              daemonInstanceId: "dmn_stub_v2",
              stateDirRealpathHash: richStubPaths.stateDirRealpathHash,
              shuttingDown: false,
              configState: "ok",
            }),
          );
          return;
        }
        if (req.url === "/v1/daemon/status") {
          if (richStatusMode === "404") {
            res.writeHead(404);
            res.end();
            return;
          }
          if (richStatusMode === "503") {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "backend unavailable" }));
            return;
          }
          if (richStatusMode === "invalid_schema") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ invalid: "payload" }));
            return;
          }
          hangingStatusResponses.add(res);
          res.once("close", () => hangingStatusResponses.delete(res));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        richStubServer.listen(richStubSock, resolve),
      );
      const richStubClient = createStarClient({
        env: {
          ...env,
          STAR_STATE_DIR: richStubState,
          STAR_SOCKET_PATH: richStubSock,
          STAR_NODE_NAME: "stub-v2-node",
        },
        cwd: repoDir,
      });
      try {
        richStatusMode = "404";
        const fallbackStatus = await richStubClient.getDaemonStatus();
        assert.equal(fallbackStatus.running, true);
        assert.equal(fallbackStatus.nodeId, "stub-v2-node");

        richStatusMode = "503";
        await assert.rejects(
          () => richStubClient.getDaemonStatus(),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "transport_failed" &&
            err.code === "DAEMON_UNRESPONSIVE",
        );

        richStatusMode = "invalid_schema";
        await assert.rejects(
          () => richStubClient.getDaemonStatus(),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_response" &&
            err.code === "INVALID_RESPONSE_SCHEMA",
        );

        richStatusMode = "hang";
        const { probeDaemonStatus } =
          await import("../../src/rpc/ensure-daemon.ts");
        await assert.rejects(
          () =>
            probeDaemonStatus({
              env: {
                ...env,
                STAR_STATE_DIR: richStubState,
                STAR_SOCKET_PATH: richStubSock,
                STAR_NODE_NAME: "stub-v2-node",
              },
              probeTimeoutMs: 250,
            }),
          (err: unknown) =>
            err !== null &&
            typeof err === "object" &&
            "code" in err &&
            err.code === "DAEMON_UNRESPONSIVE",
        );
      } finally {
        for (const res of hangingStatusResponses) {
          res.destroy();
        }
        await new Promise<void>((resolve) =>
          richStubServer.close(() => resolve()),
        );
      }

      // 6d. Graceful shutdown handoff: startDaemon waits until a draining owner lock releases before starting cleanly,
      // and restarts after SIGTERM with a new pid/instanceId and preserved nodeId.
      const sdkPaths = resolveStarPaths(env, homeDir);
      mkdirSync(path.dirname(sdkPaths.ownerSocketPath), {
        recursive: true,
        mode: 0o700,
      });
      const drainingRecord = daemonOwnerRecordSchema.parse({
        pid: process.pid,
        nodeId: "sdk-daemon-node",
        daemonInstanceId: "dmn_draining",
        ipcEndpoint: sdkPaths.ipcEndpoint,
        stateDirRealpath: sdkPaths.stateDirRealpath,
        stateDirRealpathHash: sdkPaths.stateDirRealpathHash,
        protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
        startedAt: new Date().toISOString(),
        shuttingDown: true,
      });
      const drainingOwnerServer = net.createServer((sock) => {
        sock.end(`${JSON.stringify(drainingRecord)}\n`);
      });
      await new Promise<void>((resolve) =>
        drainingOwnerServer.listen(sdkPaths.ownerSocketPath, resolve),
      );
      let ownerReleasedAt = Number.POSITIVE_INFINITY;
      let releaseTimer: ReturnType<typeof setTimeout> | undefined;
      const handedOff = await (async () => {
        try {
          releaseTimer = setTimeout(() => {
            ownerReleasedAt = Date.now();
            drainingOwnerServer.close();
          }, 220);
          return await sdk.startDaemon();
        } finally {
          if (releaseTimer !== undefined) {
            clearTimeout(releaseTimer);
          }
          if (drainingOwnerServer.listening) {
            await new Promise<void>((resolve) =>
              drainingOwnerServer.close(() => resolve()),
            );
          }
        }
      })();
      assert.ok(Date.now() >= ownerReleasedAt);
      assert.ok(handedOff.pid !== undefined);
      pidsToStop.push(handedOff.pid);
      assert.equal(handedOff.nodeId, "sdk-daemon-node");

      process.kill(handedOff.pid, "SIGTERM");
      assert.equal(await waitForPidExit(handedOff.pid, 4000), true);
      const restarted = await sdk.startDaemon();
      assert.ok(restarted.pid !== undefined);
      pidsToStop.push(restarted.pid);
      assert.notEqual(restarted.pid, handedOff.pid);
      assert.notEqual(restarted.daemonInstanceId, handedOff.daemonInstanceId);
      assert.equal(restarted.nodeId, "sdk-daemon-node");
    },
  );

  void it(
    "drives star daemon status and start across independent terminal processes with clean help, distinct error variants, and zero unexpected processes",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-cli-daemon-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "scd-"));
      const homeDir = path.join(rootDir, "home");
      const term1Cwd = path.join(rootDir, "term1", "shared-repo");
      const term2Cwd = path.join(rootDir, "term2", "other-dir");
      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const sockPath = path.join(sockDir, "cli.sock");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(term1Cwd, { recursive: true });
      mkdirSync(term2Cwd, { recursive: true });

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        STAR_SOCKET_PATH: sockPath,
      });
      delete env.STAR_NODE_NAME;

      const pidsToStop: number[] = [];
      t.after(async () => {
        for (const pid of pidsToStop) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
              await waitForPidExit(pid, 3000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const cliPrefix = [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        path.join(packageRoot, "src", "cli.ts"),
      ];

      // 1. Help & schema discovery expose zero internal jargon.
      const helpLeakPattern =
        /(v3 envelope|v3 jsonl|local sse|process-group|nativepayload|sqlite|outbox|fake|star_test|healthz|realpath)/iu;
      for (const helpArgs of [
        ["daemon", "--help"],
        ["daemon", "status", "--help"],
        ["daemon", "start", "--help"],
      ]) {
        const helpRes = await runSourceCliCommand({
          args: helpArgs,
          cwd: term1Cwd,
          env,
        });
        assert.equal(helpRes.exitCode, 0, helpRes.stderr);
        assert.equal(helpLeakPattern.test(helpRes.stdout), false);
      }

      // 2. Managed guard blocks daemon status & start with zero side effects.
      for (const cmd of ["status", "start"]) {
        const managedRes = await spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args: ["daemon", cmd],
          cwd: term1Cwd,
          env: { ...env, STAR_MANAGED: "1" },
        });
        assert.equal(managedRes.exitCode, 1);
        assert.equal(managedRes.stdout, "");
        assert.equal(JSON.parse(managedRes.stderr).variant, "managedForbidden");
      }
      assert.equal(existsSync(stateDir), false);

      // 3. Passive `star daemon status` when stopped exits 0 and initializes nothing.
      const stoppedCli = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["daemon", "status"],
        cwd: term1Cwd,
        env,
      });
      assert.equal(stoppedCli.exitCode, 0, stoppedCli.stderr);
      const stoppedBody = JSON.parse(stoppedCli.stdout) as {
        readonly variant: string;
        readonly data: {
          readonly status: string;
          readonly running: boolean;
        };
      };
      assert.equal(stoppedBody.variant, "notRunning");
      assert.equal(stoppedBody.data.status, "not_running");
      assert.equal(stoppedBody.data.running, false);
      assert.equal(existsSync(stateDir), false);
      assert.equal(existsSync(worktreesDir), false);
      assert.equal(existsSync(sockPath), false);

      // 4. Two independent terminal processes starting concurrently yield a single daemon PID and cwd-independent nodeId.
      const [start1, start2] = await Promise.all([
        spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args: ["daemon", "start"],
          cwd: term1Cwd,
          env,
        }),
        spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args: ["daemon", "start"],
          cwd: term2Cwd,
          env,
        }),
      ]);
      assert.equal(start1.exitCode, 0, start1.stderr);
      assert.equal(start2.exitCode, 0, start2.stderr);
      const s1Data = JSON.parse(start1.stdout).data as {
        readonly pid: number;
        readonly nodeId: string;
        readonly daemonInstanceId: string;
      };
      const s2Data = JSON.parse(start2.stdout).data as {
        readonly pid: number;
        readonly nodeId: string;
        readonly daemonInstanceId: string;
      };
      pidsToStop.push(s1Data.pid);
      assert.equal(s1Data.pid, s2Data.pid);
      assert.equal(s1Data.nodeId, s2Data.nodeId);
      assert.equal(s1Data.daemonInstanceId, s2Data.daemonInstanceId);
      assert.equal(s1Data.nodeId.includes("shared-repo"), false);
      assert.equal(s1Data.nodeId.includes("other-dir"), false);

      // 5. Running `star daemon status` in text and json modes reports identity & config.
      const runningText = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["daemon", "status", "--output", "text"],
        cwd: term2Cwd,
        env,
      });
      assert.equal(runningText.exitCode, 0, runningText.stderr);
      assert.match(
        runningText.stdout,
        new RegExp(`pid=${String(s1Data.pid)}`, "u"),
      );
      assert.match(runningText.stdout, new RegExp(s1Data.nodeId, "u"));
      assert.match(runningText.stdout, /local_only/u);

      // 6. Conflicting terminal invocations report exact failure variants without spawning extras.
      const diffSockCli = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["daemon", "status"],
        cwd: term2Cwd,
        env: { ...env, STAR_SOCKET_PATH: path.join(sockDir, "other.sock") },
      });
      assert.equal(diffSockCli.exitCode, 1);
      const diffSockErr = JSON.parse(diffSockCli.stderr) as {
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly ownerIpcEndpoint?: string;
        };
      };
      assert.equal(diffSockErr.variant, "nodeConflict");
      assert.equal(diffSockErr.data.code, "STATE_DIR_ALREADY_MANAGED");
      assert.equal(diffSockErr.data.ownerIpcEndpoint, sockPath);

      const renameCli = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["daemon", "status"],
        cwd: term2Cwd,
        env: { ...env, STAR_NODE_NAME: "wrong-name" },
      });
      assert.equal(renameCli.exitCode, 1);
      assert.equal(JSON.parse(renameCli.stderr).variant, "nodeConflict");
      assert.equal(
        JSON.parse(renameCli.stderr).data.code,
        "NODE_IDENTITY_CONFLICT",
      );

      const otherStateCli = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["daemon", "status"],
        cwd: term2Cwd,
        env: { ...env, STAR_STATE_DIR: path.join(rootDir, "other-state") },
      });
      assert.equal(otherStateCli.exitCode, 1);
      assert.equal(JSON.parse(otherStateCli.stderr).variant, "addressInUse");
      assert.equal(
        JSON.parse(otherStateCli.stderr).data.code,
        "SOCKET_OWNED_BY_OTHER_NODE",
      );

      // 7. Protocol incompatible mock via CLI reports `protocolIncompatible` + actionable message.
      const legacySock = path.join(sockDir, "legacy.sock");
      const legacyState = path.join(rootDir, "legacy-state");
      const legacyServer = http.createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              pid: process.pid,
              nodeId: "legacy-node",
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        legacyServer.listen(legacySock, resolve),
      );
      try {
        const legacyCli = await spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args: ["daemon", "status"],
          cwd: term1Cwd,
          env: {
            ...env,
            STAR_STATE_DIR: legacyState,
            STAR_SOCKET_PATH: legacySock,
          },
        });
        assert.equal(legacyCli.exitCode, 1);
        const legacyErr = JSON.parse(legacyCli.stderr) as {
          readonly variant: string;
          readonly data: {
            readonly code: string;
            readonly recommendedAction?: string;
          };
        };
        assert.equal(legacyErr.variant, "protocolIncompatible");
        assert.equal(legacyErr.data.code, "PROTOCOL_INCOMPATIBLE");
        assert.match(
          legacyErr.data.recommendedAction ?? "",
          /restart|stop|upgrade/iu,
        );
        assert.equal(existsSync(legacyState), false);
      } finally {
        await new Promise<void>((resolve) =>
          legacyServer.close(() => resolve()),
        );
      }

      // 8. Unresponsive socket via CLI (`daemon status` & `daemon start`) reports `unresponsive`
      // without unlinking hang.sock or spawning any daemon process.
      const hangCliSock = path.join(sockDir, "hang-cli.sock");
      const hangCliState = path.join(rootDir, "hang-cli-state");
      const hangCliSockets = new Set<net.Socket>();
      const hangCliServer = net.createServer((sock) => {
        hangCliSockets.add(sock);
        sock.once("close", () => hangCliSockets.delete(sock));
      });
      await new Promise<void>((resolve) =>
        hangCliServer.listen(hangCliSock, resolve),
      );
      const hangCliInode = statSync(hangCliSock).ino;
      const hangCliPaths = resolveStarPaths(
        {
          ...env,
          STAR_STATE_DIR: hangCliState,
          STAR_SOCKET_PATH: hangCliSock,
        },
        homeDir,
      );
      try {
        for (const subcmd of ["status", "start"]) {
          const hangCli = await spawnCliProcess({
            executable: process.execPath,
            prefix: cliPrefix,
            args: ["daemon", subcmd],
            cwd: term1Cwd,
            env: {
              ...env,
              STAR_STATE_DIR: hangCliState,
              STAR_SOCKET_PATH: hangCliSock,
            },
          });
          assert.equal(hangCli.exitCode, 1);
          const hangErr = JSON.parse(hangCli.stderr) as {
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(hangErr.variant, "unresponsive");
          assert.equal(hangErr.data.code, "DAEMON_UNRESPONSIVE");
          assert.equal(existsSync(hangCliSock), true);
          assert.equal(statSync(hangCliSock).ino, hangCliInode);
          assert.equal(
            existsSync(path.join(hangCliState, "star.sqlite")),
            false,
          );
          assert.equal(existsSync(hangCliPaths.ownerSocketPath), false);
          if (subcmd === "status") {
            assert.equal(existsSync(hangCliState), false);
          }
        }
      } finally {
        for (const sock of hangCliSockets) {
          sock.destroy();
        }
        await new Promise<void>((resolve) =>
          hangCliServer.close(() => resolve()),
        );
      }

      // 9. Different client package versions sharing LOCAL_IPC_PROTOCOL_VERSION reuse the exact same running daemon.
      const { runCli } = await import("../../src/main.ts");
      const invokeRunCli = async (version: string) => {
        let out = "";
        let err = "";
        const exitCode = await runCli({
          argv: ["node", "star", "daemon", "start"],
          cwd: term1Cwd,
          env,
          identity: { commandName: "star", version },
          write: async (chunk) => {
            if (chunk.destination === "stdout") {
              out += chunk.chunk;
            } else {
              err += chunk.chunk;
            }
          },
        });
        return { exitCode, out, err };
      };
      const verA = await invokeRunCli("0.1.0-client-a");
      const verB = await invokeRunCli("9.9.9-client-b");
      assert.equal(verA.exitCode, 0, verA.err);
      assert.equal(verB.exitCode, 0, verB.err);
      const verAData = JSON.parse(verA.out).data as {
        readonly pid: number;
        readonly daemonInstanceId: string;
        readonly protocolVersion: number;
      };
      const verBData = JSON.parse(verB.out).data as {
        readonly pid: number;
        readonly daemonInstanceId: string;
        readonly protocolVersion: number;
      };
      assert.equal(verAData.protocolVersion, LOCAL_IPC_PROTOCOL_VERSION);
      assert.equal(verAData.pid, s1Data.pid);
      assert.equal(verAData.daemonInstanceId, s1Data.daemonInstanceId);
      assert.equal(verBData.pid, s1Data.pid);
      assert.equal(verBData.daemonInstanceId, s1Data.daemonInstanceId);
    },
  );

  void it(
    "anchors initialized nodeId independently of manual config.json edits while rejecting renames and never reverse-rejecting the valid STAR_NODE_NAME",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-anchor-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "anc-"));
      const homeDir = path.join(rootDir, "home");
      const repoDir = path.join(rootDir, "repo");
      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const sockPath = path.join(sockDir, "anchor.sock");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      const baseEnv = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        STAR_SOCKET_PATH: sockPath,
      });
      delete baseEnv.STAR_NODE_NAME;

      const pidsToStop: number[] = [];
      t.after(async () => {
        for (const pid of pidsToStop) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
              await waitForPidExit(pid, 3000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      // 1. Passive getDaemonStatus on uninitialized node creates no stateDir, anchor, or config.
      const neutralSdk = createStarClient({ env: baseEnv, cwd: repoDir });
      const beforeInit = await neutralSdk.getDaemonStatus();
      assert.equal(beforeInit.running, false);
      assert.equal(beforeInit.nodeId, undefined);
      assert.equal(existsSync(stateDir), false);
      assert.equal(
        existsSync(path.join(stateDir, "node-identity.json")),
        false,
      );

      // 2. Initialize node with STAR_NODE_NAME="node-original", verify 0o600 anchor file, then stop.
      const originalSdk = createStarClient({
        env: { ...baseEnv, STAR_NODE_NAME: "node-original" },
        cwd: repoDir,
      });
      const initialized = await originalSdk.startDaemon();
      assert.equal(initialized.running, true);
      assert.equal(initialized.nodeId, "node-original");
      assert.ok(initialized.pid !== undefined);
      pidsToStop.push(initialized.pid);

      const anchorPath = path.join(stateDir, "node-identity.json");
      assert.equal(existsSync(anchorPath), true);
      assert.equal(statSync(anchorPath).mode & 0o077, 0);
      assert.equal(
        (JSON.parse(readFileSync(anchorPath, "utf8")) as { nodeId: string })
          .nodeId,
        "node-original",
      );

      process.kill(initialized.pid, "SIGTERM");
      assert.equal(await waitForPidExit(initialized.pid, 4000), true);

      // 3. Manually edit config.json.nodeId to "node-renamed" while daemon is stopped.
      const configPath = path.join(stateDir, "config.json");
      const rawCfg = JSON.parse(readFileSync(configPath, "utf8")) as Record<
        string,
        unknown
      >;
      writeFileSync(
        configPath,
        `${JSON.stringify({ ...rawCfg, nodeId: "node-renamed" }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );

      // 3a. Stopped daemon status must report authoritative "node-original" (NOT "node-renamed")
      // and must NOT report configState="ok".
      const stoppedStatus = await neutralSdk.getDaemonStatus();
      assert.equal(stoppedStatus.running, false);
      assert.equal(stoppedStatus.nodeId, "node-original");
      assert.equal(stoppedStatus.config.configState, "corrupt");
      assert.match(stoppedStatus.config.configError ?? "", /node-renamed/u);
      assert.match(stoppedStatus.config.configError ?? "", /node-original/u);

      // 3b. Valid STAR_NODE_NAME="node-original" must NOT be reverse-rejected when stopped.
      const stoppedOriginalName = await originalSdk.getDaemonStatus();
      assert.equal(stoppedOriginalName.running, false);
      assert.equal(stoppedOriginalName.nodeId, "node-original");
      assert.equal(stoppedOriginalName.config.configState, "corrupt");

      // 3c. STAR_NODE_NAME="node-renamed" must be rejected citing persistedNodeId="node-original".
      const renamedSdk = createStarClient({
        env: { ...baseEnv, STAR_NODE_NAME: "node-renamed" },
        cwd: repoDir,
      });
      for (const fn of [
        () => renamedSdk.getDaemonStatus(),
        () => renamedSdk.startDaemon(),
      ]) {
        await assert.rejects(
          fn,
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "node_conflict" &&
            err.code === "NODE_IDENTITY_CONFLICT" &&
            err.details?.persistedNodeId === "node-original" &&
            err.details?.requestedNodeId === "node-renamed",
        );
      }

      // 4. Starting without STAR_NODE_NAME must keep "node-original" and never report configState="ok".
      const startedNoEnv = await neutralSdk.startDaemon();
      assert.equal(startedNoEnv.running, true);
      assert.equal(startedNoEnv.nodeId, "node-original");
      assert.equal(startedNoEnv.config.configState, "corrupt");
      assert.match(startedNoEnv.config.configError ?? "", /node-renamed/u);
      assert.ok(startedNoEnv.pid !== undefined);
      pidsToStop.push(startedNoEnv.pid);

      // Matching STAR_NODE_NAME="node-original" reuses running daemon cleanly while conflicting config stays flagged.
      const runningOriginalStatus = await originalSdk.getDaemonStatus();
      assert.equal(runningOriginalStatus.running, true);
      assert.equal(runningOriginalStatus.pid, startedNoEnv.pid);
      assert.equal(runningOriginalStatus.nodeId, "node-original");
      assert.equal(runningOriginalStatus.config.configState, "corrupt");

      // Mismatched STAR_NODE_NAME="node-renamed" still rejects against running daemon.
      await assert.rejects(
        () => renamedSdk.startDaemon(),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "node_conflict" &&
          err.code === "NODE_IDENTITY_CONFLICT" &&
          err.details?.persistedNodeId === "node-original",
      );

      // 5. Stop, start with valid STAR_NODE_NAME="node-original" directly (must not be reverse-rejected).
      process.kill(startedNoEnv.pid, "SIGTERM");
      assert.equal(await waitForPidExit(startedNoEnv.pid, 4000), true);

      const startedWithOriginalEnv = await originalSdk.startDaemon();
      assert.equal(startedWithOriginalEnv.running, true);
      assert.equal(startedWithOriginalEnv.nodeId, "node-original");
      assert.equal(startedWithOriginalEnv.config.configState, "corrupt");
      assert.ok(startedWithOriginalEnv.pid !== undefined);
      pidsToStop.push(startedWithOriginalEnv.pid);

      // 6. Stop, restore config.json to "node-original", start cleanly (configState="ok"),
      // then edit config.json to "node-renamed" while running -> running status immediately flags conflict.
      process.kill(startedWithOriginalEnv.pid, "SIGTERM");
      assert.equal(
        await waitForPidExit(startedWithOriginalEnv.pid, 4000),
        true,
      );

      writeFileSync(
        configPath,
        `${JSON.stringify({ ...rawCfg, nodeId: "node-original" }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const startedClean = await neutralSdk.startDaemon();
      assert.equal(startedClean.nodeId, "node-original");
      assert.equal(startedClean.config.configState, "ok");
      assert.ok(startedClean.pid !== undefined);
      pidsToStop.push(startedClean.pid);

      writeFileSync(
        configPath,
        `${JSON.stringify({ ...rawCfg, nodeId: "node-renamed" }, null, 2)}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      const runningAfterLiveEdit = await neutralSdk.getDaemonStatus();
      assert.equal(runningAfterLiveEdit.nodeId, "node-original");
      assert.equal(runningAfterLiveEdit.config.configState, "corrupt");
      assert.equal(runningAfterLiveEdit.config.hasPendingConfigChanges, true);
      assert.match(
        runningAfterLiveEdit.config.configError ?? "",
        /node-renamed/u,
      );
    },
  );

  void it(
    "maps unhandled DaemonRpcError and StarClientError in ordinary auto-start CLI commands to exit code 1 with structured v3 failure or actionable text (never 70)",
    { timeout: 60_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-cli-rpc-err-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "scre-"));
      const homeDir = path.join(rootDir, "home");
      const repoDir = path.join(rootDir, "repo");
      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const sockPath = path.join(sockDir, "main.sock");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        STAR_SOCKET_PATH: sockPath,
        STAR_NODE_NAME: "cli-rpc-node",
      });

      const pidsToStop: number[] = [];
      t.after(async () => {
        for (const pid of pidsToStop) {
          if (isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
              await waitForPidExit(pid, 3000);
            } catch {
              // Ignore.
            }
          }
        }
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const cliPrefix = [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        path.join(packageRoot, "src", "cli.ts"),
      ];

      // 1. PROTOCOL_INCOMPATIBLE on ordinary auto-starting commands (`models`, `doctor`, `quota`, `list`).
      const legacySock = path.join(sockDir, "legacy.sock");
      const legacyState = path.join(rootDir, "legacy-state");
      const legacyServer = http.createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              pid: process.pid,
              nodeId: "legacy-node",
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) =>
        legacyServer.listen(legacySock, resolve),
      );
      try {
        for (const args of [
          ["models"],
          ["doctor"],
          ["quota"],
          ["list"],
          ["status", "ses_dummy"],
        ]) {
          const res = await spawnCliProcess({
            executable: process.execPath,
            prefix: cliPrefix,
            args,
            cwd: repoDir,
            env: {
              ...env,
              STAR_STATE_DIR: legacyState,
              STAR_SOCKET_PATH: legacySock,
            },
          });
          assert.equal(
            res.exitCode,
            1,
            `Expected exit=1 for ${args.join(" ")}, got ${String(res.exitCode)} stderr=${res.stderr}`,
          );
          const body = JSON.parse(res.stderr) as {
            readonly schemaVersion: string;
            readonly command: string;
            readonly kind: string;
            readonly variant: string;
            readonly data: {
              readonly code: string;
              readonly message: string;
              readonly recommendedAction?: string;
            };
          };
          assert.equal(body.schemaVersion, "3");
          assert.equal(body.command, args[0]);
          assert.equal(body.kind, "failure");
          assert.equal(body.data.code, "PROTOCOL_INCOMPATIBLE");
          assert.match(
            body.data.recommendedAction ?? "",
            /restart|stop|align/iu,
          );
        }

        const modelsText = await spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args: ["models", "--output", "text"],
          cwd: repoDir,
          env: {
            ...env,
            STAR_STATE_DIR: legacyState,
            STAR_SOCKET_PATH: legacySock,
          },
        });
        assert.equal(modelsText.exitCode, 1);
        assert.match(modelsText.stderr, /PROTOCOL_INCOMPATIBLE/u);
        assert.match(modelsText.stderr, /Next:/u);
      } finally {
        await new Promise<void>((resolve) =>
          legacyServer.close(() => resolve()),
        );
      }

      // 2. INVALID_NODE_NAME on ordinary commands (`models`, `doctor`, `daemon status`).
      for (const args of [["models"], ["doctor"], ["daemon", "status"]]) {
        const badNameRes = await spawnCliProcess({
          executable: process.execPath,
          prefix: cliPrefix,
          args,
          cwd: repoDir,
          env: { ...env, STAR_NODE_NAME: "bad name" },
        });
        assert.equal(badNameRes.exitCode, 1);
        const body = JSON.parse(badNameRes.stderr) as {
          readonly schemaVersion: string;
          readonly kind: string;
          readonly data: {
            readonly code: string;
            readonly recommendedAction?: string;
          };
        };
        assert.equal(body.schemaVersion, "3");
        assert.equal(body.kind, "failure");
        assert.equal(body.data.code, "INVALID_NODE_NAME");
        assert.ok((body.data.recommendedAction ?? "").length > 0);
      }

      // 3. Start a real daemon, then test STATE_DIR_ALREADY_MANAGED, SOCKET_OWNED_BY_OTHER_NODE,
      // and NODE_IDENTITY_CONFLICT across `star models` and `star doctor`.
      const started = await createStarClient({
        env,
        cwd: repoDir,
      }).startDaemon();
      assert.ok(started.pid !== undefined);
      pidsToStop.push(started.pid);

      const managedAlt = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["doctor"],
        cwd: repoDir,
        env: { ...env, STAR_SOCKET_PATH: path.join(sockDir, "alt.sock") },
      });
      assert.equal(managedAlt.exitCode, 1);
      const managedAltBody = JSON.parse(managedAlt.stderr) as {
        readonly schemaVersion: string;
        readonly command: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly ownerIpcEndpoint?: string;
          readonly recommendedAction?: string;
        };
      };
      assert.equal(managedAltBody.schemaVersion, "3");
      assert.equal(managedAltBody.command, "doctor");
      assert.equal(managedAltBody.kind, "failure");
      assert.equal(managedAltBody.variant, "nodeConflict");
      assert.equal(managedAltBody.data.code, "STATE_DIR_ALREADY_MANAGED");
      assert.equal(managedAltBody.data.ownerIpcEndpoint, sockPath);
      assert.ok((managedAltBody.data.recommendedAction ?? "").length > 0);

      const ownedOther = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["models"],
        cwd: repoDir,
        env: { ...env, STAR_STATE_DIR: path.join(rootDir, "other-state") },
      });
      assert.equal(ownedOther.exitCode, 1);
      const ownedOtherBody = JSON.parse(ownedOther.stderr) as {
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly recommendedAction?: string;
        };
      };
      assert.equal(ownedOtherBody.kind, "failure");
      assert.equal(ownedOtherBody.variant, "addressInUse");
      assert.equal(ownedOtherBody.data.code, "SOCKET_OWNED_BY_OTHER_NODE");
      assert.ok((ownedOtherBody.data.recommendedAction ?? "").length > 0);

      const idConflict = await spawnCliProcess({
        executable: process.execPath,
        prefix: cliPrefix,
        args: ["models"],
        cwd: repoDir,
        env: { ...env, STAR_NODE_NAME: "different-node" },
      });
      assert.equal(idConflict.exitCode, 1);
      const idConflictBody = JSON.parse(idConflict.stderr) as {
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly recommendedAction?: string;
        };
      };
      assert.equal(idConflictBody.kind, "failure");
      assert.equal(idConflictBody.variant, "nodeConflict");
      assert.equal(idConflictBody.data.code, "NODE_IDENTITY_CONFLICT");
      assert.ok((idConflictBody.data.recommendedAction ?? "").length > 0);
    },
  );
});
