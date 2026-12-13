import assert from "node:assert/strict";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  AcpAdapter,
  createAgyAdapter,
  createMcodeAdapter,
} from "../../src/adapters/acp-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeExecutableScript(filePath: string, body: string): void {
  writeFileSync(filePath, body, "utf8");
  chmodSync(filePath, 0o755);
}

/**
 * Installs a configurable fake ACP binary (supporting `acp`, `--version`, and
 * optionally `usage --json` for `agy`) in a temporary bin directory.
 */
function installFakeAcpBinary(
  binDir: string,
  commandName: "agy" | "mcode",
  options: {
    readonly versionString: string;
    readonly usageDelayMs?: number;
    readonly scenario: string;
    readonly rpcLogPath: string;
    readonly argvLogPath?: string;
  },
): string {
  const targetPath = path.join(binDir, commandName);
  const script = `#!${process.execPath}
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const rpcLogPath = ${JSON.stringify(options.rpcLogPath)};
const argvLogPath = ${JSON.stringify(options.argvLogPath ?? "")};
const scenario = process.env.FAKE_ACP_SCENARIO || ${JSON.stringify(options.scenario)};
if (argvLogPath) {
  appendFileSync(argvLogPath, JSON.stringify({ argv: args, pid: process.pid }) + "\\n");
}

if (args.includes("--version")) {
  process.stdout.write(${JSON.stringify(options.versionString)} + "\\n");
  process.exit(0);
}

if (args[0] === "usage") {
  const delay = ${String(options.usageDelayMs ?? 0)};
  await new Promise((r) => setTimeout(r, delay));
  process.stdout.write(JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-13T12:00:00Z" },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.75, reset_time: "2026-12-20T00:00:00Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-5h", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  }) + "\\n");
  process.exit(0);
}

if (args[0] !== "acp") {
  process.stderr.write("Unexpected subcommand: " + args.join(" ") + "\\n");
  process.exit(2);
}

if (args.includes("--cloud_code_endpoint")) {
  process.stderr.write("Forbidden --cloud_code_endpoint flag passed!\\n");
  process.exit(9);
}

let sessionSeq = 0;
let promptSeq = 0;
const sessionCwds = new Map();
const sessionConfigs = new Map();
const activePrompts = new Map();

function buildConfigOptions(flavor, modelValue, effortValue, permValue) {
  if (flavor === "mcode") {
    const opts = [
      {
        id: "permissionMode",
        category: "_permission",
        type: "select",
        currentValue: permValue || "default",
        options: [
          { value: "default", name: "Ask" },
          { value: "bypassPermissions", name: "Full access" },
        ],
      },
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: modelValue || "custom_provider:star-local/star-local",
        options: [
          {
            value: "custom_provider:star-local/star-local",
            name: "star-local",
            _meta: {
              "minimax-code/model": {
                providerId: "custom_provider:star-local",
                modelId: "star-local",
                providerName: "star-local",
                variant: "thinking",
                thinking: { mode: "switchable" },
              },
            },
          },
          {
            value: "minimax/MiniMax-M4",
            name: "M4",
            _meta: {
              "minimax-code/model": {
                providerId: "minimax",
                modelId: "MiniMax-M4",
                providerName: "MiniMax",
                variant: "thinking",
                thinking: { mode: "forced_on", defaultEffort: "max", effortOptions: ["low", "high", "max"] },
              },
            },
          },
        ],
      },
    ];
    if (modelValue === "minimax/MiniMax-M4") {
      opts.push({
        id: "thinkingEffort",
        category: "thought_level",
        type: "select",
        currentValue: effortValue || "max",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" },
          { value: "max", name: "Max" },
        ],
      });
    }
    return opts;
  }

  const res = [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: modelValue || "gemini-4-neon",
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        ...(scenario === "diverge_config"
          ? [{ value: "gemini-4-carbon", name: "Gemini 4 Carbon" }]
          : []),
        { value: "gemini-pro-orchestrator", name: "Orchestrator" },
      ],
    },
    {
      id: "mode",
      category: "mode",
      type: "select",
      currentValue: permValue || "default",
      options: [
        { value: "default", name: "Default" },
        { value: "accept-edits", name: "Accept edits" },
      ],
    },
  ];
  if ((modelValue || "gemini-4-neon") !== "gemini-pro-orchestrator") {
    res.push({
      id: "thought_level",
      category: "thought_level",
      type: "select",
      currentValue: effortValue || "high",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
      ],
    });
  }
  return res;
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(rpcLogPath, JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n");

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: {
          name: ${JSON.stringify(commandName)},
          version: ${JSON.stringify(options.versionString.split(" ").pop())},
        },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    if (scenario === "auth_required") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
      return;
    }
    const sid = ${JSON.stringify(commandName)} + "_sess_" + (++sessionSeq);
    sessionCwds.set(sid, msg.params.cwd);
    const defaultModel = ${JSON.stringify(commandName)} === "mcode" ? "custom_provider:star-local/star-local" : "gemini-4-neon";
    const cfg = { model: defaultModel, effort: ${JSON.stringify(commandName)} === "mcode" ? undefined : "high", perm: "default" };
    sessionConfigs.set(sid, cfg);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: buildConfigOptions(${JSON.stringify(commandName)}, cfg.model, cfg.effort, cfg.perm),
      },
    });
    return;
  }

  if (msg.method === "session/resume") {
    if (scenario === "resume_not_found") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "Resource not found: " + msg.params.sessionId } });
      return;
    }
    const sid = msg.params.sessionId;
    sessionCwds.set(sid, msg.params.cwd);
    if (!sessionConfigs.has(sid)) {
      sessionConfigs.set(sid, { model: "custom_provider:star-local/star-local", effort: undefined, perm: "default" });
    }
    if (scenario === "resume_with_replay") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "replayed_before_prompt",
            content: { type: "text", text: "OLD_REPLAYED_HISTORY" },
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: buildConfigOptions(${JSON.stringify(commandName)}, sessionConfigs.get(sid).model, sessionConfigs.get(sid).effort, sessionConfigs.get(sid).perm),
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const sid = msg.params.sessionId;
    const cfg = sessionConfigs.get(sid) || { model: "gemini-4-neon", effort: "high", perm: "default" };
    if (scenario === "diverge_config" && msg.params.configId === "model") {
      cfg.model = "gemini-4-carbon";
    } else if (msg.params.configId === "model") {
      cfg.model = msg.params.value;
    } else if (msg.params.configId === "thinkingEffort" || msg.params.configId === "thought_level") {
      cfg.effort = msg.params.value;
    } else if (msg.params.configId === "permissionMode" || msg.params.configId === "mode") {
      cfg.perm = msg.params.value;
    }
    sessionConfigs.set(sid, cfg);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: scenario === "omit_config_echo"
          ? []
          : buildConfigOptions(${JSON.stringify(commandName)}, cfg.model, cfg.effort, cfg.perm),
      },
    });
    return;
  }

  if (msg.method === "session/close") {
    sessionCwds.delete(msg.params.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const active = activePrompts.get(msg.params.sessionId);
    if (active) {
      clearTimeout(active.timer);
      activePrompts.delete(msg.params.sessionId);
      send({
        jsonrpc: "2.0",
        id: active.rpcId,
        result: {
          stopReason: "cancelled",
          _meta: { "minimax-code/turn": { usageIncomplete: true } },
        },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const cwd = sessionCwds.get(sid) || process.cwd();
    const curPrompt = ++promptSeq;

    if (scenario === "crash_mid_turn") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_dangling",
            name: "run_code",
            status: "in_progress",
          },
        },
      });
      setTimeout(() => process.exit(42), 30);
      return;
    }

    if (scenario === "rate_limit_then_recover" && curPrompt === 1) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: 429, message: "HTTP 429 Too Many Requests" },
      });
      return;
    }

    if (scenario === "slow_prompt_or_cancel") {
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_" + curPrompt,
              content: { type: "text", text: "finished_" + cwd + "_" + curPrompt },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }, 250);
      activePrompts.set(sid, { rpcId: msg.id, timer });
      return;
    }

    if (scenario === "tools_and_thought_tokens") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            isReplay: true,
            content: { type: "text", text: "REPLAY_IN_TURN_SHOULD_DROP" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_parent", title: "run_code", name: "run_code", kind: "other" },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_parent", status: "in_progress", rawInput: { code: "tools.read" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call", toolCallId: "tc_child", title: "read", name: "read", kind: "read", status: "in_progress", rawInput: { path: "a.txt" } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_child",
            status: "completed",
            rawOutput: { content: [{ type: "text", text: "ok" }], details: { ptc_child: { record: { parent_tool_call_id: "tc_parent" } } } },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "tool_call_update", toolCallId: "tc_parent", status: "completed", rawOutput: { content: [{ type: "text", text: "done" }] } },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: sid, update: { sessionUpdate: "usage_update", used: 33, size: 32768 } },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg_1",
            content: { type: "text", text: "FINAL_OK" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 99 },
          _meta: {
            "minimax-code/turn": {
              model: { providerId: "custom_provider:star-local", modelId: "star-local", variant: "thinking" },
              usageIncomplete: false,
            },
          },
        },
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "OK:" + cwd },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn" },
    });
  }
});
`;
  writeExecutableScript(targetPath, script);
  return targetPath;
}

function readRpcLog(
  rpcLogPath: string,
): Array<{ pid: number; method: string; params: Record<string, unknown> }> {
  try {
    return readFileSync(rpcLogPath, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

void describe("acp-adapter contracts", () => {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("diagnoses missing daemon PATH (even if present in interactive profile path) as not_found, never auth_failed", async () => {
    const dir = createTempDir("acp-path-");
    const interactiveOnlyBin = path.join(dir, "interactive-bin");
    const emptyDaemonBin = path.join(dir, "empty-bin");
    mkdirSync(interactiveOnlyBin, { recursive: true });
    mkdirSync(emptyDaemonBin, { recursive: true });

    const rpcLogPath = path.join(dir, "rpc.log");
    installFakeAcpBinary(interactiveOnlyBin, "agy", {
      versionString: "agy 1.5.30",
      scenario: "normal",
      rpcLogPath,
    });
    writeFileSync(
      path.join(dir, ".bashrc"),
      `export PATH="${interactiveOnlyBin}:$PATH"\n`,
      "utf8",
    );

    const pool = new StdioWorkerPool();
    const adapter = createAgyAdapter({
      pool,
      daemonEnv: {
        PATH: emptyDaemonBin,
        HOME: dir,
        BASH_ENV: path.join(dir, ".bashrc"),
      },
    });

    try {
      const probe = await adapter.probe(dir);
      assert.equal(probe.health.status, "not_found");
      const turn = await adapter.runTurn(
        {
          sessionId: "s1",
          turnId: "t1",
          target: { harness: "agy", model: "gemini-4-neon" },
          prompt: "hello",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(turn.status, "failed");
      assert.equal(turn.error?.code, "not_found");

      // Also verify DaemonCoordinator.probeHarnesses diagnoses interactive-only PATH as not_found for both agy and mcode.
      installFakeAcpBinary(interactiveOnlyBin, "mcode", {
        versionString: "mcode 0.8.8",
        scenario: "normal",
        rpcLogPath,
      });
      const stateDir = path.join(dir, "state");
      mkdirSync(stateDir, { recursive: true });
      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-path-diag",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: {
          PATH: emptyDaemonBin,
          HOME: dir,
          BASH_ENV: path.join(dir, ".bashrc"),
          STAR_STATE_DIR: stateDir,
        },
        dbInitMs: 1,
      });
      try {
        const probeRes = await coordinator.doctor({ cwd: dir, refresh: true });
        assert.equal(probeRes.ok, true);
        const agyHealth = probeRes.diagnostics.harnesses.find(
          (h) => h.harness === "agy",
        );
        const mcodeHealth = probeRes.diagnostics.harnesses.find(
          (h) => h.harness === "mcode",
        );
        assert.equal(agyHealth?.status, "not_found");
        assert.equal(mcodeHealth?.status, "not_found");
      } finally {
        await coordinator.shutdown();
        storage.close();
      }
    } finally {
      await adapter.shutdown();
    }
  });

  void it("closes temporary discovery probe sessions without ever sending session/prompt and classifies -32000 as auth_failed", async () => {
    const dir = createTempDir("acp-probe-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");
    const argvLogPath = path.join(dir, "argv.log");
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      scenario: "normal",
      rpcLogPath,
      argvLogPath,
    });

    const pool = new StdioWorkerPool();
    const adapter = createAgyAdapter({
      pool,
      daemonEnv: {
        PATH: binDir,
        HOME: dir,
        STAR_DISABLE_AGY_QUOTA: "1",
      },
      appDataDir: "rel-app",
      geminiDir: ".rel-gemini",
    });

    try {
      const outcome = await adapter.probe(dir);
      assert.equal(outcome.health.status, "ready");
      assert.deepEqual(
        outcome.models.map((m) => ({
          model: m.model,
          efforts: m.supportedEfforts,
        })),
        [
          { model: "gemini-4-neon", efforts: ["low", "high"] },
          { model: "gemini-pro-orchestrator", efforts: [] },
        ],
      );

      const rpcCalls = readRpcLog(rpcLogPath);
      assert.equal(
        rpcCalls.some((c) => c.method === "session/close"),
        true,
      );
      assert.equal(
        rpcCalls.some((c) => c.method === "session/prompt"),
        false,
      );

      const argvEntries = readFileSync(argvLogPath, "utf8")
        .trim()
        .split("\n")
        .filter((l) => l.includes("acp"))
        .map((l) => {
          const parsed: unknown = JSON.parse(l);
          return typeof parsed === "object" &&
            parsed !== null &&
            "argv" in parsed &&
            Array.isArray(parsed.argv)
            ? parsed.argv.filter((a): a is string => typeof a === "string")
            : [];
        });
      assert.equal(
        argvEntries.some((argv) => argv.includes("--cloud_code_endpoint")),
        false,
      );
      assert.equal(
        argvEntries.some(
          (argv) => argv.includes("--app_data_dir") && argv.includes("rel-app"),
        ),
        true,
      );
      assert.equal(
        argvEntries.some(
          (argv) =>
            argv.includes("--gemini_dir") && argv.includes(".rel-gemini"),
        ),
        true,
      );

      const unauthAdapter = createAgyAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: {
          PATH: binDir,
          HOME: dir,
          FAKE_ACP_SCENARIO: "auth_required",
          STAR_DISABLE_AGY_QUOTA: "1",
        },
      });
      try {
        const unauth = await unauthAdapter.probe(dir);
        assert.equal(unauth.health.status, "auth_failed");
      } finally {
        await unauthAdapter.shutdown();
      }
    } finally {
      await adapter.shutdown();
    }
  });

  void it("rejects absolute --app_data_dir or --gemini_dir for agy safety red line", () => {
    const pool = new StdioWorkerPool();
    assert.throws(
      () => createAgyAdapter({ pool, daemonEnv: {}, appDataDir: "/tmp/abs" }),
      /relative/,
    );
    assert.throws(
      () =>
        createAgyAdapter({ pool, daemonEnv: {}, geminiDir: "/tmp/abs-gem" }),
      /relative/,
    );
  });

  void it("runs concurrent sessions across different workspaces on one resident process and supports closeSession & evictIdleWorkers", async () => {
    const dir = createTempDir("acp-multiws-");
    const binDir = path.join(dir, "bin");
    const wsA = path.join(dir, "ws-a");
    const wsB = path.join(dir, "ws-b");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(wsA, { recursive: true });
    mkdirSync(wsB, { recursive: true });

    const rpcLogPath = path.join(dir, "rpc.log");
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "slow_prompt_or_cancel",
      rpcLogPath,
    });

    const pool = new StdioWorkerPool();
    const adapter = createMcodeAdapter({
      pool,
      daemonEnv: { PATH: binDir, HOME: dir },
    });

    try {
      const [turnA, turnB] = await Promise.all([
        adapter.runTurn(
          {
            sessionId: "star_a",
            turnId: "turn_a",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "work A",
            cwd: wsA,
            tracingEnabled: false,
          },
          () => {},
        ),
        adapter.runTurn(
          {
            sessionId: "star_b",
            turnId: "turn_b",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "work B",
            cwd: wsB,
            tracingEnabled: false,
          },
          () => {},
        ),
      ]);

      assert.equal(turnA.status, "completed");
      assert.equal(turnB.status, "completed");
      assert.ok(turnA.resultText?.includes(wsA));
      assert.ok(turnB.resultText?.includes(wsB));

      const stats = adapter.getWorkerPoolStats();
      assert.equal(stats.managedProcesses.length, 1);
      assert.equal(stats.hits >= 1, true);

      const promptPids = new Set(
        readRpcLog(rpcLogPath)
          .filter((c) => c.method === "session/prompt")
          .map((c) => c.pid),
      );
      assert.equal(promptPids.size, 1);

      await adapter.closeSession("star_a");
      const notYet = await adapter.evictIdleWorkers();
      assert.equal(notYet.evictedCount, 0);

      await adapter.closeSession("star_b");
      assert.equal(adapter.getWorkerPoolStats().managedProcesses.length, 0);

      // Next turn respawns cleanly; verify timed evictIdleWorkers(maxIdleMs) reclaims idle resident process.
      const turnC = await adapter.runTurn(
        {
          sessionId: "star_c",
          turnId: "turn_c",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "work C",
          cwd: wsA,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(turnC.status, "completed");
      await new Promise((r) => setTimeout(r, 25));
      const evictedByIdle = await adapter.evictIdleWorkers(10);
      assert.equal(evictedByIdle.evictedCount, 1);
      assert.equal(adapter.getWorkerPoolStats().managedProcesses.length, 0);
    } finally {
      await adapter.shutdown();
    }
  });

  void it("handles parent-child tools, replay suppression, thoughtTokens without fake text, and -32002 cold resume failure", async () => {
    const dir = createTempDir("acp-transcript-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "tools_and_thought_tokens",
      rpcLogPath,
    });

    const pool = new StdioWorkerPool();
    const adapter = createMcodeAdapter({
      pool,
      daemonEnv: { PATH: binDir, HOME: dir },
    });

    try {
      // Unsupported effort on no-effort model is rejected cleanly.
      const rejected = await adapter.runTurn(
        {
          sessionId: "s_bad",
          turnId: "t_bad",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
            effort: "high",
          },
          prompt: "nope",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(rejected.status, "failed");
      assert.equal(rejected.nativeContextRecoverable, false);

      const events: HarnessStreamEvent[] = [];
      const ok = await adapter.runTurn(
        {
          sessionId: "s_ok",
          turnId: "t_ok",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "run tool",
          cwd: dir,
          tracingEnabled: false,
        },
        (e) => events.push(e),
      );

      assert.equal(ok.status, "completed");
      assert.equal(ok.resultText, "FINAL_OK");
      assert.equal(
        ok.observedTarget?.model,
        "custom_provider:star-local/star-local",
      );
      assert.equal(ok.observedTarget?.provider, "custom_provider:star-local");
      assert.equal(ok.observedTarget?.effort, undefined);

      // Replay suppressed, no fake thought transcript item created from thoughtTokens.
      const transcripts = events.filter((e) => e.kind === "transcript_item");
      assert.equal(
        transcripts.some((t) =>
          t.contentText?.includes("REPLAY_IN_TURN_SHOULD_DROP"),
        ),
        false,
      );
      assert.equal(
        transcripts.some((t) => t.itemKind === "thought"),
        false,
      );

      const childTools = events.filter(
        (e): e is Extract<HarnessStreamEvent, { kind: "tool_call" }> =>
          e.kind === "tool_call" && e.toolCallId === "tc_child",
      );
      assert.equal(childTools.at(-1)?.parentToolCallId, "tc_parent");

      const usage = events.find((e) => e.kind === "usage");
      assert.ok(usage?.kind === "usage");
      assert.equal(usage.tokens?.reasoningOutputTokens, 99);
      assert.equal(usage.tokens?.totalTokens, undefined);

      // Verify -32002 on cold resume marks nativeContextRecoverable: false and never calls session/new.
      const adapterNotFound = createMcodeAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: {
          PATH: binDir,
          HOME: dir,
          FAKE_ACP_SCENARIO: "resume_not_found",
        },
      });
      try {
        const beforeCount = readRpcLog(rpcLogPath).length;
        const failedResume = await adapterNotFound.runTurn(
          {
            sessionId: "s_missing",
            turnId: "t_missing",
            nativeSessionId: "mcode_sess_gone",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "continue",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(failedResume.status, "failed");
        assert.equal(failedResume.nativeContextRecoverable, false);
        const newCalls = readRpcLog(rpcLogPath).slice(beforeCount);
        assert.equal(
          newCalls.some((c) => c.method === "session/resume"),
          true,
        );
        assert.equal(
          newCalls.some((c) => c.method === "session/new"),
          false,
        );
      } finally {
        await adapterNotFound.shutdown();
      }
    } finally {
      await adapter.shutdown();
    }
  });

  void it("handles replay during session/resume, cancellation settlement races, crash -> lost, and divergence without echoing", async () => {
    const dir = createTempDir("acp-races-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");

    // 1. Replay suppression during session/resume + cancellation on slow turn.
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "resume_with_replay",
      rpcLogPath,
    });
    const resumeAdapter = createMcodeAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const evs: HarnessStreamEvent[] = [];
      const res = await resumeAdapter.runTurn(
        {
          sessionId: "s_res",
          turnId: "t_res",
          nativeSessionId: "mcode_sess_prev",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "new msg",
          cwd: dir,
          tracingEnabled: false,
        },
        (e) => evs.push(e),
      );
      assert.equal(res.status, "completed");
      assert.equal(res.resultText?.includes("OLD_REPLAYED_HISTORY"), false);
      assert.equal(
        evs.some(
          (e) =>
            e.kind === "transcript_item" &&
            e.contentText?.includes("OLD_REPLAYED_HISTORY"),
        ),
        false,
      );
    } finally {
      await resumeAdapter.shutdown();
    }

    // 2. Crash mid turn -> lost + process_crashed + hasTranscriptGap: true.
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "crash_mid_turn",
      rpcLogPath,
    });
    const crashAdapter = createMcodeAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const crashed = await crashAdapter.runTurn(
        {
          sessionId: "s_crash",
          turnId: "t_crash",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "boom",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(crashed.status, "lost");
      assert.equal(crashed.error?.code, "process_crashed");
      assert.equal(crashed.hasTranscriptGap, true);
    } finally {
      await crashAdapter.shutdown();
    }

    // 3. Cancel before natural completion + late cancel not cancelling next turn.
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "slow_prompt_or_cancel",
      rpcLogPath,
    });
    const cancelAdapter = createMcodeAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const cancelPromise = cancelAdapter.runTurn(
        {
          sessionId: "s_cancel",
          turnId: "t_cancel_1",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "wait",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
        () => {
          setTimeout(() => {
            void cancelAdapter.interruptTurn("t_cancel_1");
          }, 40);
        },
      );
      const t1Outcome = await cancelPromise;
      assert.equal(t1Outcome.status, "interrupted");

      // Next turn on same session succeeds without getting cancelled by t_cancel_1.
      const t2Outcome = await cancelAdapter.runTurn(
        {
          sessionId: "s_cancel",
          turnId: "t_cancel_2",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "follow up",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(t2Outcome.status, "completed");
    } finally {
      await cancelAdapter.shutdown();
    }

    // 4. Divergence vs omit_config_echo (never echoes requested target).
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      scenario: "diverge_config",
      rpcLogPath,
    });
    const divAdapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir, STAR_DISABLE_AGY_QUOTA: "1" },
    });
    try {
      const divEvents: HarnessStreamEvent[] = [];
      const divRes = await divAdapter.runTurn(
        {
          sessionId: "s_div",
          turnId: "t_div",
          target: { harness: "agy", model: "gemini-pro-orchestrator" },
          prompt: "hi",
          cwd: dir,
          tracingEnabled: false,
        },
        (e) => divEvents.push(e),
      );
      assert.equal(divRes.observedTarget?.model, "gemini-4-carbon");
      assert.equal(
        divEvents.some(
          (e) =>
            e.kind === "transcript_item" &&
            e.extraFields?.targetDivergence === true,
        ),
        true,
      );

      const noEchoAdapter = new AcpAdapter({
        harness: "agy",
        commandName: "agy",
        pool: new StdioWorkerPool(),
        daemonEnv: {
          PATH: binDir,
          HOME: dir,
          FAKE_ACP_SCENARIO: "omit_config_echo",
          STAR_DISABLE_AGY_QUOTA: "1",
        },
      });
      try {
        const noEcho = await noEchoAdapter.runTurn(
          {
            sessionId: "s_noecho",
            turnId: "t_noecho",
            target: { harness: "agy", model: "gemini-pro-orchestrator" },
            prompt: "hi",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(noEcho.observedTarget?.model, undefined);
      } finally {
        await noEchoAdapter.shutdown();
      }
    } finally {
      await divAdapter.shutdown();
    }
  });

  void it("refreshes agy usage in background without blocking probe or runTurn, and does not let historical 429 block new requests", async () => {
    const dir = createTempDir("acp-quota-bg-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      usageDelayMs: 650,
      scenario: "rate_limit_then_recover",
      rpcLogPath,
    });

    const bgSnapshots: Array<{
      harness: string;
      windows: readonly { windowKey: string }[];
    }> = [];
    const adapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
      onBackgroundQuotaSnapshot: (snap) => bgSnapshots.push(snap),
    });

    try {
      const t0 = Date.now();
      const probe = await adapter.probe(dir);
      const probeElapsedMs = Date.now() - t0;
      assert.equal(probe.health.status, "ready");
      assert.equal(
        probeElapsedMs < 500,
        true,
        `probe took ${probeElapsedMs}ms (blocked by usage!)`,
      );

      const evs1: HarnessStreamEvent[] = [];
      const turn1 = await adapter.runTurn(
        {
          sessionId: "s_q1",
          turnId: "t_q1",
          target: { harness: "agy", model: "gemini-4-neon" },
          prompt: "first",
          cwd: dir,
          tracingEnabled: false,
        },
        (e) => evs1.push(e),
      );
      assert.equal(turn1.status, "failed");
      assert.equal(turn1.error?.code, "rate_limited");
      assert.equal(
        evs1.some(
          (e) =>
            e.kind === "quota_snapshot" &&
            e.snapshot.rateLimitError !== undefined,
        ),
        true,
      );

      // Historical 429 error must NOT block subsequent turns.
      const turn2 = await adapter.runTurn(
        {
          sessionId: "s_q1",
          turnId: "t_q2",
          target: { harness: "agy", model: "gemini-4-neon" },
          prompt: "retry",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(turn2.status, "completed");

      // Wait for background agy usage refresh to settle.
      await new Promise((r) => setTimeout(r, 850));
      const fullBg = bgSnapshots.find((s) => s.windows.length === 4);
      assert.ok(fullBg !== undefined);
      assert.deepEqual(fullBg.windows.map((w) => w.windowKey).toSorted(), [
        "3p:5h",
        "3p:weekly",
        "gemini:5h",
        "gemini:weekly",
      ]);
    } finally {
      await adapter.shutdown();
    }
  });
});
