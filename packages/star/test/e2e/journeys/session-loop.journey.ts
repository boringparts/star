import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildIsolatedPathWithoutHarnesses } from "../../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../../support/fake-acp-harness.ts";
import type { CliJourney, CliJourneyContext } from "../journey.ts";

type JourneyState = {
  readonly sockDir: string;
  readonly env: Record<string, string>;
  daemonPid: number | undefined;
};

const states = new Map<string, JourneyState>();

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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isPidAlive(pid);
}

const journey: CliJourney = {
  name: "session-loop",
  modes: ["source", "packed"],
  async setup(context: CliJourneyContext) {
    execFileSync("git", ["init", "-q"], { cwd: context.workDir });
    execFileSync("git", ["config", "user.email", "e2e@star.local"], {
      cwd: context.workDir,
    });
    execFileSync("git", ["config", "user.name", "Star E2E"], {
      cwd: context.workDir,
    });
    writeFileSync(
      path.join(context.workDir, "README.md"),
      "# E2E repo\n",
      "utf8",
    );
    execFileSync("git", ["add", "README.md"], { cwd: context.workDir });
    execFileSync("git", ["commit", "-q", "-m", "initial"], {
      cwd: context.workDir,
    });

    const stateDir = path.join(context.workDir, ".star-state");
    mkdirSync(stateDir, { recursive: true });
    const homeDir = path.join(context.workDir, ".home");
    mkdirSync(homeDir, { recursive: true });
    const codexHome = path.join(context.workDir, ".codex-home");
    mkdirSync(codexHome, { recursive: true });
    const opencodeXdg = path.join(context.workDir, ".opencode-xdg");
    for (const sub of ["data", "config", "state", "cache"]) {
      mkdirSync(path.join(opencodeXdg, sub), { recursive: true });
    }
    const sockDir = mkdtempSync(path.join(tmpdir(), "se2e-"));
    const socketPath = path.join(sockDir, "d.sock");
    const binDir = path.join(context.workDir, "bin");
    const fakeConfigPath = path.join(context.workDir, "fake-config.json");

    installFakeAcpBinaries({
      binDir,
      configPath: fakeConfigPath,
      installMcode: true,
      installAgy: true,
    });

    writeFileSync(
      fakeConfigPath,
      JSON.stringify(
        {
          harnessVersion: "0.8.8",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "5h",
              remainingPercent: 75,
            },
          ],
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
            {
              model: "globex/shared-model",
              provider: "globex",
              displayName: "shared-model",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "e2e-write-file",
              writeFile: {
                relativePath: "e2e-artifact.txt",
                content: "written-by-star-e2e\n",
              },
              resultText: "Created e2e-artifact.txt",
            },
            {
              matchPrompt: "e2e-second-turn",
              resultText: "Second turn completed",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const sanitizedPath = buildIsolatedPathWithoutHarnesses(
      process.env.PATH,
      new Set(["codex", "opencode", "agy", "mcode"]),
      context.workDir,
    );
    const isolatedPath = [
      binDir,
      ...(sanitizedPath ? [sanitizedPath] : []),
    ].join(path.delimiter);

    states.set(context.workDir, {
      sockDir,
      daemonPid: undefined,
      env: {
        PATH: isolatedPath,
        HOME: homeDir,
        CODEX_HOME: codexHome,
        MINIMAX_DATA_DIR: path.join(path.dirname(codexHome), "minimax-data"),
        STAR_AGY_APP_DATA_DIR: "agy-app",
        STAR_AGY_GEMINI_DIR: ".agy-gem",
        STAR_DISABLE_AGY_QUOTA: "0",
        STAR_CODEX_DISABLE_FEATURES: JSON.stringify([
          "daemon_auto_start",
          "in_app_updates",
          "remote_plugin",
          "plugins",
        ]),
        XDG_DATA_HOME: path.join(opencodeXdg, "data"),
        XDG_CONFIG_HOME: path.join(opencodeXdg, "config"),
        XDG_STATE_HOME: path.join(opencodeXdg, "state"),
        XDG_CACHE_HOME: path.join(opencodeXdg, "cache"),
        OPENCODE_DB: ":memory:",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify({}),
        STAR_STATE_DIR: stateDir,
        STAR_SOCKET_PATH: socketPath,
        STAR_NODE_NAME: "e2e-node",
        STAR_FAKE_ACP_CONFIG: fakeConfigPath,
      },
    });
  },

  async execute({ context, exec }) {
    const state = states.get(context.workDir);
    assert.ok(state !== undefined);
    const { env } = state;

    // 1. Version, help (no "fake"), and schema discovery.
    const version = await exec({ name: "version", args: ["--version"], env });
    assert.equal(version.exitCode, 0);
    assert.equal(version.stderr, "");

    const help = await exec({ name: "help", args: ["--help"], env });
    assert.equal(help.exitCode, 0);
    assert.equal(help.stdout.toLowerCase().includes("fake"), false);

    // 2. Discover native models via `star models` (local_only, independent providers).
    const models = await exec({ name: "models", args: ["models"], env });
    assert.equal(models.exitCode, 0, models.stderr);
    assert.equal(models.stderr, "");
    const modelsJson = JSON.parse(models.stdout) as {
      readonly data: {
        readonly archiveMode: string;
        readonly models: readonly {
          readonly harness: string;
          readonly model: string;
        }[];
      };
    };
    assert.equal(modelsJson.data.archiveMode, "local_only");
    assert.ok(
      modelsJson.data.models.some((m) => m.model === "acme/shared-model"),
    );
    assert.ok(
      modelsJson.data.models.some((m) => m.model === "globex/shared-model"),
    );

    // 3. First invoke (cold pool miss -> spawns resident worker).
    const invoke1 = await exec({
      name: "invoke1",
      args: [
        "invoke",
        "--harness",
        "mcode",
        "--model",
        "acme/shared-model",
        "--effort",
        "high",
        "--workspace",
        "inherit",
        "-p",
        "e2e-write-file",
      ],
      env,
    });
    assert.equal(invoke1.exitCode, 0, invoke1.stderr);
    assert.equal(invoke1.stderr, "");
    const inv1Data = (
      JSON.parse(invoke1.stdout) as {
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly resultText?: string;
        };
      }
    ).data;
    assert.equal(inv1Data.status, "completed");
    assert.equal(inv1Data.resultText, "Created e2e-artifact.txt");
    assert.equal(
      readFileSync(path.join(context.workDir, "e2e-artifact.txt"), "utf8"),
      "written-by-star-e2e\n",
    );

    // 4. Second invoke while first session is open -> gets its own exclusive worker process.
    const invoke2 = await exec({
      name: "invoke2",
      args: [
        "invoke",
        "--harness",
        "mcode",
        "--model",
        "globex/shared-model",
        "--workspace",
        "inherit",
        "-p",
        "e2e-second-turn",
      ],
      env,
    });
    assert.equal(invoke2.exitCode, 0, invoke2.stderr);
    assert.equal(invoke2.stderr, "");
    const inv2Data = (
      JSON.parse(invoke2.stdout) as {
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
        };
      }
    ).data;
    assert.equal(inv2Data.status, "completed");

    // 4b. Follow-up send on session 1 reuses session 1's exclusive worker (`hits` increments).
    const send1 = await exec({
      name: "send1",
      args: ["send", inv1Data.sessionId, "-p", "e2e-followup-turn"],
      env,
    });
    assert.equal(send1.exitCode, 0, send1.stderr);
    assert.equal(send1.stderr, "");
    const send1Data = (
      JSON.parse(send1.stdout) as {
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
        };
      }
    ).data;
    assert.equal(send1Data.status, "completed");

    // 5. Inspect diagnostics before close: two distinct exclusive worker PIDs are alive and follow-up hit pool.
    const docBefore = await exec({
      name: "doctor-before-close",
      args: ["doctor"],
      env,
    });
    assert.equal(docBefore.exitCode, 0, docBefore.stderr);
    assert.equal(docBefore.stderr, "");
    const docBeforeData = (
      JSON.parse(docBefore.stdout) as {
        readonly data: {
          readonly diagnostics: {
            readonly pid: number;
            readonly workerPool: {
              readonly hits: number;
              readonly misses: number;
              readonly managedProcesses: readonly { readonly pid: number }[];
            };
          };
        };
      }
    ).data.diagnostics;
    state.daemonPid = docBeforeData.pid;
    assert.ok(
      docBeforeData.workerPool.hits >= 1,
      `Expected workerPool.hits >= 1 from same-session send, got ${String(docBeforeData.workerPool.hits)}`,
    );
    assert.equal(docBeforeData.workerPool.managedProcesses.length, 2);
    const workerPids = docBeforeData.workerPool.managedProcesses.map(
      (p) => p.pid,
    );

    // 6. Query status, list, and logs.
    const status1 = await exec({
      name: "status1",
      args: ["status", inv1Data.sessionId],
      env,
    });
    assert.equal(status1.exitCode, 0);
    assert.equal(status1.stderr, "");

    const listRes = await exec({ name: "list", args: ["list"], env });
    assert.equal(listRes.exitCode, 0);
    assert.equal(listRes.stderr, "");
    const listData = (
      JSON.parse(listRes.stdout) as {
        readonly data: { readonly items: readonly unknown[] };
      }
    ).data;
    assert.equal(listData.items.length, 2);

    const logs1 = await exec({
      name: "logs1",
      args: ["logs", inv1Data.sessionId, "--tail", "5"],
      env,
    });
    assert.equal(logs1.exitCode, 0);
    assert.equal(logs1.stderr, "");
    assert.ok(logs1.stdout.includes("turn.accepted"));
    assert.equal(
      JSON.parse(logs1.stdout.trim().split(/\r?\n/u).at(-1)!).kind,
      "streamSuccess",
    );

    const logsText = await exec({
      name: "logs-text",
      args: ["logs", inv1Data.sessionId, "--tail", "2", "--output", "text"],
      env,
    });
    assert.equal(logsText.exitCode, 0);
    assert.equal(logsText.stderr, "");
    assert.match(logsText.stdout, /^\[seq=\d+\]/mu);
    assert.equal(logsText.stdout.includes("streamSuccess"), false);

    // 7. Close both sessions and verify zero managed worker processes leak.
    for (const sid of [inv1Data.sessionId, inv2Data.sessionId]) {
      const closed = await exec({
        name: "close",
        args: ["close", sid],
        env,
      });
      assert.equal(closed.exitCode, 0, closed.stderr);
      assert.equal(closed.stderr, "");
    }

    const docAfter = await exec({
      name: "doctor-after-close",
      args: ["doctor"],
      env,
    });
    assert.equal(docAfter.exitCode, 0, docAfter.stderr);
    assert.equal(docAfter.stderr, "");
    const docAfterData = (
      JSON.parse(docAfter.stdout) as {
        readonly data: {
          readonly diagnostics: {
            readonly workerPool: {
              readonly managedProcesses: readonly unknown[];
            };
          };
        };
      }
    ).data.diagnostics;
    assert.deepStrictEqual(docAfterData.workerPool.managedProcesses, []);
    for (const pid of workerPids) {
      assert.equal(
        isPidAlive(pid),
        false,
        `Orphan managed worker PID ${String(pid)} survived close`,
      );
    }

    // 8. Closed session turn result remains accessible by turnId.
    const statusByTurn = await exec({
      name: "status-by-turn",
      args: ["status", inv1Data.turnId, "--output", "text"],
      env,
    });
    assert.equal(statusByTurn.exitCode, 0);
    assert.equal(statusByTurn.stderr, "");
    assert.ok(statusByTurn.stdout.includes("Created e2e-artifact.txt"));
    assert.ok(existsSync(path.join(context.workDir, "e2e-artifact.txt")));

    // 9. Worktree create -> send -> commit -> close -> preservedGitRef extraction -> gc.
    const createdWt = await exec({
      name: "create-worktree",
      args: [
        "create",
        "--harness",
        "mcode",
        "--model",
        "acme/shared-model",
        "--workspace",
        "worktree",
      ],
      env,
    });
    assert.equal(createdWt.exitCode, 0, createdWt.stderr);
    const wtData = (
      JSON.parse(createdWt.stdout) as {
        readonly data: {
          readonly sessionId: string;
          readonly summaryStatus: string;
          readonly workspace: {
            readonly worktreePath: string;
            readonly baseCommit: string;
          };
        };
      }
    ).data;
    assert.equal(wtData.summaryStatus, "created");
    writeFileSync(
      path.join(wtData.workspace.worktreePath, "wt-artifact.txt"),
      "packed-wt-ok\n",
      "utf8",
    );
    const sendWt = await exec({
      name: "send-worktree",
      args: ["send", wtData.sessionId, "-p", "e2e-second-turn"],
      env,
    });
    assert.equal(sendWt.exitCode, 0, sendWt.stderr);
    execFileSync("git", ["add", "wt-artifact.txt"], {
      cwd: wtData.workspace.worktreePath,
    });
    execFileSync("git", ["commit", "-q", "-m", "e2e worktree commit"], {
      cwd: wtData.workspace.worktreePath,
    });
    const closedWt = await exec({
      name: "close-worktree",
      args: ["close", wtData.sessionId],
      env,
    });
    assert.equal(closedWt.exitCode, 0, closedWt.stderr);
    const closedWtData = (
      JSON.parse(closedWt.stdout) as {
        readonly data: {
          readonly worktreeRetained: boolean;
          readonly preservedGitRef?: string;
          readonly reclamation?: {
            readonly reclaimedAt: string;
            readonly commitHash: string;
            readonly preservedGitRef: string;
          };
        };
      }
    ).data;
    assert.equal(closedWtData.worktreeRetained, false);
    assert.equal(
      closedWtData.preservedGitRef,
      `refs/star/sessions/${wtData.sessionId}`,
    );
    assert.equal(
      closedWtData.reclamation?.preservedGitRef,
      `refs/star/sessions/${wtData.sessionId}`,
    );
    const extractedWt = execFileSync(
      "git",
      ["show", `${closedWtData.preservedGitRef}:wt-artifact.txt`],
      { cwd: context.workDir, encoding: "utf8" },
    ).trim();
    assert.equal(extractedWt, "packed-wt-ok");

    const gcRes = await exec({
      name: "gc",
      args: ["gc"],
      env,
    });
    assert.equal(gcRes.exitCode, 0, gcRes.stderr);

    // 10. Inspect native quota snapshots from the packed standalone CLI binary.
    const quotaJsonRes = await exec({
      name: "quota-json",
      args: ["quota", "--refresh"],
      env,
    });
    assert.equal(quotaJsonRes.exitCode, 0, quotaJsonRes.stderr);
    assert.equal(quotaJsonRes.stderr, "");
    const quotaJson = (
      JSON.parse(quotaJsonRes.stdout) as {
        readonly data: {
          readonly nodeId: string;
          readonly snapshots: readonly {
            readonly harness: string;
            readonly windows: readonly {
              readonly provider?: string;
              readonly remainingPercent?: number;
            }[];
          }[];
        };
      }
    ).data;
    const agyQuota = quotaJson.snapshots.find((s) => s.harness === "agy");
    assert.ok(agyQuota !== undefined);
    assert.equal(agyQuota.windows[0]?.remainingPercent, 75);

    const quotaTextRes = await exec({
      name: "quota-text",
      args: ["quota", "--output", "text"],
      env,
    });
    assert.equal(quotaTextRes.exitCode, 0, quotaTextRes.stderr);
    assert.equal(quotaTextRes.stderr, "");
    assert.ok(quotaTextRes.stdout.includes("gemini"));
    assert.ok(quotaTextRes.stdout.includes("75%"));
  },

  async teardown(context: CliJourneyContext) {
    const state = states.get(context.workDir);
    states.delete(context.workDir);
    if (state === undefined) return;
    if (state.daemonPid !== undefined && isPidAlive(state.daemonPid)) {
      try {
        process.kill(state.daemonPid, "SIGTERM");
        await waitForPidExit(state.daemonPid, 4000);
      } catch {
        // Already exited.
      }
    }
    rmSync(state.sockDir, { recursive: true, force: true });
  },
};

export default journey;
