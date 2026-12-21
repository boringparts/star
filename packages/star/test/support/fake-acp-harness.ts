import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export type FakeAcpModelConfig = {
  readonly model: string;
  readonly provider?: string | undefined;
  readonly displayName?: string | undefined;
  readonly supportedEfforts?: readonly string[] | undefined;
  readonly defaultEffort?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly requiredFile?: string | undefined;
};

export type FakeAcpQuotaWindow = {
  readonly scope: "pool" | "unknown";
  readonly pool?: "gemini" | "3p" | undefined;
  readonly windowKey: string;
  readonly remainingPercent?: number | undefined;
  readonly resetsAt?: string | undefined;
};

export type FakeAcpTurnRule = {
  readonly matchPrompt?: string | undefined;
  readonly matchPromptIncludes?: string | undefined;
  readonly delayMs?: number | undefined;
  readonly waitForFileBeforeTurnStart?: string | undefined;
  readonly turnStartedFile?: string | undefined;
  readonly waitForFileBeforeTurnComplete?: string | undefined;
  readonly writeFile?: {
    readonly relativePath: string;
    readonly content: string;
  };
  readonly crashMidTurn?: boolean | undefined;
  readonly crashDelayMs?: number | undefined;
  readonly hangUntilInterrupt?: boolean | undefined;
  readonly ignoreInterrupt?: boolean | undefined;
  readonly keepAliveOnStdinEof?: boolean | undefined;
  readonly exitOnTurnFinishWhenStdinClosed?: boolean | undefined;
  readonly interruptStartedFile?: string | undefined;
  readonly waitForFileBeforeInterruptReply?: string | undefined;
  readonly interruptDelayMs?: number | undefined;
  readonly raceCompleteOnInterrupt?: boolean | undefined;
  readonly failTurn?: {
    readonly rpcCode?: number | undefined;
    readonly message: string;
    readonly nativeContextRecoverable?: boolean | undefined;
  };
  readonly observedTarget?: {
    readonly provider?: string | undefined;
    readonly model?: string | undefined;
    readonly effort?: string | undefined;
  };
  readonly updates?: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly usage?: Readonly<Record<string, unknown>> | undefined;
  readonly resultMeta?: Readonly<Record<string, unknown>> | undefined;
  readonly resultText?: string | undefined;
  readonly emitResultAsDelta?: boolean | undefined;
  readonly appendHistoryToResult?: boolean | undefined;
  readonly runCommands?:
    | readonly {
        readonly bin: string;
        readonly args: readonly string[];
        readonly outputFile: string;
        readonly cwd?: string | undefined;
        readonly extraEnv?: Readonly<Record<string, string>> | undefined;
      }[]
    | undefined;
};

export type FakeAcpConfig = {
  readonly harnessVersion?: string | undefined;
  readonly recordEnvPath?: string | undefined;
  readonly recordEnvLogPath?: string | undefined;
  readonly turnExecLogPath?: string | undefined;
  readonly versionExitCode?: number | undefined;
  readonly versionStderr?: string | undefined;
  readonly acpExitCode?: number | undefined;
  readonly acpStderr?: string | undefined;
  readonly authenticated?: boolean | undefined;
  readonly failResume?: boolean | undefined;
  readonly sessionsFile?: string | undefined;
  readonly emitHistoryReplayOnResume?: boolean | undefined;
  readonly defaultTurnDelayMs?: number | undefined;
  readonly quotaDelayMs?: number | undefined;
  readonly quotaError?: {
    readonly message: string;
    readonly exitCode?: number | undefined;
  };
  readonly quotaWindows?: readonly FakeAcpQuotaWindow[] | undefined;
  readonly models?: readonly FakeAcpModelConfig[] | undefined;
  readonly omitModelOnSessionNew?: boolean | undefined;
  readonly omitConfigOptionsOnSessionNew?: boolean | undefined;
  readonly configOptionUpdateDelayMs?: number | undefined;
  readonly omitMcodeModelMeta?: boolean | undefined;
  readonly recordRpcLogPath?: string | undefined;
  readonly turns?: readonly FakeAcpTurnRule[] | undefined;
};

function buildFakeAcpScript(
  commandName: "mcode" | "agy",
  defaultConfigPath: string,
): string {
  return `#!${process.execPath}
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

const COMMAND_NAME = ${JSON.stringify(commandName)};
const DEFAULT_CFG_PATH = ${JSON.stringify(defaultConfigPath)};

function loadConfig() {
  const cfgPath = process.env.STAR_FAKE_ACP_CONFIG || DEFAULT_CFG_PATH;
  if (!cfgPath || !existsSync(cfgPath)) {
    return {};
  }
  return JSON.parse(readFileSync(cfgPath, "utf8"));
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function rpcError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

let sessionFileWriteSeq = 0;

function sessionEntryPath(filePath, sid) {
  return path.join(filePath + ".d", encodeURIComponent(String(sid)) + ".json");
}

function readSessionEntry(filePath, sid) {
  if (!filePath || !sid) return undefined;
  const entryPath = sessionEntryPath(filePath, sid);
  if (existsSync(entryPath)) {
    try {
      return JSON.parse(readFileSync(entryPath, "utf8")) || undefined;
    } catch {
      return undefined;
    }
  }
  if (existsSync(filePath)) {
    try {
      const store = JSON.parse(readFileSync(filePath, "utf8")) || {};
      return store[sid];
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function writeSessionEntry(filePath, sid, state) {
  if (!filePath || !sid) return;
  const entryPath = sessionEntryPath(filePath, sid);
  mkdirSync(path.dirname(entryPath), { recursive: true });
  const tmpPath = entryPath + ".tmp." + String(process.pid) + "." + String(++sessionFileWriteSeq);
  writeFileSync(tmpPath, JSON.stringify(state), "utf8");
  renameSync(tmpPath, entryPath);
}

function deleteSessionEntry(filePath, sid) {
  if (!filePath || !sid) return;
  rmSync(sessionEntryPath(filePath, sid), { force: true });
}

function buildConfigOptions(cfg, currentModel, currentEffort, overrideProvider, sessionCwd) {
  const rawModels = Array.isArray(cfg.models) ? cfg.models : [];
  const models = rawModels.filter((m) => {
    if (m.enabled === false) return false;
    if (m.requiredFile && sessionCwd) {
      return existsSync(path.join(sessionCwd, m.requiredFile));
    }
    return true;
  });
  const effectiveModel = currentModel || models[0]?.model || "acme/shared-model";
  const optList = models.map((m) => {
    const isTarget = m.model === effectiveModel;
    const providerId = isTarget && overrideProvider ? overrideProvider : m.provider;
    const effortOptions = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
    const defaultEffort = m.defaultEffort;
    const hasMeta =
      cfg.omitMcodeModelMeta !== true &&
      (providerId !== undefined || effortOptions.length > 0 || defaultEffort !== undefined);
    return {
      value: m.model,
      name: m.displayName || m.model,
      ...(hasMeta
        ? {
            _meta: {
              "minimax-code/model": {
                ...(providerId !== undefined ? { providerId } : {}),
                modelId: m.model,
                thinking: {
                  effortOptions,
                  ...(defaultEffort !== undefined ? { defaultEffort } : {}),
                },
              },
            },
          }
        : {}),
    };
  });
  if (effectiveModel && !optList.some((o) => o.value === effectiveModel)) {
    optList.push({
      value: effectiveModel,
      name: effectiveModel,
      ...(overrideProvider !== undefined
        ? {
            _meta: {
              "minimax-code/model": {
                providerId: overrideProvider,
                modelId: effectiveModel,
                thinking: { effortOptions: currentEffort ? [currentEffort] : [] },
              },
            },
          }
        : {}),
    });
  }

  const out = [
    {
      id: "model",
      category: "model",
      name: "Model",
      type: "select",
      currentValue: effectiveModel,
      options: optList,
    },
  ];

  const activeModelDef = models.find((m) => m.model === effectiveModel);
  const effortPool = new Set(activeModelDef?.supportedEfforts ?? []);
  if (currentEffort) effortPool.add(currentEffort);
  if (effortPool.size > 0) {
    const resolvedEffort = currentEffort || activeModelDef?.defaultEffort || [...effortPool][0];
    out.push({
      id: "thinkingEffort",
      category: "thought_level",
      name: "Thinking Effort",
      type: "select",
      currentValue: resolvedEffort,
      options: [...effortPool].map((val) => ({ value: val, name: val })),
    });
  }
  return out;
}

const args = process.argv.slice(2);
const initCfg = loadConfig();

if (args.includes("--version")) {
  if (initCfg.versionExitCode !== undefined && initCfg.versionExitCode !== 0) {
    process.stderr.write((initCfg.versionStderr || "version check failed") + "\\n");
    process.exit(initCfg.versionExitCode);
  }
  const fallbackVer = COMMAND_NAME === "agy" ? "1.5.30" : "0.8.8";
  process.stdout.write(COMMAND_NAME + " " + (initCfg.harnessVersion || fallbackVer) + "\\n");
  process.exit(0);
}

if (args[0] === "usage" && args.includes("--json")) {
  if (initCfg.quotaDelayMs && initCfg.quotaDelayMs > 0) {
    await new Promise((r) => setTimeout(r, initCfg.quotaDelayMs));
  }
  const cfg = loadConfig();
  if (cfg.quotaError) {
    process.stderr.write(cfg.quotaError.message + "\\n");
    process.exit(cfg.quotaError.exitCode ?? 1);
  }
  const groups = [];
  const windows = Array.isArray(cfg.quotaWindows) ? cfg.quotaWindows : [];
  for (const w of windows) {
    const frac = typeof w.remainingPercent === "number" ? Math.max(0, Math.min(1, w.remainingPercent / 100)) : 1;
    const isPool = w.scope === "pool" && w.pool;
    const bucketId = isPool ? w.pool + "-" + w.windowKey : w.windowKey;
    groups.push({
      name: isPool ? (w.pool === "gemini" ? "Gemini" : "Third Party 3p") : "Other",
      buckets: [
        {
          id: bucketId,
          window: w.windowKey,
          remaining_fraction: frac,
          ...(w.resetsAt ? { reset_time: w.resetsAt } : {}),
        },
      ],
    });
  }
  process.stdout.write(JSON.stringify({ command: { data: { groups } } }) + "\\n");
  process.exit(0);
}

if (!args.includes("acp")) {
  process.stderr.write("Unsupported arguments: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}

if (initCfg.acpExitCode !== undefined && initCfg.acpExitCode !== 0) {
  process.stderr.write((initCfg.acpStderr || "ACP startup failed") + "\\n");
  process.exit(initCfg.acpExitCode);
}

let sessionSeq = 0;
let turnSeq = 0;
const sessions = new Map();
const activeCancels = new Map();
let keepAliveOnEof = false;
let stdinClosed = false;
let keepAliveTimer;

async function waitForFile(filePath, signal) {
  while (!existsSync(filePath)) {
    if (signal && signal.aborted) return;
    await new Promise((r) => setTimeout(r, 15));
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  stdinClosed = true;
  if (!keepAliveOnEof) {
    process.exit(0);
  }
  if (!keepAliveTimer) {
    keepAliveTimer = setInterval(() => {}, 10_000);
  }
});

rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
  const cfg = loadConfig();
  if (cfg.recordRpcLogPath) {
    mkdirSync(path.dirname(cfg.recordRpcLogPath), { recursive: true });
    appendFileSync(
      cfg.recordRpcLogPath,
      JSON.stringify({ pid: process.pid, method: msg.method, params: msg.params }) + "\\n",
      "utf8",
    );
  }

  if (msg.method === "initialize") {
    if (cfg.recordEnvPath) {
      mkdirSync(path.dirname(cfg.recordEnvPath), { recursive: true });
      writeFileSync(cfg.recordEnvPath, JSON.stringify(process.env, null, 2), "utf8");
    }
    if (cfg.recordEnvLogPath) {
      mkdirSync(path.dirname(cfg.recordEnvLogPath), { recursive: true });
      appendFileSync(
        cfg.recordEnvLogPath,
        JSON.stringify({ pid: process.pid, env: process.env }) + "\\n",
        "utf8",
      );
    }
    const fallbackVer = COMMAND_NAME === "agy" ? "1.5.30" : "0.8.8";
    reply(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: COMMAND_NAME, version: cfg.harnessVersion || fallbackVer },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, list: {}, fork: {} },
      },
      authMethods: cfg.authenticated === false ? [{ id: "oauth", name: "OAuth" }] : [],
    });
    return;
  }

  if (msg.method === "authenticate") {
    if (cfg.authenticated === false) {
      rpcError(msg.id, -32000, "401 Authentication required");
      return;
    }
    reply(msg.id, {});
    return;
  }

  if (msg.method === "session/new") {
    if (cfg.authenticated === false) {
      rpcError(msg.id, -32000, "401 Authentication required");
      return;
    }
    sessionSeq += 1;
    const sessionId = "nat_" + COMMAND_NAME + "_" + String(process.pid) + "_" + String(sessionSeq);
    const sessionCwd = msg.params?.cwd || process.cwd();
    const visibleModels = (Array.isArray(cfg.models) ? cfg.models : []).filter((m) => {
      if (m.enabled === false) return false;
      if (m.requiredFile) return existsSync(path.join(sessionCwd, m.requiredFile));
      return true;
    });
    const model = visibleModels[0]?.model;
    const effort = visibleModels[0]?.defaultEffort;
    const state = {
      cwd: sessionCwd,
      model,
      effort,
      history: [],
    };
    sessions.set(sessionId, state);
    if (cfg.sessionsFile) {
      writeSessionEntry(cfg.sessionsFile, sessionId, state);
    }
    if (
      cfg.omitModelOnSessionNew === true ||
      cfg.omitConfigOptionsOnSessionNew === true
    ) {
      reply(
        msg.id,
        cfg.omitConfigOptionsOnSessionNew === true
          ? { sessionId }
          : {
              sessionId,
              configOptions: [
                {
                  id: "mode",
                  category: "mode",
                  name: "Mode",
                  type: "select",
                  currentValue: "default",
                  options: [{ value: "default", name: "Default" }],
                },
              ],
            },
      );
      if (typeof cfg.configOptionUpdateDelayMs === "number") {
        const timer = setTimeout(() => {
          if (!sessions.has(sessionId)) return;
          notify("session/update", {
            sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: buildConfigOptions(cfg, model, effort, undefined, sessionCwd),
            },
          });
        }, Math.max(0, cfg.configOptionUpdateDelayMs));
        if (typeof timer.unref === "function") timer.unref();
      }
      return;
    }
    reply(msg.id, {
      sessionId,
      configOptions: buildConfigOptions(cfg, model, effort, undefined, sessionCwd),
    });
    return;
  }

  if (msg.method === "session/load" || msg.method === "session/resume") {
    if (cfg.failResume) {
      rpcError(msg.id, -32002, "Session not found or empty");
      return;
    }
    const sid = msg.params?.sessionId;
    let state = sessions.get(sid);
    if (!state && cfg.sessionsFile) {
      state = readSessionEntry(cfg.sessionsFile, sid);
      if (state) sessions.set(sid, state);
    }
    if (!state && cfg.sessionsFile) {
      rpcError(msg.id, -32002, "Session not found");
      return;
    }
    if (!state) {
      state = {
        cwd: msg.params?.cwd || process.cwd(),
        model: cfg.models?.[0]?.model,
        effort: cfg.models?.[0]?.defaultEffort,
        history: [],
      };
      sessions.set(sid, state);
    }
    if (cfg.emitHistoryReplayOnResume) {
      notify("session/update", {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "replay_hist_" + String(++turnSeq),
          _meta: { isReplay: true },
          content: { type: "text", text: "REPLAY_FILTERED_MARKER" },
        },
      });
    }
    reply(msg.id, {
      configOptions: buildConfigOptions(cfg, state.model, state.effort, undefined, state.cwd),
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    const sid = msg.params?.sessionId;
    const state = sessions.get(sid) || {
      cwd: process.cwd(),
      model: cfg.models?.[0]?.model,
      effort: cfg.models?.[0]?.defaultEffort,
      history: [],
    };
    sessions.set(sid, state);
    if (msg.params?.configId === "model") {
      state.model = msg.params.value;
      const newDef = Array.isArray(cfg.models) ? cfg.models.find((m) => m.model === state.model) : undefined;
      const supported = Array.isArray(newDef?.supportedEfforts) ? newDef.supportedEfforts : [];
      if (state.effort && !supported.includes(state.effort)) {
        state.effort = newDef?.defaultEffort;
      }
    } else if (
      msg.params?.configId === "thinkingEffort" ||
      msg.params?.configId === "thought_level"
    ) {
      state.effort = msg.params.value;
    }
    reply(msg.id, {
      configOptions: buildConfigOptions(cfg, state.model, state.effort, undefined, state.cwd),
    });
    return;
  }

  if (msg.method === "session/close") {
    const sid = msg.params?.sessionId;
    sessions.delete(sid);
    if (cfg.sessionsFile) {
      deleteSessionEntry(cfg.sessionsFile, sid);
    }
    reply(msg.id, {});
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const fn = activeCancels.get(sid);
    if (fn) fn();
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const prompt = Array.isArray(msg.params?.prompt)
      ? msg.params.prompt.map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
      : "";
    if (cfg.turnExecLogPath) {
      mkdirSync(path.dirname(cfg.turnExecLogPath), { recursive: true });
      appendFileSync(cfg.turnExecLogPath, JSON.stringify({ sessionId: sid, prompt }) + "\\n", "utf8");
    }
    const state = sessions.get(sid) || { cwd: process.cwd(), history: [] };
    sessions.set(sid, state);

    const rules = Array.isArray(cfg.turns) ? cfg.turns : [];
    const rule =
      rules.find((r) => r.matchPrompt !== undefined && r.matchPrompt === prompt) ||
      rules.find((r) => r.matchPromptIncludes !== undefined && prompt.includes(r.matchPromptIncludes)) ||
      rules.find((r) => r.matchPrompt === undefined && r.matchPromptIncludes === undefined) ||
      {};

    if (rule.keepAliveOnStdinEof) {
      keepAliveOnEof = true;
    }

    const controller = new AbortController();
    let cancelledPromiseResolve;
    const cancelledPromise = new Promise((resolve) => {
      cancelledPromiseResolve = resolve;
    });
    activeCancels.set(sid, () => {
      if (rule.ignoreInterrupt) return;
      controller.abort();
      cancelledPromiseResolve();
    });

    void (async () => {
      try {
        if (rule.waitForFileBeforeTurnStart) {
          await waitForFile(rule.waitForFileBeforeTurnStart, controller.signal);
        }
        if (rule.turnStartedFile) {
          mkdirSync(path.dirname(rule.turnStartedFile), { recursive: true });
          writeFileSync(rule.turnStartedFile, prompt, "utf8");
        }
        if (rule.observedTarget) {
          const obsModel = rule.observedTarget.model ?? state.model;
          const obsEffort = rule.observedTarget.effort ?? state.effort;
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: buildConfigOptions(
                cfg,
                obsModel,
                obsEffort,
                rule.observedTarget.provider,
              ),
            },
          });
        }
        if (rule.writeFile) {
          const targetPath = path.resolve(state.cwd || process.cwd(), rule.writeFile.relativePath);
          mkdirSync(path.dirname(targetPath), { recursive: true });
          writeFileSync(targetPath, rule.writeFile.content, "utf8");
        }
        if (Array.isArray(rule.runCommands)) {
          for (const cmd of rule.runCommands) {
            const childEnv = {
              ...process.env,
              ...(cmd.extraEnv ?? {}),
            };
            const res = await new Promise((resolveCmd) => {
              let stdout = "";
              let stderr = "";
              const child = spawn(cmd.bin, cmd.args || [], {
                cwd: cmd.cwd || state.cwd || process.cwd(),
                env: childEnv,
                stdio: ["ignore", "pipe", "pipe"],
              });
              child.stdout.setEncoding("utf8");
              child.stderr.setEncoding("utf8");
              child.stdout.on("data", (c) => { stdout += c; });
              child.stderr.on("data", (c) => { stderr += c; });
              child.once("close", (status) => {
                resolveCmd({
                  status,
                  stdout,
                  stderr,
                  workerPid: process.pid,
                  nativeSessionId: sid,
                  hasCallerToken: Boolean(process.env.STAR_MANAGED_CALLER_TOKEN),
                  hasSessionIdEnv: Boolean(process.env.STAR_MANAGED_SESSION_ID),
                  hasNestedHintEnv: Boolean(process.env.STAR_MANAGED_NESTED_DISPATCH),
                  hasWorkerToken: Boolean(process.env.STAR_MANAGED_WORKER_TOKEN),
                  hubVars: Object.keys(process.env).filter((k) => k.startsWith("STAR_HUB_")),
                });
              });
              child.once("error", (err) => {
                resolveCmd({
                  status: -1,
                  stdout,
                  stderr: String(err),
                  workerPid: process.pid,
                  nativeSessionId: sid,
                  hasCallerToken: Boolean(process.env.STAR_MANAGED_CALLER_TOKEN),
                  hasSessionIdEnv: Boolean(process.env.STAR_MANAGED_SESSION_ID),
                  hasNestedHintEnv: Boolean(process.env.STAR_MANAGED_NESTED_DISPATCH),
                  hasWorkerToken: Boolean(process.env.STAR_MANAGED_WORKER_TOKEN),
                  hubVars: Object.keys(process.env).filter((k) => k.startsWith("STAR_HUB_")),
                });
              });
            });
            mkdirSync(path.dirname(cmd.outputFile), { recursive: true });
            writeFileSync(cmd.outputFile, JSON.stringify(res, null, 2), "utf8");
          }
        }
        if (Array.isArray(rule.updates)) {
          for (const u of rule.updates) {
            notify("session/update", { sessionId: sid, update: u });
          }
        }
        if (rule.crashMidTurn) {
          await new Promise((r) => setTimeout(r, rule.crashDelayMs ?? 15));
          process.exit(1);
        }
        if (rule.failTurn) {
          const d = rule.delayMs ?? 0;
          if (d > 0) await new Promise((r) => setTimeout(r, d));
          const code =
            rule.failTurn.rpcCode ??
            (rule.failTurn.nativeContextRecoverable === false ? -32002 : -32603);
          rpcError(msg.id, code, rule.failTurn.message);
          return;
        }
        if (rule.waitForFileBeforeTurnComplete) {
          await waitForFile(rule.waitForFileBeforeTurnComplete, controller.signal);
        }
        if (rule.hangUntilInterrupt) {
          await cancelledPromise;
          if (rule.interruptStartedFile) {
            mkdirSync(path.dirname(rule.interruptStartedFile), { recursive: true });
            writeFileSync(rule.interruptStartedFile, prompt, "utf8");
          }
          if (rule.waitForFileBeforeInterruptReply) {
            await waitForFile(rule.waitForFileBeforeInterruptReply);
          }
          if (rule.interruptDelayMs && rule.interruptDelayMs > 0) {
            await new Promise((r) => setTimeout(r, rule.interruptDelayMs));
          }
          if (rule.raceCompleteOnInterrupt) {
            const txt = rule.resultText ?? "race-completed";
            notify("session/update", {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: "msg_" + String(++turnSeq),
                content: { type: "text", text: txt },
              },
            });
            reply(msg.id, { stopReason: "end_turn" });
            return;
          }
          reply(msg.id, { stopReason: "cancelled" });
          return;
        }

        const delayMs = rule.delayMs ?? cfg.defaultTurnDelayMs ?? 0;
        if (delayMs > 0) {
          await Promise.race([
            new Promise((r) => setTimeout(r, delayMs)),
            cancelledPromise,
          ]);
        }
        if (controller.signal.aborted) {
          if (rule.interruptStartedFile) {
            mkdirSync(path.dirname(rule.interruptStartedFile), { recursive: true });
            writeFileSync(rule.interruptStartedFile, prompt, "utf8");
          }
          if (rule.waitForFileBeforeInterruptReply) {
            await waitForFile(rule.waitForFileBeforeInterruptReply);
          }
          if (rule.interruptDelayMs && rule.interruptDelayMs > 0) {
            await new Promise((r) => setTimeout(r, rule.interruptDelayMs));
          }
          reply(msg.id, { stopReason: "cancelled" });
          return;
        }

        const baseResult =
          rule.resultText !== undefined
            ? rule.resultText
            : Array.isArray(rule.updates)
              ? undefined
              : "ECHO:" + prompt;
        const histPrefix =
          rule.appendHistoryToResult && state.history.length > 0
            ? "[history:" + state.history.map((h) => h + "=>completed").join(",") + "] "
            : "";
        const finalText = baseResult !== undefined ? histPrefix + baseResult : undefined;
        state.history.push(prompt);
        if (cfg.sessionsFile) {
          writeSessionEntry(cfg.sessionsFile, sid, state);
        }
        if (finalText !== undefined && rule.emitResultAsDelta !== false) {
          notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg_" + String(++turnSeq),
              content: { type: "text", text: finalText },
            },
          });
        }
        reply(msg.id, {
          stopReason: "end_turn",
          ...(rule.usage !== undefined ? { usage: rule.usage } : {}),
          ...(rule.resultMeta !== undefined ? { _meta: rule.resultMeta } : {}),
        });
        if (stdinClosed && rule.exitOnTurnFinishWhenStdinClosed) {
          if (keepAliveTimer) clearInterval(keepAliveTimer);
          process.exit(0);
        }
      } finally {
        activeCancels.delete(sid);
      }
    })();
  }
});
`;
}

/**
 * Installs standalone ACP v1 fake harness executables (`mcode` and optionally `agy`)
 * into `binDir` so production `AcpAdapter` discovers and drives them via `PATH`.
 */
export function installFakeAcpBinaries(options: {
  readonly binDir: string;
  readonly configPath: string;
  readonly installMcode?: boolean | undefined;
  readonly installAgy?: boolean | undefined;
}): {
  readonly mcodePath: string;
  readonly agyPath: string;
} {
  mkdirSync(options.binDir, { recursive: true });
  const mcodePath = path.join(options.binDir, "mcode");
  const agyPath = path.join(options.binDir, "agy");

  if (options.installMcode !== false) {
    writeFileSync(
      mcodePath,
      buildFakeAcpScript("mcode", options.configPath),
      "utf8",
    );
    chmodSync(mcodePath, 0o755);
  }
  if (options.installAgy === true) {
    writeFileSync(
      agyPath,
      buildFakeAcpScript("agy", options.configPath),
      "utf8",
    );
    chmodSync(agyPath, 0o755);
  }
  return { mcodePath, agyPath };
}
