import { appendFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

/**
 * Deterministic binary payload emitted by the protocol-level fake harness so
 * Hub ingestion and standalone `star-hub export` can be verified byte-for-byte.
 */
export const FAKE_S4_ATTACHMENT_BYTES = Buffer.from([
  0x00, 0x53, 0x34, 0x2d, 0x48, 0x55, 0x42, 0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d,
  0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x7f, 0x80, 0x42, 0xaa, 0x55, 0x99,
]);

export const FAKE_S4_ATTACHMENT_NAME = "s4-known-bytes.bin";
export const FAKE_S4_HARNESS_VERSION = "9.9.9-s4-fake";
export const FAKE_S4_PROVIDER = "fake-provider";
export const FAKE_S4_MODEL = "fake-s4-model";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeMessage(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeResult(id: string | number, result: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    result,
  });
}

function writeNotification(method: string, params: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    method,
    params,
  });
}

function asString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0 ? value : fallback;
}

function handleTurnStart(params: Record<string, unknown>): void {
  const sessionId = asString(params.sessionId, "sess-unknown");
  const nativeSessionId = asString(
    params.nativeSessionId,
    `native-${sessionId}`,
  );
  const turnId = asString(params.turnId, "turn-unknown");
  const model = asString(params.model, FAKE_S4_MODEL);
  const effort =
    typeof params.effort === "string" && params.effort.length > 0
      ? params.effort
      : "medium";
  const prompt = asString(params.prompt, "");
  const cwd = asString(params.cwd, process.cwd());
  const observedTarget = {
    harnessVersion: FAKE_S4_HARNESS_VERSION,
    nativeSessionId,
    provider: FAKE_S4_PROVIDER,
    model,
    effort,
  };

  setImmediate(() => {
    const now = new Date().toISOString();
    appendFileSync(
      path.join(cwd, "s4-fake-worktree.log"),
      `${turnId}:${prompt}\n`,
      "utf8",
    );

    writeNotification("turn/observed", {
      turnId,
      observedTarget,
    });

    const toolCallId = `tc-${turnId}-1`;
    writeNotification("tool/event", {
      turnId,
      event: {
        kind: "tool_call",
        harnessVersion: FAKE_S4_HARNESS_VERSION,
        toolCallId,
        toolName: "workspace_append",
        status: "started",
        observedAt: now,
        completeness: "complete",
        inputPayload: { file: "s4-fake-worktree.log", turnId },
      },
    });
    writeNotification("tool/event", {
      turnId,
      event: {
        kind: "tool_call",
        harnessVersion: FAKE_S4_HARNESS_VERSION,
        toolCallId,
        toolName: "workspace_append",
        status: "completed",
        observedAt: now,
        durationMs: 7,
        completeness: "complete",
        inputPayload: { file: "s4-fake-worktree.log", turnId },
        outputPayload: { ok: true, file: "s4-fake-worktree.log" },
        outputText: `Recorded ${turnId} in worktree log`,
      },
    });

    writeNotification("item/event", {
      turnId,
      event: {
        kind: "transcript_item",
        harnessVersion: FAKE_S4_HARNESS_VERSION,
        itemKind: "assistant_message",
        role: "final",
        observedAt: now,
        nativeItemId: `msg-${turnId}`,
        contentText: `S4 fake response (${turnId}): ${prompt}`,
        completeness: "complete",
      },
    });

    if (prompt.includes("[INLINE_ATTACHMENT]")) {
      writeNotification("item/event", {
        turnId,
        event: {
          kind: "transcript_item",
          harnessVersion: FAKE_S4_HARNESS_VERSION,
          itemKind: "attachment",
          role: "standalone",
          observedAt: now,
          nativeItemId: `att-${turnId}`,
          contentText: `Attached ${FAKE_S4_ATTACHMENT_NAME}`,
          completeness: "complete",
          attachment: {
            delivery: "inline_bytes",
            mediaType: "application/octet-stream",
            originalName: FAKE_S4_ATTACHMENT_NAME,
            bytesBase64: FAKE_S4_ATTACHMENT_BYTES.toString("base64"),
          },
        },
      });
    }

    const hasTranscriptGap = prompt.includes("[CONTROLLED_GAP]");
    if (hasTranscriptGap) {
      writeNotification("item/event", {
        turnId,
        event: {
          kind: "transcript_item",
          harnessVersion: FAKE_S4_HARNESS_VERSION,
          itemKind: "gap",
          role: "gap",
          observedAt: now,
          nativeItemId: `gap-${turnId}`,
          completeness: "missing_gap",
          omittedBytes: 128,
          summary: "Controlled transcript gap sample for S4 verification",
        },
      });
    }

    writeNotification("turn/usage", {
      turnId,
      event: {
        kind: "usage",
        harnessVersion: FAKE_S4_HARNESS_VERSION,
        observedAt: now,
        provider: FAKE_S4_PROVIDER,
        model,
        nativeStepId: `step-${turnId}`,
        tokens: {
          inputTokens: 100,
          cachedInputTokens: 10,
          outputTokens: 42,
          reasoningOutputTokens: 5,
          totalTokens: 157,
        },
        cost: {
          rawAmount: 0.0025,
          currency: "USD",
          source: "harness_reported_actual",
        },
      },
    });

    writeNotification("turn/completed", {
      turnId,
      status: "completed",
      observedTarget,
      resultText: `Completed ${turnId}`,
      nativeContextRecoverable: true,
      ...(hasTranscriptGap ? { hasTranscriptGap: true } : {}),
    });
  });
}

function runStdioFakeHarness(): void {
  const sessions = new Map<string, string>();
  const rl = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    const raw: unknown = JSON.parse(trimmed);
    if (!isRecord(raw)) {
      return;
    }
    const id =
      typeof raw.id === "string" || typeof raw.id === "number"
        ? raw.id
        : undefined;
    const method = typeof raw.method === "string" ? raw.method : undefined;
    const params = isRecord(raw.params) ? raw.params : {};

    if (id === undefined || method === undefined) {
      return;
    }

    if (method === "initialize") {
      writeResult(id, {
        harnessVersion: FAKE_S4_HARNESS_VERSION,
        authenticated: true,
        supportsQuota: true,
        models: [
          {
            model: FAKE_S4_MODEL,
            provider: FAKE_S4_PROVIDER,
            displayName: "Fake S4 Model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
            enabled: true,
          },
        ],
      });
      return;
    }

    if (method === "quota/read") {
      writeResult(id, {
        observedAt: new Date().toISOString(),
        windows: [
          {
            scope: "account",
            provider: FAKE_S4_PROVIDER,
            windowKey: "hourly",
            windowDurationMins: 60,
            usedPercent: 12,
            remainingPercent: 88,
            limited: false,
          },
        ],
      });
      return;
    }

    if (method === "session/start") {
      const sessionId = asString(params.sessionId, "sess-default");
      const nativeSessionId = `native-${sessionId}`;
      sessions.set(sessionId, nativeSessionId);
      writeResult(id, { nativeSessionId });
      return;
    }

    if (method === "session/resume") {
      const sessionId = asString(params.sessionId, "sess-default");
      const nativeSessionId = asString(
        params.nativeSessionId,
        sessions.get(sessionId) ?? `native-${sessionId}`,
      );
      sessions.set(sessionId, nativeSessionId);
      writeResult(id, { nativeSessionId });
      return;
    }

    if (method === "turn/start") {
      writeResult(id, { accepted: true });
      handleTurnStart(params);
      return;
    }

    if (method === "turn/interrupt") {
      writeResult(id, { requested: true });
      return;
    }

    writeResult(id, {});
  });
}

const mainEntry = process.argv[1];
if (
  mainEntry !== undefined &&
  pathToFileURL(path.resolve(mainEntry)).href === import.meta.url
) {
  runStdioFakeHarness();
}
