import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Deterministic binary payload emitted by the ACP mock harness so Hub ingestion
 * and standalone `star-hub export` can be verified byte-for-byte.
 */
export const FAKE_ACP_ATTACHMENT_BYTES = Buffer.from([
  0x00, 0x53, 0x54, 0x41, 0x52, 0x2d, 0x48, 0x55, 0x42, 0x00, 0x89, 0x50, 0x4e,
  0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x7f, 0x80, 0x42, 0xaa, 0x55, 0x99,
]);

export const FAKE_ACP_ATTACHMENT_NAME = "known-bytes.bin";
export const FAKE_ACP_HARNESS_VERSION = "0.9.9";
export const FAKE_ACP_PROVIDER = "minimax";
export const FAKE_ACP_MODEL = "minimax/MiniMax-M4";

function buildFakeMcodeAcpScript(): string {
  return `#!${process.execPath}
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

function extractJsonDirectives(prompt, tag) {
  const prefix = "[" + tag + ":";
  const specs = [];
  let cursor = 0;
  while (cursor < prompt.length) {
    const start = prompt.indexOf(prefix, cursor);
    if (start < 0) break;
    // Only recognize top-level directives on their own line so nested child prompts
    // serialized inside JSON stdin strings are never executed by the parent turn.
    if (start > 0 && prompt[start - 1] !== "\\n") {
      cursor = start + prefix.length;
      continue;
    }
    const jsonStart = start + prefix.length;
    if (prompt[jsonStart] !== "{") {
      cursor = jsonStart;
      continue;
    }
    let depth = 0;
    let inString = false;
    let escaped = false;
    let jsonEnd = -1;
    for (let i = jsonStart; i < prompt.length; i += 1) {
      const ch = prompt[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\\\") {
          escaped = true;
        } else if (ch === "\\"") {
          inString = false;
        }
        continue;
      }
      if (ch === "\\"") {
        inString = true;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          jsonEnd = i + 1;
          break;
        }
      }
    }
    if (jsonEnd < 0 || prompt[jsonEnd] !== "]") {
      cursor = jsonStart + 1;
      continue;
    }
    specs.push(JSON.parse(prompt.slice(jsonStart, jsonEnd)));
    cursor = jsonEnd + 1;
  }
  return specs;
}

function runPathCommand(command, args, options) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: process.env,
      stdio: [options.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
    }, options.timeoutMs || 30000);
    timer.unref();
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(options.stdin, "utf8");
    }
    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.once("error", (err) => {
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode: 127,
        stdout: "",
        stderr: String(err && err.message ? err.message : err),
      });
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode: code === null ? 1 : code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

const HARNESS_VERSION = ${JSON.stringify(FAKE_ACP_HARNESS_VERSION)};
const MODEL_ID = ${JSON.stringify(FAKE_ACP_MODEL)};
const PROVIDER_ID = ${JSON.stringify(FAKE_ACP_PROVIDER)};
const ATT_NAME = ${JSON.stringify(FAKE_ACP_ATTACHMENT_NAME)};
const ATT_B64 = ${JSON.stringify(FAKE_ACP_ATTACHMENT_BYTES.toString("base64"))};

if (process.argv.slice(2).includes("--version")) {
  process.stdout.write("mcode " + HARNESS_VERSION + "\\n");
  process.exit(0);
}

if (!process.argv.slice(2).includes("acp")) {
  process.stderr.write("Unsupported mcode arguments: " + JSON.stringify(process.argv.slice(2)) + "\\n");
  process.exit(2);
}

const sessionStoreDir = path.join(
  process.env.STAR_STATE_DIR || os.tmpdir(),
  "fake-acp-sessions",
);
let writeSeq = 0;

function readSession(sid) {
  const filePath = path.join(sessionStoreDir, encodeURIComponent(String(sid)) + ".json");
  if (!existsSync(filePath)) return undefined;
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return undefined;
  }
}

function writeSession(sid, state) {
  mkdirSync(sessionStoreDir, { recursive: true });
  const filePath = path.join(sessionStoreDir, encodeURIComponent(String(sid)) + ".json");
  const tmpPath = filePath + ".tmp." + String(process.pid) + "." + String(++writeSeq);
  writeFileSync(tmpPath, JSON.stringify(state), "utf8");
  renameSync(tmpPath, filePath);
}

function deleteSession(sid) {
  const filePath = path.join(sessionStoreDir, encodeURIComponent(String(sid)) + ".json");
  rmSync(filePath, { force: true });
}

function buildConfigOptions(effort) {
  const eff = effort || "medium";
  return [
    {
      id: "permissionMode",
      category: "_permission",
      type: "select",
      currentValue: "bypassPermissions",
      options: [{ value: "bypassPermissions", name: "Full" }],
    },
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: MODEL_ID,
      options: [
        {
          value: MODEL_ID,
          name: "MiniMax M4",
          _meta: {
            "minimax-code/model": {
              providerId: PROVIDER_ID,
              modelId: "MiniMax-M4",
              providerName: "MiniMax",
              thinking: {
                mode: "switchable",
                defaultEffort: "medium",
                effortOptions: ["low", "medium", "high"],
              },
            },
          },
        },
      ],
    },
    {
      id: "thinkingEffort",
      category: "thought_level",
      type: "select",
      currentValue: eff,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

let sessionSeq = 0;
let turnSeq = 0;
const sessions = new Map();
const activeCancels = new Map();

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  const id = msg.id;
  const method = msg.method;
  const params = msg.params || {};

  if (method === "initialize") {
    reply(id, {
      protocolVersion: 1,
      agentInfo: { name: "mcode", version: HARNESS_VERSION },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, list: {} },
      },
      authMethods: [],
    });
    return;
  }

  if (method === "session/new") {
    sessionSeq += 1;
    const sid = "native-acp-" + String(process.pid) + "-" + String(sessionSeq);
    const state = {
      cwd: params.cwd || process.cwd(),
      effort: "medium",
      history: [],
    };
    sessions.set(sid, state);
    writeSession(sid, state);
    reply(id, {
      sessionId: sid,
      configOptions: buildConfigOptions(state.effort),
    });
    return;
  }

  if (method === "session/resume" || method === "session/load") {
    const sid = params.sessionId;
    let state = sessions.get(sid) || readSession(sid);
    if (!state) {
      state = { cwd: params.cwd || process.cwd(), effort: "medium", history: [] };
    } else if (!Array.isArray(state.history)) {
      state.history = [];
    }
    sessions.set(sid, state);
    reply(id, { configOptions: buildConfigOptions(state.effort) });
    return;
  }

  if (method === "session/set_config_option") {
    const sid = params.sessionId;
    const state = sessions.get(sid) || readSession(sid) || { cwd: process.cwd(), effort: "medium", history: [] };
    if (params.configId === "thinkingEffort" || params.configId === "thought_level") {
      state.effort = params.value || state.effort;
    }
    sessions.set(sid, state);
    writeSession(sid, state);
    reply(id, { configOptions: buildConfigOptions(state.effort) });
    return;
  }

  if (method === "session/close") {
    const sid = params.sessionId;
    sessions.delete(sid);
    deleteSession(sid);
    reply(id, {});
    return;
  }

  if (method === "session/cancel") {
    const sid = params.sessionId;
    const cancel = activeCancels.get(sid);
    if (cancel) cancel();
    return;
  }

  if (method === "session/prompt") {
    const sid = params.sessionId;
    const state = sessions.get(sid) || readSession(sid) || { cwd: process.cwd(), effort: "medium", history: [] };
    if (!Array.isArray(state.history)) {
      state.history = [];
    }
    const priorHistory = [...state.history];
    sessions.set(sid, state);
    const prompt = Array.isArray(params.prompt)
      ? params.prompt.map((part) => (typeof part?.text === "string" ? part.text : "")).join("")
      : "";
    turnSeq += 1;
    const nextTurnNumber = Math.max(turnSeq, priorHistory.length + 1);
    const turnTag = "t" + String(nextTurnNumber);
    const toolCallIdMatch = /\\[TOOL_CALL_ID:([^\\]\\r\\n]+)\\]/u.exec(prompt);
    const toolCallId =
      toolCallIdMatch && toolCallIdMatch[1]
        ? toolCallIdMatch[1].trim()
        : "tc-" + sid + "-" + turnTag;
    const resumeMarker =
      priorHistory.length > 0
        ? " [resumed:" + String(priorHistory.length) + ":" + priorHistory.join("|") + "]"
        : "";

    const startedMatch = /\\[STARTED_FILE:([^\\]\\r\\n]+)\\]/u.exec(prompt);
    if (startedMatch && startedMatch[1]) {
      mkdirSync(path.dirname(startedMatch[1]), { recursive: true });
      writeFileSync(startedMatch[1], prompt, "utf8");
    }

    let cancelled = false;
    let resolveCancel;
    const cancelPromise = new Promise((resolve) => {
      resolveCancel = resolve;
    });
    activeCancels.set(sid, () => {
      cancelled = true;
      if (resolveCancel) resolveCancel();
    });

    void (async () => {
      try {
        const waitMatch = /\\[WAIT_FOR_FILE:([^\\]\\r\\n]+)\\]/u.exec(prompt);
        if (waitMatch && waitMatch[1]) {
          const latchPath = waitMatch[1];
          while (!existsSync(latchPath) && !cancelled) {
            await Promise.race([
              new Promise((resolve) => setTimeout(resolve, 25)),
              cancelPromise,
            ]);
          }
          if (cancelled) {
            reply(id, { stopReason: "cancelled" });
            return;
          }
        }

        state.history.push(prompt);
        writeSession(sid, state);

        appendFileSync(
          path.join(state.cwd, "fake-worktree.log"),
          sid + ":" + turnTag + ":" + prompt + "\\n",
          "utf8",
        );

        notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "workspace_append",
            kind: "execute",
            status: "pending",
            rawInput: { file: "fake-worktree.log", turnTag },
          },
        });
        notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: { output: "Recorded " + turnTag + " in worktree log" },
          },
        });

        if (prompt.includes("[TOOL_DETAILS_GAP]")) {
          const childToolCallId = toolCallId + "-child";
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: childToolCallId,
              parentToolCallId: toolCallId,
              title: "child_truncated_probe",
              kind: "read",
              status: "pending",
              rawInput: { childAction: "inspect_subtask", parentToolCallId: toolCallId },
            },
          });
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: childToolCallId,
              parentToolCallId: toolCallId,
              status: "completed",
              omittedBytes: 256,
              _meta: { truncated: true, omittedBytes: 256 },
              rawOutput: { partial: "truncated-child-output" },
            },
          });

          const unlinkedToolCallId = toolCallId + "-unlinked";
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "tool_call",
              toolCallId: unlinkedToolCallId,
              title: "unlinked_output_probe",
              kind: "execute",
              status: "completed",
              rawInput: { probe: "missing-output-evidence" },
            },
          });
        }

        if (prompt.includes("[FAIL_TURN]")) {
          send({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32603,
              message: "Controlled fake ACP turn failure",
            },
          });
          return;
        }

        const directiveResults = {
          hubEnvKeys: Object.keys(process.env)
            .filter((k) => k.startsWith("STAR_HUB_"))
            .sort(),
          tickets: [],
          nested: [],
        };
        let hasDirective = false;

        for (const spec of extractJsonDirectives(prompt, "RUN_STAR_TICKETS")) {
          hasDirective = true;
          const cmdCwd = spec.cwd || state.cwd;
          const outputs = [];
          for (const cmd of Array.isArray(spec.commands) ? spec.commands : []) {
            outputs.push(
              await runPathCommand("star", ["tickets", ...(cmd.args || [])], {
                cwd: cmdCwd,
                stdin: cmd.stdin,
              }),
            );
          }
          const entry = { cwd: cmdCwd, outputs };
          directiveResults.tickets.push(entry);
          if (spec.resultFile) {
            mkdirSync(path.dirname(spec.resultFile), { recursive: true });
            writeFileSync(spec.resultFile, JSON.stringify(entry), "utf8");
          }
        }

        for (const spec of extractJsonDirectives(prompt, "RUN_NESTED_DISPATCH")) {
          hasDirective = true;
          const cmdCwd = spec.cwd || state.cwd;
          let starHubResult = undefined;
          if (Array.isArray(spec.starHubArgs)) {
            starHubResult = await runPathCommand("star-hub", spec.starHubArgs, {
              cwd: cmdCwd,
            });
          }
          const outputs = [];
          for (const cmd of Array.isArray(spec.commands) ? spec.commands : []) {
            outputs.push(
              await runPathCommand("star", cmd.args || [], {
                cwd: cmdCwd,
                stdin: cmd.stdin,
              }),
            );
          }
          const entry = {
            cwd: cmdCwd,
            hubEnvKeys: Object.keys(process.env)
              .filter((k) => k.startsWith("STAR_HUB_"))
              .sort(),
            ...(starHubResult !== undefined ? { starHubResult } : {}),
            outputs,
          };
          directiveResults.nested.push(entry);
          if (spec.resultFile) {
            mkdirSync(path.dirname(spec.resultFile), { recursive: true });
            writeFileSync(spec.resultFile, JSON.stringify(entry), "utf8");
          }
        }

        const directiveSuffix = hasDirective
          ? " [DIRECTIVE_RESULTS:" + JSON.stringify(directiveResults) + "]"
          : "";

        notify("session/update", {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "msg-" + sid + "-" + turnTag,
            content: {
              type: "text",
              text:
                "Fake ACP response (" +
                turnTag +
                "): " +
                prompt +
                resumeMarker +
                directiveSuffix,
            },
          },
        });
        if (prompt.includes("[INLINE_ATTACHMENT]")) {
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "att-" + sid + "-" + turnTag,
              content: {
                type: "resource",
                resource: {
                  uri: "file:///" + ATT_NAME,
                  mimeType: "application/octet-stream",
                  blob: ATT_B64,
                },
              },
            },
          });
        }
        const hasTranscriptGap = prompt.includes("[CONTROLLED_GAP]");
        if (hasTranscriptGap) {
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "gap-" + sid + "-" + turnTag,
              omittedBytes: 128,
              _meta: {
                transcriptGap: true,
                gapSummary: "Controlled transcript gap sample for acceptance verification",
              },
              content: { type: "text", text: "" },
            },
          });
        }
        reply(id, {
          stopReason: "end_turn",
          usage: {
            inputTokens: 100,
            cachedReadTokens: 10,
            outputTokens: 42,
            thoughtTokens: 5,
            totalTokens: 157,
          },
        });
      } finally {
        activeCancels.delete(sid);
      }
    })();
    return;
  }

  if (id !== undefined) {
    reply(id, {});
  }
});
`;
}

function buildFakeAgyScript(): string {
  return `#!${process.execPath}
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (process.env.STAR_FAKE_AGY_PROBE_LOG) {
  mkdirSync(path.dirname(process.env.STAR_FAKE_AGY_PROBE_LOG), { recursive: true });
  appendFileSync(process.env.STAR_FAKE_AGY_PROBE_LOG, JSON.stringify(args) + "\\n", "utf8");
}
if (args.includes("--version")) {
  process.stdout.write("agy 1.5.30\\n");
  process.exit(0);
}
if (args[0] === "usage" && args.includes("--json")) {
  process.stdout.write(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini",
              buckets: [
                {
                  id: "gemini-hourly",
                  window: "hourly",
                  remaining_fraction: 0.88,
                },
              ],
            },
          ],
        },
      },
    }) + "\\n",
  );
  process.exit(0);
}
let agySessionSeq = 0;
function buildAgyConfigOptions(effort = "medium") {
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: "gemini-2.5-pro",
      options: [
        { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
      ],
    },
    {
      id: "thinkingEffort",
      category: "thought_level",
      type: "select",
      currentValue: effort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
      ],
    },
  ];
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: "agy", version: "1.5.30" },
          agentCapabilities: { loadSession: true, sessionCapabilities: {} },
          authMethods: [],
        },
      }) + "\\n",
    );
  } else if (msg.method === "session/new") {
    agySessionSeq += 1;
    const sid = "agy-probe-" + String(process.pid) + "-" + String(agySessionSeq);
    // Omit configOptions on session/new and push config_option_update asynchronously
    // so joint acceptance exercises the async ACP model-catalog readiness wait.
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { sessionId: sid },
      }) + "\\n",
    );
    setTimeout(() => {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: buildAgyConfigOptions("medium"),
            },
          },
        }) + "\\n",
      );
    }, 20);
  } else if (msg.method === "session/set_config_option") {
    const effort =
      msg.params && (msg.params.configId === "thinkingEffort" || msg.params.configId === "thought_level")
        ? msg.params.value || "medium"
        : "medium";
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { configOptions: buildAgyConfigOptions(effort) },
      }) + "\\n",
    );
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`;
}

/**
 * Installs standalone ACP v1 fake harness executables (`mcode` and `agy`)
 * into `binDir` so the packed `star` CLI discovers and drives them via `PATH`.
 */
export async function installFakeAcpBinaries(binDir: string): Promise<void> {
  await mkdir(binDir, { recursive: true });
  const mcodePath = path.join(binDir, "mcode");
  const agyPath = path.join(binDir, "agy");
  await writeFile(mcodePath, buildFakeMcodeAcpScript(), "utf8");
  await chmod(mcodePath, 0o755);
  await writeFile(agyPath, buildFakeAgyScript(), "utf8");
  await chmod(agyPath, 0o755);
}
