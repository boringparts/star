import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

export type FakeTurnRule = {
  readonly matchPrompt?: string;
  readonly matchPromptIncludes?: string;
  readonly matchModel?: string;
  readonly delayMs?: number;
  readonly hangUntilInterrupt?: boolean;
  readonly keepAliveOnStdinEof?: boolean;
  readonly interruptDelayMs?: number;
  readonly raceCompleteOnInterrupt?: boolean;
  readonly ignoreInterrupt?: boolean;
  readonly crashMidTurn?: boolean;
  readonly waitForFileBeforeTurnStart?: string;
  readonly turnStartedFile?: string;
  readonly waitForFileBeforeTurnComplete?: string;
  readonly writeFile?: {
    readonly relativePath: string;
    readonly content: string;
  };
  readonly observedTarget?: {
    readonly harnessVersion?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly effort?: string;
  };
  readonly events?: readonly {
    readonly method: "item/event" | "tool/event" | "turn/usage";
    readonly event: unknown;
    readonly delayMs?: number;
  }[];
  readonly failTurn?: {
    readonly code: string;
    readonly message: string;
    readonly detail?: string;
    readonly nativeContextRecoverable?: boolean;
  };
  readonly emitReplayEvents?: readonly {
    readonly itemKind: string;
    readonly role: string;
    readonly contentText: string;
    readonly nativeItemId?: string;
  }[];
  readonly appendHistoryToResult?: boolean;
  readonly resultText?: string;
};

export type FakeHarnessConfig = {
  readonly harnessVersion?: string;
  readonly authenticated?: boolean;
  readonly authError?: string;
  readonly supportsQuota?: boolean;
  readonly quotaDelayMs?: number;
  readonly quotaSnapshot?: {
    readonly observedAt?: string;
    readonly authError?: string;
    readonly rateLimitError?: string;
    readonly windows: readonly {
      readonly scope: "account" | "provider" | "pool" | "unknown";
      readonly provider?: string;
      readonly pool?: string;
      readonly windowKey: string;
      readonly windowDurationMins?: number;
      readonly usedPercent?: number;
      readonly remainingPercent?: number;
      readonly limited?: boolean;
      readonly resetsAt?: string;
      readonly nativeFields?: Readonly<Record<string, unknown>>;
    }[];
  };
  readonly exitBeforeInitialize?: number;
  readonly malformedInitialize?: boolean;
  readonly recordEnvPath?: string;
  readonly sessionsFile?: string;
  readonly failResume?: boolean;
  readonly failResumeMessage?: string;
  readonly emitHistoryReplayOnResume?: boolean;
  readonly models?: readonly {
    readonly model: string;
    readonly provider?: string;
    readonly displayName?: string;
    readonly supportedEfforts?: readonly string[];
    readonly defaultEffort?: string;
    readonly enabled?: boolean;
  }[];
  readonly turns?: readonly FakeTurnRule[];
};

const defaultConfig: FakeHarnessConfig = {
  harnessVersion: "fake-1.0.0",
  authenticated: true,
  models: [
    {
      model: "acme/shared-model",
      provider: "acme",
      displayName: "shared-model",
      supportedEfforts: ["low", "medium", "high"],
      defaultEffort: "medium",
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
};

function loadConfig(): FakeHarnessConfig {
  const cfgPath = process.env.STAR_TEST_FAKE_HARNESS_CONFIG;
  if (cfgPath === undefined || cfgPath.trim().length === 0) {
    return defaultConfig;
  }
  return JSON.parse(readFileSync(cfgPath, "utf8")) as FakeHarnessConfig;
}

function writeMessage(msg: unknown): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function writeResponse(id: number, result: unknown): void {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id: number, code: number, message: string): void {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

type PersistedFakeSession = {
  readonly cwd: string;
  readonly model: string;
  readonly turns: readonly {
    readonly prompt: string;
    readonly status: string;
    readonly resultText?: string;
  }[];
};

const inMemorySessions = new Map<string, PersistedFakeSession>();

function loadSessionsMap(
  sessionsFile: string | undefined,
): Map<string, PersistedFakeSession> {
  if (sessionsFile === undefined || !existsSync(sessionsFile)) {
    return new Map(inMemorySessions);
  }
  const parsed = JSON.parse(readFileSync(sessionsFile, "utf8")) as Record<
    string,
    PersistedFakeSession
  >;
  const map = new Map<string, PersistedFakeSession>();
  for (const [k, v] of Object.entries(parsed)) {
    map.set(k, v);
  }
  return map;
}

function saveSessionEntry(
  sessionsFile: string | undefined,
  nativeSessionId: string,
  entry: PersistedFakeSession,
): void {
  inMemorySessions.set(nativeSessionId, entry);
  if (sessionsFile === undefined) {
    return;
  }
  const current = loadSessionsMap(sessionsFile);
  current.set(nativeSessionId, entry);
  mkdirSync(path.dirname(sessionsFile), { recursive: true });
  writeFileSync(
    sessionsFile,
    JSON.stringify(Object.fromEntries(current.entries()), null, 2),
    "utf8",
  );
}

function recordSessionTurnOutcome(
  sessionsFile: string | undefined,
  nativeSessionId: string,
  cwd: string,
  model: string,
  turn: {
    readonly prompt: string;
    readonly status: string;
    readonly resultText?: string;
  },
): void {
  const existing = loadSessionsMap(sessionsFile).get(nativeSessionId);
  saveSessionEntry(sessionsFile, nativeSessionId, {
    cwd: existing?.cwd ?? cwd,
    model: existing?.model ?? model,
    turns: [...(existing?.turns ?? []), turn],
  });
}

function writeNotify(method: string, params: unknown): void {
  writeMessage({ jsonrpc: "2.0", method, params });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForFileGate(
  filePath: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await sleep(15);
  }
}

function findRule(
  config: FakeHarnessConfig,
  params: { readonly prompt: string; readonly model: string },
): FakeTurnRule {
  for (const rule of config.turns ?? []) {
    if (rule.matchPrompt !== undefined && rule.matchPrompt !== params.prompt) {
      continue;
    }
    if (
      rule.matchPromptIncludes !== undefined &&
      !params.prompt.includes(rule.matchPromptIncludes)
    ) {
      continue;
    }
    if (rule.matchModel !== undefined && rule.matchModel !== params.model) {
      continue;
    }
    return rule;
  }
  return {};
}

let sessionSeq = 0;
const interruptHandlers = new Map<string, () => void>();
const pendingInterrupts = new Set<string>();

async function executeTurn(params: {
  readonly sessionId: string;
  readonly nativeSessionId: string;
  readonly turnId: string;
  readonly model: string;
  readonly effort?: string;
  readonly prompt: string;
  readonly cwd: string;
}): Promise<void> {
  const config = loadConfig();
  const rule = findRule(config, params);
  if (rule.turnStartedFile !== undefined) {
    mkdirSync(path.dirname(rule.turnStartedFile), { recursive: true });
    writeFileSync(rule.turnStartedFile, `${params.turnId}\n`, "utf8");
  }
  const harnessVersion = config.harnessVersion ?? "fake-1.0.0";
  const modelMeta = (config.models ?? defaultConfig.models ?? []).find(
    (m) => m.model === params.model,
  );
  const observedTarget = {
    harnessVersion,
    provider: rule.observedTarget?.provider ?? modelMeta?.provider,
    model: rule.observedTarget?.model ?? params.model,
    effort:
      rule.observedTarget?.effort ??
      params.effort ??
      modelMeta?.defaultEffort ??
      "medium",
    nativeSessionId: params.nativeSessionId,
  };

  writeNotify("turn/observed", {
    turnId: params.turnId,
    observedTarget,
  });

  if (rule.writeFile !== undefined) {
    const outPath = path.join(params.cwd, rule.writeFile.relativePath);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, rule.writeFile.content, "utf8");
  }

  for (const replayItem of rule.emitReplayEvents ?? []) {
    writeNotify("item/event", {
      turnId: params.turnId,
      isReplay: true,
      event: {
        kind: "transcript_item",
        itemKind: replayItem.itemKind,
        role: replayItem.role,
        ...(replayItem.nativeItemId !== undefined
          ? { nativeItemId: replayItem.nativeItemId }
          : {}),
        contentText: replayItem.contentText,
        completeness: "complete",
      },
    });
  }

  for (const item of rule.events ?? []) {
    if (item.delayMs !== undefined && item.delayMs > 0) {
      await sleep(item.delayMs);
    }
    writeNotify(item.method, {
      turnId: params.turnId,
      event: item.event,
    });
  }

  if (rule.crashMidTurn) {
    process.stderr.write("Simulated crash mid-turn\n");
    process.exitCode = 1;
    process.stdin.destroy();
    return;
  }

  if (rule.hangUntilInterrupt) {
    const keepAliveTimer = rule.keepAliveOnStdinEof
      ? setInterval(() => {}, 60_000)
      : undefined;
    try {
      if (!pendingInterrupts.delete(params.turnId)) {
        await new Promise<void>((resolve) => {
          interruptHandlers.set(params.turnId, () => {
            interruptHandlers.delete(params.turnId);
            resolve();
          });
        });
      }
    } finally {
      if (keepAliveTimer !== undefined) {
        clearInterval(keepAliveTimer);
      }
    }
    if (rule.ignoreInterrupt) {
      return;
    }
    if (rule.interruptDelayMs !== undefined && rule.interruptDelayMs > 0) {
      await sleep(rule.interruptDelayMs);
    }
    if (rule.raceCompleteOnInterrupt) {
      const raceText = rule.resultText ?? `Completed race: ${params.prompt}`;
      recordSessionTurnOutcome(
        config.sessionsFile,
        params.nativeSessionId,
        params.cwd,
        params.model,
        { prompt: params.prompt, status: "completed", resultText: raceText },
      );
      writeNotify("turn/completed", {
        turnId: params.turnId,
        status: "completed",
        observedTarget,
        resultText: raceText,
        nativeContextRecoverable: true,
      });
      return;
    }
    recordSessionTurnOutcome(
      config.sessionsFile,
      params.nativeSessionId,
      params.cwd,
      params.model,
      { prompt: params.prompt, status: "interrupted" },
    );
    writeNotify("turn/completed", {
      turnId: params.turnId,
      status: "interrupted",
      observedTarget,
      error: {
        code: "interrupted",
        message: "Turn interrupted by caller.",
      },
      nativeContextRecoverable: true,
    });
    return;
  }

  if (rule.delayMs !== undefined && rule.delayMs > 0) {
    await sleep(rule.delayMs);
  }
  if (rule.waitForFileBeforeTurnComplete !== undefined) {
    await waitForFileGate(rule.waitForFileBeforeTurnComplete);
  }

  if (rule.failTurn !== undefined) {
    recordSessionTurnOutcome(
      config.sessionsFile,
      params.nativeSessionId,
      params.cwd,
      params.model,
      { prompt: params.prompt, status: "failed" },
    );
    writeNotify("turn/completed", {
      turnId: params.turnId,
      status: "failed",
      observedTarget,
      error: {
        code: rule.failTurn.code,
        message: rule.failTurn.message,
        ...(rule.failTurn.detail !== undefined
          ? { detail: rule.failTurn.detail }
          : {}),
      },
      nativeContextRecoverable: rule.failTurn.nativeContextRecoverable ?? false,
    });
    return;
  }

  const sessionState = loadSessionsMap(config.sessionsFile).get(
    params.nativeSessionId,
  );
  const priorHistorySummary =
    rule.appendHistoryToResult && sessionState !== undefined
      ? ` [history:${sessionState.turns.map((t) => `${t.prompt}=>${t.status}`).join("|")}]`
      : "";
  const resultText = `${rule.resultText ?? `Fake reply from ${params.model}: ${params.prompt}`}${priorHistorySummary}`;
  recordSessionTurnOutcome(
    config.sessionsFile,
    params.nativeSessionId,
    params.cwd,
    params.model,
    { prompt: params.prompt, status: "completed", resultText },
  );
  if ((rule.events ?? []).length === 0) {
    writeNotify("item/event", {
      turnId: params.turnId,
      event: {
        kind: "transcript_item",
        itemKind: "assistant_message",
        role: "final",
        nativeItemId: `msg_${params.turnId}`,
        contentText: resultText,
        completeness: "complete",
      },
    });
    writeNotify("turn/usage", {
      turnId: params.turnId,
      event: {
        kind: "usage",
        observedAt: new Date().toISOString(),
        ...(observedTarget.provider !== undefined
          ? { provider: observedTarget.provider }
          : {}),
        model: params.model,
        tokens: {
          inputTokens: 12,
          cachedInputTokens: 2,
          cacheWriteInputTokens: 1,
          outputTokens: 8,
          reasoningOutputTokens: 3,
          totalTokens: 20,
        },
        cost: {
          rawAmount: 0.001,
          currency: "USD",
          source: "harness_reported_estimate",
        },
        nativeUsage: { raw_in: 12, raw_out: 8 },
      },
    });
  }

  writeNotify("turn/completed", {
    turnId: params.turnId,
    status: "completed",
    observedTarget,
    resultText,
    nativeContextRecoverable: true,
  });
}

const startupConfig = loadConfig();
if (startupConfig.recordEnvPath !== undefined) {
  mkdirSync(path.dirname(startupConfig.recordEnvPath), { recursive: true });
  writeFileSync(
    startupConfig.recordEnvPath,
    JSON.stringify(process.env, null, 2),
    "utf8",
  );
}

if (startupConfig.exitBeforeInitialize !== undefined) {
  process.exitCode = startupConfig.exitBeforeInitialize;
  process.stdin.destroy();
} else {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    const req = JSON.parse(trimmed) as {
      readonly id?: number;
      readonly method: string;
      readonly params?: Record<string, unknown>;
    };
    const cfg = loadConfig();
    if (req.method === "initialize") {
      if (cfg.malformedInitialize) {
        process.stdout.write("not-json-at-all\n");
        return;
      }
      if (req.id !== undefined) {
        writeResponse(req.id, {
          harnessVersion: cfg.harnessVersion ?? "fake-1.0.0",
          authenticated: cfg.authenticated ?? true,
          ...(cfg.authError !== undefined ? { authError: cfg.authError } : {}),
          ...(cfg.supportsQuota !== undefined
            ? { supportsQuota: cfg.supportsQuota }
            : {}),
          models: cfg.models ?? defaultConfig.models,
        });
      }
    } else if (req.method === "quota/read") {
      void (async () => {
        if (cfg.quotaDelayMs !== undefined && cfg.quotaDelayMs > 0) {
          await sleep(cfg.quotaDelayMs);
        }
        if (req.id !== undefined) {
          const snap = cfg.quotaSnapshot ?? { windows: [] };
          writeResponse(req.id, {
            observedAt: snap.observedAt ?? new Date().toISOString(),
            ...(snap.authError !== undefined
              ? { authError: snap.authError }
              : {}),
            ...(snap.rateLimitError !== undefined
              ? { rateLimitError: snap.rateLimitError }
              : {}),
            windows: snap.windows,
          });
        }
      })();
    } else if (req.method === "session/start") {
      sessionSeq += 1;
      const nativeSessionId = `native_fake_${String(process.pid)}_${String(sessionSeq)}`;
      const startParams = (req.params ?? {}) as {
        readonly cwd?: string;
        readonly model?: string;
      };
      saveSessionEntry(cfg.sessionsFile, nativeSessionId, {
        cwd: startParams.cwd ?? process.cwd(),
        model: startParams.model ?? "unknown",
        turns: [],
      });
      if (req.id !== undefined) {
        writeResponse(req.id, { nativeSessionId });
      }
    } else if (req.method === "session/resume") {
      const resumeParams = (req.params ?? {}) as {
        readonly nativeSessionId?: string;
        readonly cwd?: string;
      };
      const targetNativeId = resumeParams.nativeSessionId ?? "";
      const sessions = loadSessionsMap(cfg.sessionsFile);
      const found = sessions.get(targetNativeId);
      if (cfg.failResume) {
        if (req.id !== undefined) {
          writeError(
            req.id,
            -32002,
            cfg.failResumeMessage ?? "Session resume rejected by harness.",
          );
        }
        return;
      }
      if (cfg.sessionsFile !== undefined && found === undefined) {
        if (req.id !== undefined) {
          writeError(
            req.id,
            -32002,
            `Unknown nativeSessionId '${targetNativeId}' for session/resume.`,
          );
        }
        return;
      }
      if (
        found !== undefined &&
        resumeParams.cwd !== undefined &&
        found.cwd !== resumeParams.cwd
      ) {
        if (req.id !== undefined) {
          writeError(
            req.id,
            -32002,
            `Session resume cwd mismatch: expected '${found.cwd}', got '${resumeParams.cwd}'.`,
          );
        }
        return;
      }
      if (cfg.emitHistoryReplayOnResume && found !== undefined) {
        for (const priorTurn of found.turns) {
          writeNotify("item/event", {
            isReplay: true,
            nativeSessionId: targetNativeId,
            event: {
              kind: "transcript_item",
              itemKind: "assistant_message",
              role: "final",
              contentText: priorTurn.resultText ?? priorTurn.prompt,
              completeness: "complete",
            },
          });
        }
      }
      if (req.id !== undefined) {
        writeResponse(req.id, { nativeSessionId: targetNativeId });
      }
    } else if (req.method === "turn/start") {
      const params = req.params as {
        readonly sessionId: string;
        readonly nativeSessionId: string;
        readonly turnId: string;
        readonly model: string;
        readonly effort?: string;
        readonly prompt: string;
        readonly cwd: string;
      };
      const rule = findRule(cfg, params);
      void (async () => {
        if (rule.waitForFileBeforeTurnStart !== undefined) {
          await waitForFileGate(rule.waitForFileBeforeTurnStart);
        }
        if (req.id !== undefined) {
          writeResponse(req.id, { accepted: true });
        }
        await executeTurn(params);
      })();
    } else if (req.method === "turn/interrupt") {
      const rawTurnId = req.params?.turnId;
      const turnId = typeof rawTurnId === "string" ? rawTurnId : "";
      if (req.id !== undefined) {
        writeResponse(req.id, { requested: true });
      }
      const wake = interruptHandlers.get(turnId);
      if (wake !== undefined) {
        wake();
      } else {
        pendingInterrupts.add(turnId);
      }
    }
  });
}
