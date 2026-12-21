import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";

import { z } from "zod";

import {
  AcpAdapter,
  createAgyAdapter,
  createMcodeAdapter,
} from "../../src/adapters/acp-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import type {
  HarnessStreamEvent,
  HarnessWorkerHandle,
} from "../../src/adapters/types.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";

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

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const argvLogEntrySchema = z.object({
  argv: z.array(z.string()).optional(),
  pid: z.number().optional(),
  grandchildPid: z.number().optional(),
});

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
import { spawn } from "node:child_process";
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
  if (scenario === "usage_stdout_429") {
    process.stdout.write(JSON.stringify({ error: { code: 429, message: "HTTP 429 quota exceeded in stdout" } }) + "\\n");
    process.exit(1);
  }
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
    if (scenario === "new_rate_limited") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: "HTTP 429 Too Many Requests during session/new" } });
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
    if (scenario === "resume_auth_failed") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required on session/resume" } });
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
    if (scenario === "config_rate_limited" && msg.params.configId === "model") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: 429, message: "HTTP 429 quota exceeded during set_config_option" } });
      return;
    }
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
      if (scenario === "cancel_loses_to_end_turn") {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: msg.params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_natural_win",
              content: { type: "text", text: "NATURAL_END_TURN_WON" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: active.rpcId,
          result: { stopReason: "end_turn" },
        });
        return;
      }
      if (scenario === "cancel_loses_to_error") {
        send({
          jsonrpc: "2.0",
          id: active.rpcId,
          error: { code: -32603, message: "Natural backend inference failure" },
        });
        return;
      }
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

    if (scenario === "spawn_group_and_hang") {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
      if (argvLogPath && child.pid !== undefined) {
        appendFileSync(argvLogPath, JSON.stringify({ grandchildPid: child.pid, pid: process.pid }) + "\\n");
      }
      const timer = setTimeout(() => {}, 60000);
      activePrompts.set(sid, { rpcId: msg.id, timer });
      return;
    }

    if (scenario === "cancel_loses_to_end_turn" || scenario === "cancel_loses_to_error") {
      const timer = setTimeout(() => {
        activePrompts.delete(sid);
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 5000);
      activePrompts.set(sid, { rpcId: msg.id, timer });
      return;
    }

    if (scenario === "rich_acp_frames") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_meta_only",
            title: "inspect",
            kind: "read",
            _meta: { traceTag: "meta-only-frame" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_placeholder",
            title: "edit",
            kind: "edit",
            status: "pending",
            rawInput: {},
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_placeholder",
            status: "in_progress",
            rawInput: { path: "sample.txt" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_placeholder",
            status: "completed",
            content: [
              { type: "content", content: { type: "text", text: "DIFF_APPLIED" } },
              { type: "diff", path: "sample.txt", oldText: "old", newText: "new" },
            ],
            locations: [{ path: "sample.txt", line: 10 }],
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_inprog_only",
            title: "search",
            kind: "search",
            _meta: { stage: "start" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_inprog_only",
            status: "in_progress",
            rawInput: { query: "needle" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_inprog_only",
            status: "completed",
            rawOutput: { matches: 2 },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_orphan_child",
            title: "read",
            kind: "read",
            status: "completed",
            rawInput: { path: "child.txt" },
            rawOutput: { content: [{ type: "text", text: "CHILD_OUT" }] },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_ptc_parent",
            title: "run_code",
            kind: "other",
            status: "completed",
            rawInput: { code: "tools.read()" },
            rawOutput: {
              content: [{ type: "text", text: "PARENT_OUT" }],
              details: {
                ptc: {
                  child_calls: [
                    { child_tool_call_id: "tc_orphan_child", parent_tool_call_id: "tc_ptc_parent" },
                  ],
                },
              },
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "custom_vendor_update",
            id: "cv_1",
            vendorFlag: true,
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg_rich",
            content: { type: "text", text: "RICH_OK" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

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
        const probeOutcome = await coordinator.doctorChecked({
          cwd: dir,
          refresh: true,
        });
        assert.equal(probeOutcome.ok, true);
        if (!probeOutcome.ok) return;
        const probeRes = probeOutcome.data;
        assert.equal(probeRes.ok, false);
        assert.equal(probeRes.overallStatus, "unhealthy");
        assert.equal(probeRes.harnessesSummary?.canDispatch, false);
        assert.equal(probeRes.harnessesSummary?.readyCount, 0);
        assert.equal(probeRes.storageCheck?.capacityBlocked, false);
        const agyHealth = probeRes.diagnostics?.harnesses.find(
          (h) => h.harness === "agy",
        );
        const mcodeHealth = probeRes.diagnostics?.harnesses.find(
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

  void it("runs concurrent sessions across different workspaces on distinct exclusive processes, reuses each session's process across turns, and supports closeSession & evictIdleWorkers", async () => {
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

      const statsAfterConcurrent = adapter.getWorkerPoolStats();
      assert.equal(statsAfterConcurrent.managedProcesses.length, 2);
      assert.equal(statsAfterConcurrent.hits, 0);

      const promptPids = new Set(
        readRpcLog(rpcLogPath)
          .filter((c) => c.method === "session/prompt")
          .map((c) => c.pid),
      );
      assert.equal(promptPids.size, 2);

      // Same-session follow-up turn reuses its own exclusive worker process.
      const turnA2 = await adapter.runTurn(
        {
          sessionId: "star_a",
          turnId: "turn_a_2",
          nativeSessionId: turnA.observedTarget?.nativeSessionId,
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "work A2",
          cwd: wsA,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(turnA2.status, "completed");
      assert.equal(adapter.getWorkerPoolStats().managedProcesses.length, 2);
      assert.equal(adapter.getWorkerPoolStats().hits >= 1, true);

      // Closing star_a terminates only star_a's worker process.
      await adapter.closeSession("star_a");
      assert.equal(adapter.getWorkerPoolStats().managedProcesses.length, 1);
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

  void it("reports pgid on workerHandle and lets close --force / kill terminate unknown ACP turn process groups", async () => {
    const dir = createTempDir("acp-pgid-");
    const binDir = path.join(dir, "bin");
    const repoDir = path.join(dir, "repo");
    const stateDir = path.join(dir, "state");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@star.local"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Star Test"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "# acp pgid\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const rpcLogPath = path.join(dir, "rpc.log");
    const argvLogPath = path.join(dir, "argv.log");
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      scenario: "spawn_group_and_hang",
      rpcLogPath,
      argvLogPath,
    });

    // 1. Direct adapter workerHandle check: pgid must be populated on Linux.
    const pool = new StdioWorkerPool();
    const adapter = createAgyAdapter({
      pool,
      daemonEnv: { PATH: binDir, HOME: dir, STAR_DISABLE_AGY_QUOTA: "1" },
    });
    let resolveHandle!: (h: HarnessWorkerHandle) => void;
    const handlePromise = new Promise<HarnessWorkerHandle>((resolve) => {
      resolveHandle = resolve;
    });
    try {
      const turnPromise = adapter.runTurn(
        {
          sessionId: "s_pgid_unit",
          turnId: "t_pgid_unit",
          target: { harness: "agy", model: "gemini-4-neon" },
          prompt: "hang",
          cwd: repoDir,
          tracingEnabled: false,
        },
        () => {},
        (h) => {
          resolveHandle(h);
        },
      );
      const capturedHandle = await Promise.race([
        handlePromise,
        new Promise<never>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for workerHandle")),
            3000,
          );
        }),
      ]);
      assert.ok(capturedHandle.pid !== undefined && capturedHandle.pid > 0);
      if (process.platform !== "win32") {
        assert.equal(capturedHandle.pgid, capturedHandle.pid);
      }
      await adapter.shutdown();
      await turnPromise;
    } finally {
      await adapter.shutdown();
    }

    // 2. Full daemon crash -> restart reconcile (`unknown`) -> `close --force` (`aborted`) kills -pgid group including grandchild!
    const daemonBinDir = path.join(dir, "daemon-bin");
    mkdirSync(daemonBinDir, { recursive: true });
    const daemonArgvLogPath = path.join(dir, "daemon-argv.log");
    installFakeAcpBinary(daemonBinDir, "agy", {
      versionString: "agy 1.5.30",
      scenario: "spawn_group_and_hang",
      rpcLogPath: path.join(dir, "daemon-rpc.log"),
      argvLogPath: daemonArgvLogPath,
    });
    const sockDir = mkdtempSync(path.join(os.tmpdir(), "acp-sock-"));
    tempDirs.push(sockDir);
    const socketPath = path.join(sockDir, "d.sock");
    const daemonEnv = sanitizeIsolatedBaseEnv(process.env, {
      HOME: dir,
      MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
      CODEX_HOME: path.join(dir, "codex-home"),
      STAR_STATE_DIR: stateDir,
      STAR_WORKTREES_DIR: path.join(dir, "worktrees"),
      STAR_SOCKET_PATH: socketPath,
      STAR_DISABLE_AGY_QUOTA: "1",
      PATH: `${daemonBinDir}${path.delimiter}${process.env.PATH ?? ""}`,
    });

    const daemon1 = await ensureDaemonClient({ env: daemonEnv });
    const diag1Res = await daemon1.client.diagnostics.$get();
    assert.equal(diag1Res.status, 200);
    const daemon1Pid = (await diag1Res.json()).pid;

    const invRes = await daemon1.client.v1.sessions.invoke.$post({
      json: {
        harness: "agy",
        model: "gemini-4-neon",
        workspace: "inherit",
        cwd: repoDir,
        prompt: "spawn-group",
      },
    });
    assert.equal(invRes.status, 201);
    const inv = await invRes.json();
    const sessionId = inv.session.sessionId;
    const turnId = inv.turn.turnId;

    let workerPid = 0;
    let grandchildPid = 0;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const lines = readFileSync(daemonArgvLogPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => argvLogEntrySchema.parse(JSON.parse(l)));
        const found = lines.findLast((l) => l.grandchildPid !== undefined);
        if (found?.grandchildPid !== undefined && found.pid !== undefined) {
          grandchildPid = found.grandchildPid;
          workerPid = found.pid;
          break;
        }
      } catch {
        // Wait for fake binary to spawn grandchild.
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(workerPid > 0 && isPidAlive(workerPid));
    assert.ok(grandchildPid > 0 && isPidAlive(grandchildPid));

    // Crash daemon1 via SIGKILL without touching the ACP worker process group.
    process.kill(daemon1Pid, "SIGKILL");
    const exitDeadline = Date.now() + 4000;
    while (Date.now() < exitDeadline && isPidAlive(daemon1Pid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(isPidAlive(daemon1Pid), false);

    // Reconnect via daemon2 -> runs reconcileInflightTurnsOnStartup() -> turn is `unknown`.
    const daemon2 = await ensureDaemonClient({ env: daemonEnv });
    const diag2Res = await daemon2.client.diagnostics.$get();
    assert.equal(diag2Res.status, 200);
    const daemon2Pid = (await diag2Res.json()).pid;
    try {
      const statusRes = await daemon2.client.v1.turns[":turnId"].status.$get({
        param: { turnId },
      });
      assert.equal(statusRes.status, 200);
      const statusData = await statusRes.json();
      assert.equal(statusData.turn.status, "unknown");

      const closeRes = await daemon2.client.v1.sessions[
        ":sessionId"
      ].close.$post({
        param: { sessionId },
        json: { force: true },
      });
      assert.equal(closeRes.status, 200);
      const closed = await closeRes.json();
      assert.equal(closed.session.lifecycle, "aborted");
      assert.equal(closed.session.summaryStatus, "aborted");
      assert.equal(isPidAlive(workerPid), false);
      assert.equal(isPidAlive(grandchildPid), false);
    } finally {
      try {
        process.kill(daemon2Pid, "SIGTERM");
      } catch {
        // Already dead.
      }
      const stopDeadline = Date.now() + 4000;
      while (Date.now() < stopDeadline && isPidAlive(daemon2Pid)) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  });

  void it("persists placeholder rawInput updates, in_progress input completeness=complete, no-rawInput/Output frames, native_other, and link-only ptc.child_calls in SQLite", async () => {
    const dir = createTempDir("acp-coord-");
    const binDir = path.join(dir, "bin");
    const repoDir = path.join(dir, "repo");
    const stateDir = path.join(dir, "state");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "t@star.local"], {
      cwd: repoDir,
    });
    execFileSync("git", ["config", "user.name", "Star Test"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "# acp coord\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const rpcLogPath = path.join(dir, "rpc.log");
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "rich_acp_frames",
      rpcLogPath,
    });

    const storage = new StarStorage({
      dbPath: path.join(stateDir, "star.sqlite"),
      stateDir,
      nodeId: "node-acp-coord",
      minFreeDiskBytes: 0,
    });
    const coordinator = new DaemonCoordinator({
      storage,
      daemonEnv: {
        PATH: binDir,
        HOME: dir,
        STAR_STATE_DIR: stateDir,
      },
      dbInitMs: 1,
    });

    try {
      const inv = await coordinator.invoke({
        harness: "mcode",
        model: "custom_provider:star-local/star-local",
        workspace: "inherit",
        cwd: repoDir,
        prompt: "rich-acp",
      });
      assert.equal(inv.ok, true);
      if (!inv.ok) return;

      const wait = await coordinator.waitForTurns({
        targets: [inv.body.turn.turnId],
        mode: "all",
        timeoutMs: 10_000,
      });
      assert.equal(wait.ok, true);
      if (!wait.ok) return;
      assert.equal(wait.body.turns[0]?.status, "completed");

      const txRes = storage.listTranscriptPage({
        scope: "turn",
        sessionId: inv.body.session.sessionId,
        turnId: inv.body.turn.turnId,
      });
      assert.equal(txRes.ok, true);
      if (!txRes.ok) return;
      const toolsRes = storage.listToolCallsPage({
        scope: "turn",
        sessionId: inv.body.session.sessionId,
        turnId: inv.body.turn.turnId,
      });
      assert.equal(toolsRes.ok, true);
      if (!toolsRes.ok) return;
      const tx = {
        items: txRes.page.items,
        toolCalls: toolsRes.page.items,
      };

      // 1. Placeholder `{}` then real `{ path: "sample.txt" }` -> tool_calls.input_entry_id points to `{ path: "sample.txt" }` and completeness is `complete`.
      const placeholderTc = tx.toolCalls.find(
        (t) => t.toolCallId === "tc_placeholder",
      );
      assert.ok(placeholderTc?.inputEntryId !== undefined);
      const placeholderInRec = storage.getTranscriptRecord(
        placeholderTc.inputEntryId,
      );
      assert.deepEqual(JSON.parse(placeholderInRec?.contentText ?? ""), {
        path: "sample.txt",
      });
      assert.equal(placeholderInRec?.completeness, "complete");

      // Also top-level ACP `update.content` (content + diff) produced outputEntryId with DIFF_APPLIED and diff text.
      assert.ok(placeholderTc.outputEntryId !== undefined);
      const placeholderOutRec = storage.getTranscriptRecord(
        placeholderTc.outputEntryId,
      );
      assert.ok(placeholderOutRec?.contentText?.includes("DIFF_APPLIED"));
      assert.ok(placeholderOutRec?.contentText?.includes("new"));

      // 2. Tool with `rawInput` delivered ONLY on `in_progress` frame gets input entry completeness === "complete".
      const inprogTc = tx.toolCalls.find(
        (t) => t.toolCallId === "tc_inprog_only",
      );
      assert.ok(inprogTc?.inputEntryId !== undefined);
      const inprogInRec = storage.getTranscriptRecord(inprogTc.inputEntryId);
      assert.equal(inprogInRec?.completeness, "complete");

      // 3. Tool frame without rawInput/rawOutput carrying `_meta` (`tc_meta_only`) retains its `nativePayload` in transcript_entries.
      const metaOnlyEntry = tx.items.find(
        (i) => i.toolCallId === "tc_meta_only",
      );
      assert.ok(metaOnlyEntry !== undefined);
      const metaOnlyRec = storage.getTranscriptRecord(metaOnlyEntry.entryId);
      assert.equal(
        JSON.stringify(metaOnlyRec?.nativePayload ?? null).includes(
          "meta-only-frame",
        ),
        true,
      );

      // 4. Unknown sessionUpdate `custom_vendor_update` persisted as kind="native_other".
      const nativeOtherItem = tx.items.find(
        (i) =>
          i.kind === "native_other" && i.nativeType === "custom_vendor_update",
      );
      assert.ok(nativeOtherItem !== undefined);
      const nativeOtherRec = storage.getTranscriptRecord(
        nativeOtherItem.entryId,
      );
      assert.ok(nativeOtherRec?.nativePayload !== undefined);

      // 5. `ptc.child_calls` backfill updates `parentToolCallId` WITHOUT inserting duplicate output entry or dropping `nativePayload`.
      const childTc = tx.toolCalls.find(
        (t) => t.toolCallId === "tc_orphan_child",
      );
      assert.equal(childTc?.parentToolCallId, "tc_ptc_parent");
      assert.ok(childTc?.outputEntryId !== undefined);
      const childOutRec = storage.getTranscriptRecord(childTc.outputEntryId);
      assert.ok(
        childOutRec?.nativePayload !== undefined,
        "Child output_entry_id must NOT be overwritten by synthetic entry lacking nativePayload",
      );
      const childEntries = tx.items.filter(
        (i) => i.toolCallId === "tc_orphan_child",
      );
      const childOutputEntriesWithOutText = childEntries.filter((i) => {
        const rec = storage.getTranscriptRecord(i.entryId);
        return rec?.contentText === "CHILD_OUT";
      });
      assert.equal(
        childOutputEntriesWithOutText.length,
        1,
        "Child completion output must not be duplicated during ptc.child_calls backfill",
      );
    } finally {
      await coordinator.shutdown();
      storage.close();
    }
  });

  void it("records pre-prompt 401/429 quota_snapshot, aborts agy usage on shutdown without 20s tail, and falls back to stdout on error", async () => {
    const dir = createTempDir("acp-quota-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");
    const argvLogPath = path.join(dir, "argv.log");

    // 1. Outer catch 429 on session/new, -32000 on session/resume, 429 on session/set_config_option emit quota_snapshot.
    for (const [scenario, nativeSessionId, model, expectedField] of [
      ["new_rate_limited", undefined, "gemini-4-neon", "rateLimitError"],
      ["resume_auth_failed", "agy_prev_sess", "gemini-4-neon", "authError"],
      [
        "config_rate_limited",
        undefined,
        "gemini-pro-orchestrator",
        "rateLimitError",
      ],
    ] as const) {
      installFakeAcpBinary(binDir, "agy", {
        versionString: "agy 1.5.30",
        scenario,
        rpcLogPath,
        argvLogPath,
      });
      const adapter = createAgyAdapter({
        pool: new StdioWorkerPool(),
        daemonEnv: { PATH: binDir, HOME: dir, STAR_DISABLE_AGY_QUOTA: "1" },
      });
      try {
        const events: HarnessStreamEvent[] = [];
        const outcome = await adapter.runTurn(
          {
            sessionId: `s_${scenario}`,
            turnId: `t_${scenario}`,
            ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
            target: { harness: "agy", model },
            prompt: "hi",
            cwd: dir,
            tracingEnabled: false,
          },
          (e) => events.push(e),
        );
        assert.equal(outcome.status, "failed");
        const snapEvent = events.find((e) => e.kind === "quota_snapshot");
        assert.ok(
          snapEvent !== undefined && snapEvent.kind === "quota_snapshot",
          `Expected quota_snapshot on ${scenario}`,
        );
        assert.ok(snapEvent.snapshot[expectedField] !== undefined);
      } finally {
        await adapter.shutdown();
      }
    }

    // 2. Slow `agy usage --json` (15s) aborts immediately on `shutdown()` and terminates child process.
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      usageDelayMs: 15_000,
      scenario: "normal",
      rpcLogPath,
      argvLogPath,
    });
    const slowQuotaAdapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    const probeRes = await slowQuotaAdapter.probe(dir);
    assert.equal(probeRes.health.status, "ready");
    // Wait briefly so background `agy usage --json` child process starts and logs its PID.
    let usagePid = 0;
    const waitPidDeadline = Date.now() + 2000;
    while (Date.now() < waitPidDeadline) {
      const entries = readFileSync(argvLogPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => argvLogEntrySchema.parse(JSON.parse(l)));
      const usageEntry = entries.findLast((e) => e.argv?.[0] === "usage");
      if (usageEntry?.pid !== undefined) {
        usagePid = usageEntry.pid;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(usagePid > 0);
    const tShutdownStart = Date.now();
    await slowQuotaAdapter.shutdown();
    const shutdownElapsedMs = Date.now() - tShutdownStart;
    assert.equal(
      shutdownElapsedMs < 2000,
      true,
      `shutdown took ${shutdownElapsedMs}ms (did not abort agy usage --json!)`,
    );
    let usageStillAlive = true;
    try {
      process.kill(usagePid, 0);
    } catch {
      usageStillAlive = false;
    }
    assert.equal(
      usageStillAlive,
      false,
      "agy usage --json child process leaked after shutdown()",
    );

    // 3. Empty stderr + 429 on stdout falls back to stdout in probeQuota().
    installFakeAcpBinary(binDir, "agy", {
      versionString: "agy 1.5.30",
      scenario: "usage_stdout_429",
      rpcLogPath,
      argvLogPath,
    });
    const stdoutErrAdapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const snap = await stdoutErrAdapter.probeQuota();
      assert.ok(snap !== undefined);
      assert.ok(snap.rateLimitError?.includes("429"));
    } finally {
      await stdoutErrAdapter.shutdown();
    }
  });

  void it("settles cancel-vs-end_turn as completed and cancel-vs-natural-error as failed", async () => {
    const dir = createTempDir("acp-cancel-race-");
    const binDir = path.join(dir, "bin");
    mkdirSync(binDir, { recursive: true });
    const rpcLogPath = path.join(dir, "rpc.log");

    // 1. session/cancel sent, harness returns stopReason="end_turn" -> completed.
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "cancel_loses_to_end_turn",
      rpcLogPath,
    });
    const adapterEndTurn = createMcodeAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const res = await adapterEndTurn.runTurn(
        {
          sessionId: "s_race_1",
          turnId: "t_race_1",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "race-end-turn",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
        () => {
          setTimeout(() => {
            void adapterEndTurn.interruptTurn("t_race_1");
          }, 40);
        },
      );
      assert.equal(res.status, "completed");
      assert.equal(res.resultText, "NATURAL_END_TURN_WON");
      assert.equal(
        readRpcLog(rpcLogPath).some((c) => c.method === "session/cancel"),
        true,
      );
    } finally {
      await adapterEndTurn.shutdown();
    }

    // 2. session/cancel sent, harness rejects with natural backend RPC error (-32603) -> failed.
    installFakeAcpBinary(binDir, "mcode", {
      versionString: "mcode 0.8.8",
      scenario: "cancel_loses_to_error",
      rpcLogPath,
    });
    const adapterErr = createMcodeAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: { PATH: binDir, HOME: dir },
    });
    try {
      const beforeCount = readRpcLog(rpcLogPath).length;
      const res = await adapterErr.runTurn(
        {
          sessionId: "s_race_2",
          turnId: "t_race_2",
          target: {
            harness: "mcode",
            model: "custom_provider:star-local/star-local",
          },
          prompt: "race-error",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
        () => {
          setTimeout(() => {
            void adapterErr.interruptTurn("t_race_2");
          }, 40);
        },
      );
      assert.equal(res.status, "failed");
      assert.equal(res.error?.code, "harness_error");
      assert.equal(
        readRpcLog(rpcLogPath)
          .slice(beforeCount)
          .some((c) => c.method === "session/cancel"),
        true,
      );
    } finally {
      await adapterErr.shutdown();
    }
  });

  void it(
    "protects workspace during ACP session/prompt timeout, corrupt stdout, and live -pgid tool exit",
    {
      timeout: 30_000,
    },
    async () => {
      const dir = createTempDir("acp-dispatch-uncertain-");
      const binDir = path.join(dir, "bin");
      const stateDir = path.join(dir, "state");
      const worktreesDir = path.join(dir, "worktrees");
      const repoDir = path.join(dir, "repo");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@star.local"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "user.name", "Star Test"], {
        cwd: repoDir,
      });
      writeFileSync(
        path.join(repoDir, "README.md"),
        "# acp dispatch\n",
        "utf8",
      );
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const promptLogPath = path.join(dir, "acp-prompt.log");
      const releaseGatePath = path.join(dir, "release-acp.gate");
      const corruptStopPath = path.join(dir, "stop-corrupt.gate");
      const grandchildPidPath = path.join(dir, "acp-gc.pid");
      const grandchildGatePath = path.join(dir, "acp-gc.gate");

      writeExecutableScript(
        path.join(binDir, "mcode"),
        `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}

const promptLogPath = ${JSON.stringify(promptLogPath)};
const releaseGatePath = ${JSON.stringify(releaseGatePath)};
const corruptStopPath = ${JSON.stringify(corruptStopPath)};
const grandchildPidPath = ${JSON.stringify(grandchildPidPath)};
const grandchildGatePath = ${JSON.stringify(grandchildGatePath)};

let seq = 0;
const cwds = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    const sid = "mcode_sess_" + String(++seq);
    cwds.set(sid, msg.params.cwd);
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{
          id: "model",
          category: "model",
          type: "select",
          currentValue: "custom_provider:star-local/star-local",
          options: [{ value: "custom_provider:star-local/star-local", name: "star-local" }],
        }],
      },
    });
    return;
  }
  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
    return;
  }
  if (msg.method === "session/close") {
    cwds.delete(msg.params.sessionId);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const cwd = cwds.get(sid);
    const text = msg.params.prompt?.[0]?.text ?? "";
    appendFileSync(promptLogPath, text + "\\n", "utf8");

    if (text === "explicit-reject") {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Explicit ACP rejection" } });
      return;
    }

    if (text === "corrupt-stdout") {
      const f = path.join(cwd, "acp-corrupt.txt");
      let i = 0;
      const iv = setInterval(() => {
        i += 1;
        appendFileSync(f, "corrupt-" + i + "\\n", "utf8");
        if (existsSync(corruptStopPath)) {
          clearInterval(iv);
        }
      }, 25);
      process.stdout.write("<<<NOT_JSON_RPC_LINE>>>\\n");
      return;
    }

    if (text === "crash-with-live-tool") {
      const toolTarget = path.join(cwd, "acp-tool.txt");
      const child = spawn(
        process.execPath,
        [
          "-e",
          "const fs = require('fs'); let i = 0; const iv = setInterval(() => { i += 1; fs.appendFileSync(process.argv[1], 'tick:' + i + ';'); if (fs.existsSync(process.argv[2])) { clearInterval(iv); process.exit(0); } }, 25);",
          toolTarget,
          grandchildGatePath,
        ],
        { stdio: "ignore" },
      );
      writeFileSync(grandchildPidPath, String(child.pid), "utf8");
      setTimeout(() => process.exit(1), 80);
      return;
    }

    const progressFile = path.join(cwd, "acp-progress.txt");
    let count = 0;
    const writer = setInterval(() => {
      count += 1;
      appendFileSync(progressFile, "write-" + count + "\\n", "utf8");
      if (existsSync(releaseGatePath)) {
        clearInterval(writer);
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_acp_late",
              content: { type: "text", text: "ACP late completion settled cleanly" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      }
    }, 25);
  }
});
`,
      );

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: dir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        CODEX_HOME: path.join(dir, "codex-home"),
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "codex", "opencode"]),
          dir,
        ),
      });

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-acp-dispatch",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: env,
        dbInitMs: 1,
        dispatchAckTimeoutMs: 250,
      });

      try {
        // 1. Explicit pre-execution RPC error -> settles as `failed`.
        const rejected = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "explicit-reject",
        });
        assert.equal(rejected.ok, true);
        if (!rejected.ok) return;
        const waitRej = await coordinator.waitForTurns({
          targets: [rejected.body.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitRej.ok, true);
        if (!waitRej.ok) return;
        assert.equal(waitRej.body.satisfied, true);
        assert.equal(waitRej.body.turns[0]?.status, "failed");
        assert.deepStrictEqual(waitRej.body.unknownTurnIds, []);

        // 2. Delayed session/prompt response beyond dispatchAckTimeoutMs while writing file:
        // enters `unknown`, keeps worktree protected, settles ONCE on late reply without retry.
        const delayedInv = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "delay-prompt-and-write",
        });
        assert.equal(delayedInv.ok, true);
        if (!delayedInv.ok) return;
        const delayedSessionId = delayedInv.body.session.sessionId;
        const delayedTurnId = delayedInv.body.turn.turnId;
        const wtPath = delayedInv.body.session.workspace.worktreePath!;

        const waitUnk = await coordinator.waitForTurns({
          targets: [delayedTurnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitUnk.ok, true);
        if (!waitUnk.ok) return;
        assert.equal(waitUnk.body.satisfied, false);
        assert.deepStrictEqual(waitUnk.body.unknownTurnIds, [delayedTurnId]);
        assert.equal(waitUnk.body.turns[0]?.status, "unknown");

        const ownership = storage.getTurnOwnership(delayedTurnId);
        assert.ok(
          ownership?.workerPid !== undefined && ownership.workerPid > 0,
        );
        assert.equal(ownership?.dispatchState, "uncertain");
        assert.equal(ownership?.unknownReason, "dispatch_ack_timeout");

        const progressPath = path.join(wtPath, "acp-progress.txt");
        while (!existsSync(progressPath)) {
          await new Promise((r) => setTimeout(r, 20));
        }
        const snap1 = readFileSync(progressPath, "utf8");
        let snap2 = snap1;
        const writeDeadline = Date.now() + 1000;
        while (snap2 === snap1 && Date.now() < writeDeadline) {
          await new Promise((r) => setTimeout(r, 25));
          snap2 = readFileSync(progressPath, "utf8");
        }
        assert.notEqual(snap2, snap1);

        const sendBlocked = await coordinator.sendTurn(delayedSessionId, {
          prompt: "blocked-while-unknown",
        });
        assert.equal(sendBlocked.ok, false);
        if (!sendBlocked.ok) {
          assert.equal(sendBlocked.error.status, 409);
        }

        const closeBlocked = await coordinator.closeSession(delayedSessionId);
        assert.equal(closeBlocked.ok, false);
        if (!closeBlocked.ok) {
          assert.equal(closeBlocked.error.status, 409);
        }

        const gcRetained = await coordinator.runGcOutcome();
        assert.equal(gcRetained.ok, true);
        if (!gcRetained.ok) return;
        assert.equal(
          gcRetained.body.removedWorktreePaths.includes(wtPath),
          false,
        );
        assert.equal(existsSync(wtPath), true);

        writeFileSync(releaseGatePath, "release\n", "utf8");
        const lateDeadline = Date.now() + 3000;
        while (Date.now() < lateDeadline) {
          const d = await coordinator.getTurnStatusLive(delayedTurnId);
          if (d?.turn.status === "completed") {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        const waitSettled = await coordinator.waitForTurns({
          targets: [delayedTurnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitSettled.ok, true);
        if (!waitSettled.ok) return;
        assert.equal(waitSettled.body.satisfied, true);
        assert.equal(
          waitSettled.body.turns[0]?.resultText,
          "ACP late completion settled cleanly",
        );
        assert.equal(waitSettled.body.turns[0]?.hasTranscriptGap, true);
        assert.equal(
          storage
            .getMilestones(delayedSessionId, {})
            .filter(
              (m) =>
                m.turnId === delayedTurnId &&
                m.kind === "turn.status_changed" &&
                m.turnStatus === "completed",
            ).length,
          1,
        );
        const sentPrompts = readFileSync(promptLogPath, "utf8")
          .trim()
          .split("\n");
        assert.equal(
          sentPrompts.filter((p) => p === "delay-prompt-and-write").length,
          1,
        );
        await coordinator.closeSession(delayedSessionId, {
          keepWorktree: true,
        });

        // 3. Corrupt stdout while worker remains alive -> enters `unknown` (`adapter_stream_disconnected`).
        const corruptInv = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "corrupt-stdout",
        });
        assert.equal(corruptInv.ok, true);
        if (!corruptInv.ok) return;
        const corruptTurnId = corruptInv.body.turn.turnId;
        const waitCorrupt = await coordinator.waitForTurns({
          targets: [corruptTurnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitCorrupt.ok, true);
        if (!waitCorrupt.ok) return;
        assert.equal(waitCorrupt.body.satisfied, false);
        assert.deepStrictEqual(waitCorrupt.body.unknownTurnIds, [
          corruptTurnId,
        ]);
        assert.equal(
          storage.getTurnOwnership(corruptTurnId)?.unknownReason,
          "adapter_stream_disconnected",
        );
        writeFileSync(corruptStopPath, "stop\n", "utf8");
        const forceClosedCorrupt = await coordinator.closeSession(
          corruptInv.body.session.sessionId,
          { force: true },
        );
        assert.equal(forceClosedCorrupt.ok, true);

        // 4. Worker crash with live grandchild in -pgid -> stays `unknown` until grandchild exits, then `lost`.
        const gcInv = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "crash-with-live-tool",
        });
        assert.equal(gcInv.ok, true);
        if (!gcInv.ok) return;
        const gcTurnId = gcInv.body.turn.turnId;
        const waitGc = await coordinator.waitForTurns({
          targets: [gcTurnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitGc.ok, true);
        if (!waitGc.ok) return;
        assert.equal(waitGc.body.satisfied, false);
        assert.deepStrictEqual(waitGc.body.unknownTurnIds, [gcTurnId]);

        await new Promise((r) => setTimeout(r, 150));
        assert.equal(
          (await coordinator.getTurnStatusLive(gcTurnId))?.turn.status,
          "unknown",
        );
        const gcPid = Number(readFileSync(grandchildPidPath, "utf8").trim());
        assert.doesNotThrow(() => process.kill(gcPid, 0));

        writeFileSync(grandchildGatePath, "stop\n", "utf8");
        const gcDeadline = Date.now() + 5000;
        while (Date.now() < gcDeadline && isPidAlive(gcPid)) {
          await new Promise((r) => setTimeout(r, 25));
        }
        const waitAfterGc = await coordinator.waitForTurns({
          targets: [gcTurnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitAfterGc.ok, true);
        if (!waitAfterGc.ok) return;
        assert.equal(waitAfterGc.body.satisfied, true);
        assert.equal(waitAfterGc.body.turns[0]?.status, "lost");
      } finally {
        writeFileSync(releaseGatePath, "release\n", "utf8");
        writeFileSync(corruptStopPath, "stop\n", "utf8");
        writeFileSync(grandchildGatePath, "stop\n", "utf8");
        await coordinator.shutdown();
      }
    },
  );

  void it(
    "distinguishes silent ACP dispatch_ack_timeout from healthy streaming past dispatchAckTimeoutMs under default 60m promptTimeoutMs",
    { timeout: 15_000 },
    async () => {
      const dir = createTempDir("acp-ack-vs-stream-");
      const binDir = path.join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      const silentReleasePath = path.join(dir, "silent-release.gate");

      writeExecutableScript(
        path.join(binDir, "mcode"),
        `#!${process.execPath}
import { existsSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
const silentReleasePath = ${JSON.stringify(silentReleasePath)};
let seq = 0;
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
  }
  if (msg.method === "session/new") {
    const sid = "mcode_ack_" + String(++seq);
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{
          id: "model",
          category: "model",
          type: "select",
          currentValue: "custom_provider:star-local/star-local",
          options: [{ value: "custom_provider:star-local/star-local", name: "star-local" }],
        }],
      },
    });
  }
  if (msg.method === "session/set_config_option") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    if (text === "silent-hang") {
      const iv = setInterval(() => {
        if (existsSync(silentReleasePath)) {
          clearInterval(iv);
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "msg_silent_late",
                content: { type: "text", text: "Late release after ack timeout" },
              },
            },
          });
          send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        }
      }, 20);
      return;
    }
    if (text === "stream-early-then-slow") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_stream_1",
              content: { type: "text", text: "Early chunk " },
            },
          },
        });
      }, 30);
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_stream_1",
              content: { type: "text", text: "and final chunk" },
            },
          },
        });
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 350);
    }
  }
});
`,
      );

      const pool = new StdioWorkerPool();
      const adapter = createMcodeAdapter({
        pool,
        dispatchAckTimeoutMs: 140,
        daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
          HOME: dir,
          MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
          PATH: buildIsolatedPathWithoutHarnesses(
            `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            new Set(["agy", "codex", "opencode"]),
            dir,
          ),
        }),
      });

      try {
        // 1. Silent hang -> dispatch_ack_timeout fires at ~140ms (well before 60m promptTimeoutMs).
        const silentEvents: HarnessStreamEvent[] = [];
        let sawUncertainResolve!: () => void;
        const sawUncertain = new Promise<void>((r) => {
          sawUncertainResolve = r;
        });
        const silentPromise = adapter.runTurn(
          {
            sessionId: "s_silent",
            turnId: "t_silent",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "silent-hang",
            cwd: dir,
            tracingEnabled: false,
          },
          (e) => {
            silentEvents.push(e);
            if (e.kind === "dispatch_uncertain") {
              sawUncertainResolve();
            }
          },
        );

        const gotTimeout = await Promise.race([
          sawUncertain.then(() => true),
          new Promise<boolean>((r) => setTimeout(() => r(false), 1000)),
        ]);
        assert.equal(
          gotTimeout,
          true,
          "Silent ACP session/prompt must emit dispatch_uncertain within dispatchAckTimeoutMs instead of waiting 60m",
        );
        assert.equal(
          silentEvents.find((e) => e.kind === "dispatch_uncertain")?.reason,
          "dispatch_ack_timeout",
        );
        writeFileSync(silentReleasePath, "go\n", "utf8");
        const silentOut = await silentPromise;
        assert.equal(silentOut.status, "completed");

        // 2. Early session/update before 140ms cancels ack timer -> completing at 350ms produces ZERO dispatch_uncertain or gap!
        const streamEvents: HarnessStreamEvent[] = [];
        let dispatchedCount = 0;
        const streamOut = await adapter.runTurn(
          {
            sessionId: "s_stream",
            turnId: "t_stream",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "stream-early-then-slow",
            cwd: dir,
            tracingEnabled: false,
          },
          (e) => streamEvents.push(e),
          undefined,
          () => {
            dispatchedCount += 1;
          },
        );
        assert.equal(streamOut.status, "completed");
        assert.equal(streamOut.resultText, "Early chunk and final chunk");
        assert.equal(dispatchedCount, 1);
        assert.equal(
          streamEvents.some((e) => e.kind === "dispatch_uncertain"),
          false,
          "Healthy streaming ACP turn must NOT emit dispatch_uncertain after session/update arrives",
        );
        assert.equal(
          streamOut.hasTranscriptGap,
          undefined,
          "Healthy streaming ACP turn must NOT record hasTranscriptGap",
        );
      } finally {
        writeFileSync(silentReleasePath, "go\n", "utf8");
        await adapter.shutdown();
      }
    },
  );

  void it(
    "settles Turn 1 as lost with gap and nativeContextRecoverable=false when ACP child crashes / EPIPEs after stdin.write starts",
    { timeout: 15_000 },
    async () => {
      const dir = createTempDir("acp-epipe-lost-");
      const binDir = path.join(dir, "bin");
      mkdirSync(binDir, { recursive: true });

      writeExecutableScript(
        path.join(binDir, "mcode"),
        `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
let buf = "";
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "mcode", version: "0.8.8" },
          agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
        },
      });
      continue;
    }
    if (msg.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "mcode_epipe_1",
          configOptions: [{
            id: "model",
            category: "model",
            type: "select",
            currentValue: "custom_provider:star-local/star-local",
            options: [{ value: "custom_provider:star-local/star-local", name: "star-local" }],
          }],
        },
      });
      // Immediately exit as soon as session/prompt starts streaming into stdin (EPIPE / fast crash).
      process.stdin.once("data", () => {
        process.exit(1);
      });
      return;
    }
  }
});
`,
      );

      const pool = new StdioWorkerPool();
      const adapter = createMcodeAdapter({
        pool,
        daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
          HOME: dir,
          MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
          PATH: buildIsolatedPathWithoutHarnesses(
            `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            new Set(["agy", "codex", "opencode"]),
            dir,
          ),
        }),
      });

      try {
        const out = await adapter.runTurn(
          {
            sessionId: "s_epipe_acp",
            turnId: "t_epipe_acp",
            target: {
              harness: "mcode",
              model: "custom_provider:star-local/star-local",
            },
            prompt: "x".repeat(512 * 1024),
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(out.status, "lost");
        assert.equal(out.hasTranscriptGap, true);
        assert.equal(out.nativeContextRecoverable, false);
      } finally {
        await adapter.shutdown();
      }
    },
  );

  void it(
    "forwards interruptTurn to adapter and keeps status unknown until real terminal outcome when interrupting an in-flight unknown turn",
    { timeout: 15_000 },
    async () => {
      const dir = createTempDir("acp-interrupt-unknown-");
      const binDir = path.join(dir, "bin");
      const stateDir = path.join(dir, "state");
      const worktreesDir = path.join(dir, "worktrees");
      const repoDir = path.join(dir, "repo");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@star.local"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "user.name", "Star Test"], {
        cwd: repoDir,
      });
      writeFileSync(path.join(repoDir, "README.md"), "# int unknown\n", "utf8");
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const cancelObservedPath = path.join(dir, "cancel-observed.log");

      writeExecutableScript(
        path.join(binDir, "mcode"),
        `#!${process.execPath}
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
const cancelObservedPath = ${JSON.stringify(cancelObservedPath)};
let seq = 0;
const pendingPrompts = new Map();
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
  }
  if (msg.method === "session/new") {
    const sid = "mcode_unk_int_" + String(++seq);
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{
          id: "model",
          category: "model",
          type: "select",
          currentValue: "custom_provider:star-local/star-local",
          options: [{ value: "custom_provider:star-local/star-local", name: "star-local" }],
        }],
      },
    });
  }
  if (msg.method === "session/set_config_option") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  }
  if (msg.method === "session/close") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    pendingPrompts.set(msg.params.sessionId, msg.id);
    return;
  }
  if (msg.method === "session/cancel") {
    const sid = msg.params.sessionId;
    appendFileSync(cancelObservedPath, sid + "\\n", "utf8");
    const reqId = pendingPrompts.get(sid);
    if (reqId !== undefined) {
      pendingPrompts.delete(sid);
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
      }, 60);
    }
  }
});
`,
      );

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: dir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "codex", "opencode"]),
          dir,
        ),
      });

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-acp-unk-int",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: env,
        dbInitMs: 1,
        dispatchAckTimeoutMs: 140,
      });

      try {
        const inv = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "hang-until-cancel",
        });
        assert.equal(inv.ok, true);
        if (!inv.ok) return;
        const turnId = inv.body.turn.turnId;

        const waitUnk = await coordinator.waitForTurns({
          targets: [turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitUnk.ok, true);
        if (!waitUnk.ok) return;
        assert.equal(waitUnk.body.satisfied, false);
        assert.deepStrictEqual(waitUnk.body.unknownTurnIds, [turnId]);

        const intRes = await coordinator.interruptTurn(turnId);
        assert.equal(intRes.ok, true);
        if (!intRes.ok) return;
        assert.equal(
          intRes.body.status,
          "unknown",
          "SQLite status must remain unknown until terminal cancelled response arrives",
        );

        const cancelDl = Date.now() + 3000;
        while (Date.now() < cancelDl) {
          const detail = await coordinator.getTurnStatusLive(turnId);
          if (detail?.turn.status === "interrupted") {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        const waitDone = await coordinator.waitForTurns({
          targets: [turnId],
          mode: "all",
          timeoutMs: 3000,
        });
        assert.equal(waitDone.ok, true);
        if (!waitDone.ok) return;
        assert.equal(waitDone.body.satisfied, true);
        assert.equal(waitDone.body.turns[0]?.status, "interrupted");
        assert.equal(existsSync(cancelObservedPath), true);
      } finally {
        await coordinator.shutdown();
      }
    },
  );

  void it(
    "handles closeSession force on in-flight unknown ACP turns via gentle session/cancel on an exclusive worker without disturbing sibling sessions, and drains pool before force-kill",
    { timeout: 30_000 },
    async () => {
      const dir = createTempDir("acp-unk-close-cross-");
      const binDir = path.join(dir, "bin");
      const stateDir = path.join(dir, "state");
      const worktreesDir = path.join(dir, "worktrees");
      const repoDir = path.join(dir, "repo");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(worktreesDir, { recursive: true });
      mkdirSync(repoDir, { recursive: true });

      execFileSync("git", ["init", "-q"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "t@star.local"], {
        cwd: repoDir,
      });
      execFileSync("git", ["config", "user.name", "Star Test"], {
        cwd: repoDir,
      });
      writeFileSync(
        path.join(repoDir, "README.md"),
        "# acp cross-session\n",
        "utf8",
      );
      execFileSync("git", ["add", "README.md"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const gateBPath = path.join(dir, "gate-b.flag");
      const sigtermSeenPath = path.join(dir, "sigterm-seen.flag");
      const cancelLogPath = path.join(dir, "cancel.log");

      writeExecutableScript(
        path.join(binDir, "mcode"),
        `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("mcode 0.8.8\\n");
  process.exit(0);
}
const gateBPath = ${JSON.stringify(gateBPath)};
const sigtermSeenPath = ${JSON.stringify(sigtermSeenPath)};
const cancelLogPath = ${JSON.stringify(cancelLogPath)};

let seq = 0;
const sessions = new Map();
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
process.on("SIGTERM", () => {
  writeFileSync(sigtermSeenPath, String(process.pid), "utf8");
  // Delay exit on SIGTERM until SIGKILL arrives so concurrent draining checks can race deterministically.
});

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mcode", version: "0.8.8" },
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } },
      },
    });
  }
  if (msg.method === "session/new") {
    const sid = "mcode_cross_" + String(process.pid) + "_" + String(++seq);
    sessions.set(sid, { prompt: "", reqId: undefined });
    return send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: sid,
        configOptions: [{
          id: "model",
          category: "model",
          type: "select",
          currentValue: "custom_provider:star-local/star-local",
          options: [{ value: "custom_provider:star-local/star-local", name: "star-local" }],
        }],
      },
    });
  }
  if (msg.method === "session/set_config_option") {
    return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [] } });
  }
  if (msg.method === "session/close") {
    return send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const text = msg.params.prompt?.[0]?.text ?? "";
    const entry = sessions.get(sid) || { prompt: text, reqId: msg.id };
    entry.prompt = text;
    entry.reqId = msg.id;
    sessions.set(sid, entry);
    if (text === "unknown-cancelable") {
      return;
    }
    if (text === "unknown-ignore-cancel") {
      // Keep event loop alive past stdin.end so JsonRpcStdioClient.terminate() escalates to SIGTERM/SIGKILL.
      setInterval(() => {}, 1000);
      return;
    }
    if (text === "gated-running-b") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b-working" } },
        },
      });
      const iv = setInterval(() => {
        if (existsSync(gateBPath)) {
          clearInterval(iv);
          send({ jsonrpc: "2.0", id: entry.reqId, result: { stopReason: "end_turn" } });
        }
      }, 20);
      iv.unref();
      return;
    }
    if (text === "clean-b-after-drain") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B-completed-fresh" } },
        },
      });
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: entry.reqId, result: { stopReason: "end_turn" } });
      }, 30);
    }
    return;
  }
  if (msg.method === "session/cancel") {
    const sid = msg.params.sessionId;
    const entry = sessions.get(sid);
    appendFileSync(cancelLogPath, sid + ":" + (entry ? entry.prompt : "") + "\\n", "utf8");
    if (entry && entry.prompt === "unknown-cancelable" && entry.reqId !== undefined) {
      const reqId = entry.reqId;
      entry.reqId = undefined;
      setTimeout(() => {
        send({ jsonrpc: "2.0", id: reqId, result: { stopReason: "cancelled" } });
      }, 40);
    }
  }
});
`,
      );

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: dir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        STAR_STATE_DIR: stateDir,
        STAR_WORKTREES_DIR: worktreesDir,
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "codex", "opencode"]),
          dir,
        ),
      });

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-acp-unk-close",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: env,
        dbInitMs: 1,
        dispatchAckTimeoutMs: 140,
      });

      try {
        // Counter-example B: A enters `unknown` (`dispatch_ack_timeout`) on shared mcode worker while B runs;
        // `closeSession(A, { force: true })` must try gentle `session/cancel` first and succeed cleanly instead of 409!
        const invA = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "unknown-cancelable",
        });
        assert.equal(invA.ok, true);
        if (!invA.ok) return;
        const sesA = invA.body.session.sessionId;
        const turnA = invA.body.turn.turnId;

        const waitAUnk = await coordinator.waitForTurns({
          targets: [turnA],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitAUnk.ok, true);
        if (!waitAUnk.ok) return;
        assert.equal(waitAUnk.body.unknownTurnIds?.[0], turnA);

        const invB = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "gated-running-b",
        });
        assert.equal(invB.ok, true);
        if (!invB.ok) return;
        const sesB = invB.body.session.sessionId;
        const turnB = invB.body.turn.turnId;

        // Wait until B confirms running on its own exclusive mcode worker PID (distinct from A's).
        let pidA: number | undefined;
        let pidB: number | undefined;
        const shareDeadline = Date.now() + 5000;
        while (Date.now() < shareDeadline) {
          const detailB = await coordinator.getTurnStatusLive(turnB);
          const diag = await coordinator.getDiagnostics();
          const mcodeProcs = diag.workerPool.managedProcesses.filter(
            (p) => p.harness === "mcode" && p.activeSessions === 1,
          );
          if (detailB?.turn.status === "running" && mcodeProcs.length === 2) {
            pidA = mcodeProcs[0]?.pid;
            pidB = mcodeProcs[1]?.pid;
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(pidA !== undefined && pidB !== undefined && pidA !== pidB);
        assert.equal(isPidAlive(pidA), true);
        assert.equal(isPidAlive(pidB), true);

        const closeA = await coordinator.closeSession(sesA, { force: true });
        assert.equal(
          closeA.ok,
          true,
          `Expected gentle cancel to close exclusive unknown session A, got ${JSON.stringify(closeA)}`,
        );
        if (!closeA.ok) return;
        assert.equal(closeA.body.session.lifecycle, "aborted");
        assert.equal(closeA.body.worktreeRetained, false);
        assert.equal(
          (await coordinator.getTurnStatusLive(turnA))?.turn.status,
          "interrupted",
        );
        assert.equal(
          (await coordinator.getTurnStatusLive(turnB))?.turn.status,
          "running",
        );
        assert.equal(
          (
            await coordinator.getDiagnostics()
          ).workerPool.managedProcesses.filter((p) => p.harness === "mcode")
            .length,
          1,
        );

        writeFileSync(gateBPath, "go\n", "utf8");
        const waitB = await coordinator.waitForTurns({
          targets: [turnB],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitB.ok, true);
        if (!waitB.ok) return;
        assert.equal(waitB.body.turns[0]?.status, "completed");
        await coordinator.closeSession(sesB);

        // Counter-example A: worker catches/delays SIGTERM; `forceStopTurnWorker` must mark `draining = true`
        // and remove the worker from pool BEFORE sending SIGTERM/SIGKILL so concurrent invoke D never borrows pidC!
        const invC = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "unknown-ignore-cancel",
        });
        assert.equal(invC.ok, true);
        if (!invC.ok) return;
        const sesC = invC.body.session.sessionId;
        const turnC = invC.body.turn.turnId;

        const waitCUnk = await coordinator.waitForTurns({
          targets: [turnC],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitCUnk.ok, true);
        const diagC = await coordinator.getDiagnostics();
        const pidC = diagC.workerPool.managedProcesses.find(
          (p) => p.harness === "mcode",
        )?.pid;
        assert.ok(pidC !== undefined && isPidAlive(pidC));

        const closeCPromise = coordinator.closeSession(sesC, { force: true });
        const sigDeadline = Date.now() + 5000;
        while (Date.now() < sigDeadline && !existsSync(sigtermSeenPath)) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(
          existsSync(sigtermSeenPath),
          true,
          "Expected SIGTERM to hit mcode worker C",
        );

        // Launch concurrent turn D while worker C is mid-termination catching SIGTERM.
        const invD = await coordinator.invoke({
          harness: "mcode",
          model: "custom_provider:star-local/star-local",
          workspace: "worktree",
          cwd: repoDir,
          prompt: "clean-b-after-drain",
        });
        assert.equal(invD.ok, true);
        if (!invD.ok) return;
        const sesD = invD.body.session.sessionId;
        const turnD = invD.body.turn.turnId;

        const [closeC, waitD] = await Promise.all([
          closeCPromise,
          coordinator.waitForTurns({
            targets: [turnD],
            mode: "all",
            timeoutMs: 8000,
          }),
        ]);
        assert.equal(closeC.ok, true);
        if (!closeC.ok) return;
        assert.equal(closeC.body.session.lifecycle, "aborted");
        assert.equal(
          (await coordinator.getTurnStatusLive(turnC))?.turn.status,
          "lost",
        );
        assert.equal(isPidAlive(pidC), false);

        assert.equal(waitD.ok, true);
        if (!waitD.ok) return;
        assert.equal(
          waitD.body.turns[0]?.status,
          "completed",
          `Counter-example A failed: concurrent invoke D reused draining worker ${String(pidC)} and died (${JSON.stringify(waitD.body.turns[0])})`,
        );
        const pidD = storage.getTurnOwnership(turnD)?.workerPid;
        assert.ok(pidD !== undefined && pidD !== pidC);
        assert.equal(
          readFileSync(cancelLogPath, "utf8").includes("unknown-cancelable"),
          true,
        );
        await coordinator.closeSession(sesD);
      } finally {
        await coordinator.shutdown();
      }
    },
  );

  void it("waits for async config_option_update during probe and runTurn (with and without explicit effort)", async () => {
    const dir = createTempDir("acp-async-cfg-");
    const binDir = path.join(dir, "bin");
    const cfgPath = path.join(dir, "fake-acp.json");
    const rpcLogPath = path.join(dir, "rpc.jsonl");
    installFakeAcpBinaries({
      binDir,
      configPath: cfgPath,
      installMcode: false,
      installAgy: true,
    });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        harnessVersion: "1.5.30",
        authenticated: true,
        omitModelOnSessionNew: true,
        configOptionUpdateDelayMs: 60,
        omitMcodeModelMeta: true,
        recordRpcLogPath: rpcLogPath,
        models: [
          {
            model: "gemini-4-neon",
            supportedEfforts: ["high"],
            defaultEffort: "high",
            enabled: true,
          },
          {
            model: "gemini-4-carbon",
            supportedEfforts: ["low", "medium"],
            defaultEffort: "medium",
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const adapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      daemonEnv: {
        PATH: binDir,
        HOME: dir,
        STAR_DISABLE_AGY_QUOTA: "1",
      },
    });
    try {
      const probed = await adapter.probe(dir);
      assert.equal(probed.health.status, "ready", probed.health.message);
      assert.deepStrictEqual(
        probed.models.map((m) => ({
          model: m.model,
          supportedEfforts: m.supportedEfforts,
          defaultEffort: m.defaultEffort,
        })),
        [
          {
            model: "gemini-4-neon",
            supportedEfforts: ["high"],
            defaultEffort: "high",
          },
          {
            model: "gemini-4-carbon",
            supportedEfforts: ["low", "medium"],
            defaultEffort: "medium",
          },
        ],
      );

      // Explicit non-default model + effort = "low"
      writeFileSync(rpcLogPath, "", "utf8");
      const turnWithEffort = await adapter.runTurn(
        {
          sessionId: "ses_async_effort",
          turnId: "trn_async_effort",
          target: {
            harness: "agy",
            model: "gemini-4-carbon",
            effort: "low",
          },
          prompt: "hello with effort",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(
        turnWithEffort.status,
        "completed",
        turnWithEffort.error?.message,
      );
      assert.equal(turnWithEffort.observedTarget?.model, "gemini-4-carbon");
      assert.equal(turnWithEffort.observedTarget?.effort, "low");
      const effortRpcCalls = readRpcLog(rpcLogPath);
      assert.ok(
        effortRpcCalls.some(
          (c) =>
            c.method === "session/set_config_option" &&
            c.params?.configId === "model" &&
            c.params?.value === "gemini-4-carbon",
        ),
      );
      assert.ok(
        effortRpcCalls.some(
          (c) =>
            c.method === "session/set_config_option" &&
            c.params?.configId === "thinkingEffort" &&
            c.params?.value === "low",
        ),
      );

      // Explicit non-default model with effort omitted must still switch model
      writeFileSync(rpcLogPath, "", "utf8");
      const turnNoEffort = await adapter.runTurn(
        {
          sessionId: "ses_async_no_effort",
          turnId: "trn_async_no_effort",
          target: {
            harness: "agy",
            model: "gemini-4-carbon",
          },
          prompt: "hello without effort",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(
        turnNoEffort.status,
        "completed",
        turnNoEffort.error?.message,
      );
      assert.equal(turnNoEffort.observedTarget?.model, "gemini-4-carbon");
      const noEffortRpcCalls = readRpcLog(rpcLogPath);
      assert.ok(
        noEffortRpcCalls.some(
          (c) =>
            c.method === "session/set_config_option" &&
            c.params?.configId === "model" &&
            c.params?.value === "gemini-4-carbon",
        ),
      );
    } finally {
      await adapter.shutdown();
    }
  });

  void it("preserves observedTarget and completes follow-up turns for default model with omitted effort after async config_option_update", async () => {
    for (const scenario of [
      {
        name: "mode-only initial configOptions",
        omitModelOnSessionNew: true,
        omitConfigOptionsOnSessionNew: false,
      },
      {
        name: "omitted initial configOptions",
        omitModelOnSessionNew: false,
        omitConfigOptionsOnSessionNew: true,
      },
    ]) {
      const dir = createTempDir("acp-async-default-");
      const binDir = path.join(dir, "bin");
      const cfgPath = path.join(dir, "fake-acp.json");
      installFakeAcpBinaries({
        binDir,
        configPath: cfgPath,
        installMcode: false,
        installAgy: true,
      });
      writeFileSync(
        cfgPath,
        JSON.stringify({
          harnessVersion: "1.5.30",
          authenticated: true,
          omitModelOnSessionNew: scenario.omitModelOnSessionNew,
          omitConfigOptionsOnSessionNew: scenario.omitConfigOptionsOnSessionNew,
          configOptionUpdateDelayMs: 60,
          omitMcodeModelMeta: true,
          models: [
            {
              model: "gemini-4-neon",
              supportedEfforts: ["high"],
              defaultEffort: "high",
              enabled: true,
            },
            {
              model: "gemini-4-carbon",
              supportedEfforts: ["low", "medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
        }),
        "utf8",
      );

      const adapter = createAgyAdapter({
        pool: new StdioWorkerPool(),
        controlRpcTimeoutMs: 500,
        daemonEnv: {
          PATH: binDir,
          HOME: dir,
          STAR_DISABLE_AGY_QUOTA: "1",
        },
      });
      try {
        const turn1 = await adapter.runTurn(
          {
            sessionId: "ses_async_default",
            turnId: "trn_async_default_1",
            target: {
              harness: "agy",
              model: "gemini-4-neon",
            },
            prompt: "turn 1 default model",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(
          turn1.status,
          "completed",
          `${scenario.name} turn1: ${turn1.error?.message ?? ""}`,
        );
        assert.equal(
          turn1.observedTarget?.model,
          "gemini-4-neon",
          `${scenario.name} turn1 must observe model`,
        );
        assert.equal(
          turn1.observedTarget?.effort,
          "high",
          `${scenario.name} turn1 must observe effort`,
        );

        const turn2 = await adapter.runTurn(
          {
            sessionId: "ses_async_default",
            turnId: "trn_async_default_2",
            target: {
              harness: "agy",
              model: "gemini-4-neon",
            },
            nativeSessionId: turn1.observedTarget?.nativeSessionId,
            prompt: "turn 2 follow-up",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
        );
        assert.equal(
          turn2.status,
          "completed",
          `${scenario.name} turn2: ${turn2.error?.message ?? ""}`,
        );
        assert.equal(
          turn2.observedTarget?.model,
          "gemini-4-neon",
          `${scenario.name} turn2 must observe model`,
        );
        assert.equal(
          turn2.observedTarget?.effort,
          "high",
          `${scenario.name} turn2 must observe effort`,
        );
      } finally {
        await adapter.shutdown();
      }
    }
  });

  void it("fails probe with protocol_error and fails runTurn without sending prompt when model configOptions never arrive", async () => {
    const dir = createTempDir("acp-missing-model-");
    const binDir = path.join(dir, "bin");
    const cfgPath = path.join(dir, "fake-acp.json");
    const rpcLogPath = path.join(dir, "rpc.jsonl");
    installFakeAcpBinaries({
      binDir,
      configPath: cfgPath,
      installMcode: false,
      installAgy: true,
    });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        harnessVersion: "1.5.30",
        authenticated: true,
        omitModelOnSessionNew: true,
        omitMcodeModelMeta: true,
        recordRpcLogPath: rpcLogPath,
        models: [
          {
            model: "gemini-4-neon",
            supportedEfforts: ["low", "high"],
            defaultEffort: "high",
            enabled: true,
          },
        ],
      }),
      "utf8",
    );

    const adapter = createAgyAdapter({
      pool: new StdioWorkerPool(),
      controlRpcTimeoutMs: 150,
      daemonEnv: {
        PATH: binDir,
        HOME: dir,
        STAR_DISABLE_AGY_QUOTA: "1",
      },
    });
    try {
      const probed = await adapter.probe(dir);
      assert.equal(probed.health.status, "protocol_error");
      assert.deepStrictEqual(probed.models, []);
      assert.match(probed.health.message ?? "", /model configOptions/iu);

      writeFileSync(rpcLogPath, "", "utf8");
      const failedNoEffort = await adapter.runTurn(
        {
          sessionId: "ses_timeout_no_effort",
          turnId: "trn_timeout_no_effort",
          target: {
            harness: "agy",
            model: "gemini-4-neon",
          },
          prompt: "should-not-send",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(failedNoEffort.status, "failed");
      assert.match(
        failedNoEffort.error?.message ?? "",
        /model configOptions/iu,
      );

      const failedWithEffort = await adapter.runTurn(
        {
          sessionId: "ses_timeout_with_effort",
          turnId: "trn_timeout_with_effort",
          target: {
            harness: "agy",
            model: "gemini-4-neon",
            effort: "low",
          },
          prompt: "should-not-send-effort",
          cwd: dir,
          tracingEnabled: false,
        },
        () => {},
      );
      assert.equal(failedWithEffort.status, "failed");
      assert.match(
        failedWithEffort.error?.message ?? "",
        /model configOptions/iu,
      );

      const rpcCalls = readRpcLog(rpcLogPath);
      assert.equal(
        rpcCalls.some((c) => c.method === "session/prompt"),
        false,
      );
    } finally {
      await adapter.shutdown();
    }
  });
});
