import type {
  CatalogModel,
  ObservedTarget,
  QuotaSnapshot,
  QuotaWindow,
  TokenUsage,
  ToolCallStatus,
  TranscriptCompleteness,
  TurnError,
} from "@star/protocol";
import { z } from "zod";

import type { HarnessStreamEvent, HarnessTurnOutcome } from "./types.ts";

export const codexInitializeResultSchema = z.looseObject({
  userAgent: z.string().min(1),
  codexHome: z.string().optional(),
});

export const codexAccountReadResultSchema = z.looseObject({
  account: z.unknown().nullable().optional(),
  requiresOpenaiAuth: z.boolean(),
});

export const codexConfigReadResultSchema = z.looseObject({
  config: z
    .looseObject({
      model_provider: z.string().nullable().optional(),
    })
    .optional(),
});

export const codexModelListResultSchema = z.looseObject({
  data: z.array(
    z.looseObject({
      id: z.string().optional(),
      model: z.string(),
      displayName: z.string().optional(),
      hidden: z.boolean().optional(),
      supportedReasoningEfforts: z
        .array(
          z.looseObject({
            reasoningEffort: z.string().min(1),
          }),
        )
        .optional(),
      defaultReasoningEffort: z.string().nullable().optional(),
    }),
  ),
  nextCursor: z.string().nullable().optional(),
});

export const codexThreadEnvelopeSchema = z.looseObject({
  thread: z.looseObject({
    id: z.string().min(1),
    cliVersion: z.string().optional(),
    cwd: z.string().optional(),
    modelProvider: z.string().optional(),
  }),
  model: z.string().optional(),
  modelProvider: z.string().optional(),
  reasoningEffort: z.string().nullable().optional(),
});

export const codexTurnStartResultSchema = z.looseObject({
  turn: z.looseObject({
    id: z.string().min(1),
    status: z.string().optional(),
  }),
});

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Extracts the semantic Codex CLI version from the `initialize.userAgent`
 * string (e.g. `"star/0.177.0 (Linux ...)"` -> `"0.177.0"`).
 */
export function extractHarnessVersionFromUserAgent(
  userAgent: string,
): string | undefined {
  const match = /^[^/\s]+\/([^\s(]+)/u.exec(userAgent.trim());
  const version = match?.[1]?.trim();
  return version !== undefined && version.length > 0 ? version : undefined;
}

export function extractExtraFields(
  obj: Record<string, unknown>,
  excludedKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const extras: Record<string, unknown> = {};
  let hasKeys = false;
  for (const [key, value] of Object.entries(obj)) {
    if (excludedKeys.has(key) || value === undefined) {
      continue;
    }
    extras[key] = value;
    hasKeys = true;
  }
  return hasKeys ? extras : undefined;
}

export function extractCodexOmittedBytes(
  output: string | undefined,
): number | undefined {
  if (output === undefined) {
    return undefined;
  }
  const match = /\.\.\.\s*(\d+)\s*bytes omitted\s*\.\.\./u.exec(output);
  if (match === null) {
    return undefined;
  }
  const parsed = Number.parseInt(match[1] ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function mapCodexModelListToCatalog(
  entries: z.output<typeof codexModelListResultSchema>["data"],
  options: {
    readonly harness: string;
    readonly provider?: string | undefined;
    readonly observedAt: string;
  },
): CatalogModel[] {
  const models: CatalogModel[] = [];
  for (const entry of entries) {
    if (entry.hidden === true) {
      continue;
    }
    const modelId = entry.model.trim();
    if (modelId.length === 0) {
      continue;
    }
    const supportedEfforts = (entry.supportedReasoningEfforts ?? [])
      .map((item) => item.reasoningEffort.trim())
      .filter((effort) => effort.length > 0);
    const defaultEffort =
      typeof entry.defaultReasoningEffort === "string" &&
      entry.defaultReasoningEffort.trim().length > 0
        ? entry.defaultReasoningEffort.trim()
        : undefined;
    const displayName =
      typeof entry.displayName === "string" &&
      entry.displayName.trim().length > 0
        ? entry.displayName.trim()
        : undefined;

    models.push({
      harness: options.harness,
      model: modelId,
      ...(options.provider !== undefined && options.provider.length > 0
        ? { provider: options.provider }
        : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      supportedEfforts,
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      enabled: true,
      observedAt: options.observedAt,
    });
  }
  return models;
}

function normalizeResetTimestamp(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const iso = new Date(ms).toISOString();
    return Number.isNaN(Date.parse(iso)) ? undefined : iso;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  return undefined;
}

function collectRawRateLimitSnapshots(
  payload: Record<string, unknown>,
): readonly {
  readonly bucketKey?: string;
  readonly snapshot: Record<string, unknown>;
}[] {
  const collected: {
    readonly bucketKey?: string;
    readonly snapshot: Record<string, unknown>;
  }[] = [];
  const byLimitId = payload.rateLimitsByLimitId;
  if (isPlainRecord(byLimitId) && Object.keys(byLimitId).length > 0) {
    for (const [key, value] of Object.entries(byLimitId)) {
      if (isPlainRecord(value)) {
        collected.push({ bucketKey: key, snapshot: value });
      }
    }
  }
  if (collected.length === 0 && isPlainRecord(payload.rateLimits)) {
    collected.push({ snapshot: payload.rateLimits });
  }
  return collected;
}

/**
 * Translates Codex `account/rateLimits/read` or `account/rateLimits/updated`
 * payloads into a normalized `@star/protocol` `QuotaSnapshot` (minus
 * daemon-assigned `snapshotId` and `nodeId`).
 */
export function parseCodexRateLimitsToSnapshot(
  rawPayload: unknown,
  observedAt: string,
): Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined {
  if (!isPlainRecord(rawPayload)) {
    return undefined;
  }

  const buckets = collectRawRateLimitSnapshots(rawPayload);
  if (buckets.length === 0) {
    return undefined;
  }

  const ordinaryUsageAllowed =
    typeof rawPayload.ordinaryUsageAllowed === "boolean"
      ? rawPayload.ordinaryUsageAllowed
      : undefined;
  const multiBucket = buckets.length > 1;
  const windows: QuotaWindow[] = [];
  const usedKeys = new Set<string>();

  for (const bucket of buckets) {
    const { snapshot } = bucket;
    const limitIdRaw =
      typeof snapshot.limitId === "string" && snapshot.limitId.trim().length > 0
        ? snapshot.limitId.trim()
        : bucket.bucketKey;
    const keyPrefix =
      limitIdRaw !== undefined && (multiBucket || limitIdRaw !== "codex")
        ? `${limitIdRaw}:`
        : "";
    const limitReached =
      snapshot.rateLimitReachedType !== null &&
      snapshot.rateLimitReachedType !== undefined;

    for (const slot of ["primary", "secondary"] as const) {
      const rawWin = snapshot[slot];
      if (!isPlainRecord(rawWin)) {
        continue;
      }

      const rawDuration = rawWin.windowDurationMins;
      const windowDurationMins =
        typeof rawDuration === "number" &&
        Number.isInteger(rawDuration) &&
        rawDuration > 0
          ? rawDuration
          : undefined;

      const rawUsed = rawWin.usedPercent;
      const usedPercent =
        typeof rawUsed === "number" && Number.isFinite(rawUsed)
          ? Math.max(0, Math.min(100, rawUsed))
          : undefined;
      const remainingPercent =
        usedPercent !== undefined
          ? Math.max(0, Math.min(100, 100 - usedPercent))
          : undefined;

      let windowKey =
        windowDurationMins !== undefined
          ? `${keyPrefix}${String(windowDurationMins)}m`
          : `${keyPrefix}${slot}`;
      if (usedKeys.has(windowKey)) {
        windowKey = `${windowKey}:${slot}`;
      }
      usedKeys.add(windowKey);

      const resetsAt = normalizeResetTimestamp(rawWin.resetsAt);
      const limited =
        limitReached || (usedPercent !== undefined && usedPercent >= 100);

      const nativeFields: Record<string, unknown> = {
        slot,
        ...rawWin,
        ...(limitIdRaw !== undefined ? { limitId: limitIdRaw } : {}),
        ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
      };
      for (const [key, value] of Object.entries(snapshot)) {
        if (key === "primary" || key === "secondary" || value == null) {
          continue;
        }
        if (!(key in nativeFields)) {
          nativeFields[key] = value;
        }
      }

      windows.push({
        scope: "account",
        windowKey,
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        limited,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        nativeFields,
      });
    }
  }

  return {
    harness: "codex",
    observedAt,
    windows,
  };
}

function readNonNegInt(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const val = obj[key];
  return typeof val === "number" && Number.isInteger(val) && val >= 0
    ? val
    : undefined;
}

export function parseCodexTokenBreakdown(raw: unknown): TokenUsage | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const inputTokens = readNonNegInt(raw, "inputTokens");
  const cachedInputTokens = readNonNegInt(raw, "cachedInputTokens");
  const cacheWriteInputTokens = readNonNegInt(raw, "cacheWriteInputTokens");
  const outputTokens = readNonNegInt(raw, "outputTokens");
  const reasoningOutputTokens = readNonNegInt(raw, "reasoningOutputTokens");
  const totalTokens = readNonNegInt(raw, "totalTokens");

  if (
    inputTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteInputTokens === undefined &&
    outputTokens === undefined &&
    reasoningOutputTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export function sumTokenUsages(
  steps: readonly TokenUsage[],
): TokenUsage | undefined {
  if (steps.length === 0) {
    return undefined;
  }
  const fields: (keyof TokenUsage)[] = [
    "inputTokens",
    "cachedInputTokens",
    "cacheWriteInputTokens",
    "outputTokens",
    "reasoningOutputTokens",
    "totalTokens",
  ];
  const summed: Record<string, number> = {};
  for (const field of fields) {
    let seen = false;
    let total = 0;
    for (const step of steps) {
      const value = step[field];
      if (value !== undefined) {
        seen = true;
        total += value;
      }
    }
    if (seen) {
      summed[field] = total;
    }
  }
  return Object.keys(summed).length > 0 ? summed : undefined;
}

export function mapCodexTurnError(
  rawError: unknown,
  fallbackMessage?: string,
): TurnError | undefined {
  if (!isPlainRecord(rawError)) {
    return fallbackMessage !== undefined
      ? { code: "harness_error", message: fallbackMessage }
      : undefined;
  }
  const message =
    typeof rawError.message === "string" && rawError.message.trim().length > 0
      ? rawError.message
      : (fallbackMessage ?? "Codex turn failed.");
  const infoRaw = rawError.codexErrorInfo;
  const infoStr =
    typeof infoRaw === "string"
      ? infoRaw.toLowerCase()
      : isPlainRecord(infoRaw)
        ? (Object.keys(infoRaw)[0]?.toLowerCase() ?? "")
        : "";

  let code: TurnError["code"] = "harness_error";
  if (infoStr.includes("unauthorized") || /auth|unauthorized/iu.test(message)) {
    code = "auth_failed";
  } else if (
    infoStr.includes("ratelimit") ||
    infoStr.includes("usagelimit") ||
    infoStr.includes("usage_limit") ||
    /rate limit/iu.test(message)
  ) {
    code = "rate_limited";
  } else if (infoStr.includes("contextwindow")) {
    code = "harness_error";
  }

  return {
    code,
    message,
    ...(typeof rawError.additionalDetails === "string"
      ? { nativeCode: infoStr || undefined }
      : infoStr.length > 0
        ? { nativeCode: infoStr }
        : {}),
  };
}

export type MappedCompletedItemResult = {
  readonly events: readonly HarnessStreamEvent[];
  readonly assistantText?: string | undefined;
  readonly assistantPhase?: string | undefined;
  readonly startedTool?: boolean | undefined;
};

function mapToolStatus(raw: unknown): ToolCallStatus {
  if (raw === "completed") return "completed";
  if (raw === "failed" || raw === "declined") return "failed";
  if (raw === "interrupted") return "interrupted";
  if (raw === "inProgress" || raw === "in_progress") return "in_progress";
  return "unknown";
}

function readStringArrayText(raw: unknown): string {
  if (!Array.isArray(raw)) {
    return "";
  }
  return raw.filter((v): v is string => typeof v === "string").join("\n");
}

function buildToolStartEvent(
  item: Record<string, unknown>,
  harnessVersion: string | undefined,
  observedAt: string,
): Extract<HarnessStreamEvent, { kind: "tool_call" }> | undefined {
  const itemType = typeof item.type === "string" ? item.type : "";
  const itemId = typeof item.id === "string" ? item.id : undefined;
  if (itemId === undefined) {
    return undefined;
  }

  if (itemType === "commandExecution") {
    const command = typeof item.command === "string" ? item.command : "";
    return {
      kind: "tool_call",
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      toolCallId: itemId,
      nativeType: "commandExecution",
      nativeItemId: itemId,
      toolName: "commandExecution",
      status: "started",
      observedAt,
      completeness: "unknown",
      ...(command.length > 0 ? { summary: command } : {}),
      inputPayload: {
        command,
        ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}),
        ...(item.source !== undefined ? { source: item.source } : {}),
        ...(typeof item.scriptPath === "string"
          ? { scriptPath: item.scriptPath }
          : {}),
        ...(item.commandActions !== undefined
          ? { commandActions: item.commandActions }
          : {}),
      },
      nativePayload: item,
    };
  }

  if (itemType === "mcpToolCall") {
    const server = typeof item.server === "string" ? item.server : "mcp";
    const tool = typeof item.tool === "string" ? item.tool : "tool";
    return {
      kind: "tool_call",
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      toolCallId: itemId,
      nativeType: "mcpToolCall",
      nativeItemId: itemId,
      toolName: `${server}.${tool}`,
      status: "started",
      observedAt,
      completeness: "unknown",
      inputPayload: { server, tool, arguments: item.arguments },
      nativePayload: item,
    };
  }

  if (itemType === "dynamicToolCall") {
    const tool = typeof item.tool === "string" ? item.tool : "dynamicTool";
    return {
      kind: "tool_call",
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      toolCallId: itemId,
      nativeType: "dynamicToolCall",
      nativeItemId: itemId,
      toolName: tool,
      status: "started",
      observedAt,
      completeness: "unknown",
      inputPayload: {
        tool,
        ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
        arguments: item.arguments,
      },
      nativePayload: item,
    };
  }

  if (itemType === "collabAgentToolCall") {
    const tool = typeof item.tool === "string" ? item.tool : "collabAgent";
    return {
      kind: "tool_call",
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
      toolCallId: itemId,
      nativeType: "collabAgentToolCall",
      nativeItemId: itemId,
      toolName: tool,
      status: "started",
      observedAt,
      completeness: "unknown",
      inputPayload: {
        tool,
        ...(item.prompt !== undefined ? { prompt: item.prompt } : {}),
        ...(item.model !== undefined ? { model: item.model } : {}),
      },
      nativePayload: item,
    };
  }

  return undefined;
}

export function mapCodexStartedItem(
  rawItem: unknown,
  options: {
    readonly harnessVersion?: string | undefined;
    readonly observedAt: string;
  },
): {
  readonly event?: HarnessStreamEvent | undefined;
  readonly trackedTool?:
    | {
        readonly toolCallId: string;
        readonly toolName: string;
        readonly nativeType?: string | undefined;
      }
    | undefined;
} {
  if (!isPlainRecord(rawItem)) {
    return {};
  }
  const toolStart = buildToolStartEvent(
    rawItem,
    options.harnessVersion,
    options.observedAt,
  );
  if (toolStart === undefined) {
    return {};
  }
  return {
    event: toolStart,
    trackedTool: {
      toolCallId: toolStart.toolCallId,
      toolName: toolStart.toolName,
      ...(toolStart.nativeType !== undefined
        ? { nativeType: toolStart.nativeType }
        : {}),
    },
  };
}

/**
 * Translates a completed Codex `ThreadItem` into Star transcript/tool events,
 * preserving unknown extension fields, original `nativePayload`, and distinguishing
 * `thought_summary` vs `thought` as well as harness-truncated tool output.
 */
export function mapCodexCompletedItem(
  rawItem: unknown,
  options: {
    readonly harnessVersion?: string | undefined;
    readonly observedAt: string;
    readonly hasSummaryDelta?: boolean | undefined;
    readonly hasThoughtDelta?: boolean | undefined;
  },
): MappedCompletedItemResult {
  if (!isPlainRecord(rawItem)) {
    return { events: [] };
  }

  const itemType = typeof rawItem.type === "string" ? rawItem.type : "unknown";
  const itemId = typeof rawItem.id === "string" ? rawItem.id : undefined;
  const harnessVersion = options.harnessVersion;

  if (itemType === "userMessage") {
    return { events: [] };
  }

  if (itemType === "agentMessage") {
    const text = typeof rawItem.text === "string" ? rawItem.text : "";
    const phase = typeof rawItem.phase === "string" ? rawItem.phase : undefined;
    const extraFields = extractExtraFields(
      rawItem,
      new Set(["id", "type", "text"]),
    );
    return {
      assistantText: text,
      assistantPhase: phase,
      events: [
        {
          kind: "transcript_item",
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          itemKind: "assistant_message",
          role: "final",
          observedAt: options.observedAt,
          nativeType: "agentMessage",
          ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
          contentText: text,
          completeness: text.length > 0 ? "complete" : "empty",
          ...(phase !== undefined
            ? { summary: `agentMessage (${phase})` }
            : {}),
          ...(extraFields !== undefined ? { extraFields } : {}),
          nativePayload: rawItem,
        },
      ],
    };
  }

  if (itemType === "reasoning") {
    const events: HarnessStreamEvent[] = [];
    const summaryText = readStringArrayText(rawItem.summary);
    const thoughtText = readStringArrayText(rawItem.content);
    const extraFields = extractExtraFields(
      rawItem,
      new Set(["id", "type", "summary", "content"]),
    );

    if (summaryText.length > 0 || options.hasSummaryDelta === true) {
      events.push({
        kind: "transcript_item",
        ...(harnessVersion !== undefined ? { harnessVersion } : {}),
        itemKind: "thought_summary",
        role: "final",
        observedAt: options.observedAt,
        nativeType: "reasoning_summary",
        ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
        contentText: summaryText,
        completeness: summaryText.length > 0 ? "complete" : "empty",
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawItem,
      });
    }

    if (thoughtText.length > 0 || options.hasThoughtDelta === true) {
      events.push({
        kind: "transcript_item",
        ...(harnessVersion !== undefined ? { harnessVersion } : {}),
        itemKind: "thought",
        role: "final",
        observedAt: options.observedAt,
        nativeType: "reasoning_thought",
        ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
        contentText: thoughtText,
        completeness: thoughtText.length > 0 ? "complete" : "empty",
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawItem,
      });
    }

    if (events.length === 0) {
      events.push({
        kind: "transcript_item",
        ...(harnessVersion !== undefined ? { harnessVersion } : {}),
        itemKind: "thought",
        role: "final",
        observedAt: options.observedAt,
        nativeType: "reasoning",
        ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
        contentText: "",
        completeness: "empty",
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawItem,
      });
    }

    return { events };
  }

  if (itemType === "plan") {
    const text = typeof rawItem.text === "string" ? rawItem.text : "";
    const extraFields = extractExtraFields(
      rawItem,
      new Set(["id", "type", "text"]),
    );
    return {
      events: [
        {
          kind: "transcript_item",
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          itemKind: "plan",
          role: "final",
          observedAt: options.observedAt,
          nativeType: "plan",
          ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
          contentText: text,
          completeness: text.length > 0 ? "complete" : "empty",
          ...(extraFields !== undefined ? { extraFields } : {}),
          nativePayload: rawItem,
        },
      ],
    };
  }

  if (itemType === "fileChange") {
    const extraFields = extractExtraFields(
      rawItem,
      new Set(["id", "type", "changes"]),
    );
    const changesJson = JSON.stringify(rawItem.changes ?? []);
    return {
      events: [
        {
          kind: "transcript_item",
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          itemKind: "patch",
          role: "final",
          observedAt: options.observedAt,
          nativeType: "fileChange",
          ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
          contentText: changesJson,
          completeness: "complete",
          ...(extraFields !== undefined ? { extraFields } : {}),
          nativePayload: rawItem,
        },
      ],
    };
  }

  if (itemType === "commandExecution" && itemId !== undefined) {
    const status = mapToolStatus(rawItem.status);
    const command = typeof rawItem.command === "string" ? rawItem.command : "";
    const aggregatedOutput =
      typeof rawItem.aggregatedOutput === "string"
        ? rawItem.aggregatedOutput
        : undefined;
    const omittedBytes = extractCodexOmittedBytes(aggregatedOutput);
    const completeness: TranscriptCompleteness =
      omittedBytes !== undefined
        ? "truncated_by_harness"
        : status === "interrupted"
          ? "partial_interrupted"
          : aggregatedOutput === undefined
            ? "unknown"
            : "complete";
    const durationMs =
      typeof rawItem.durationMs === "number" &&
      Number.isFinite(rawItem.durationMs) &&
      rawItem.durationMs >= 0
        ? Math.round(rawItem.durationMs)
        : undefined;

    return {
      startedTool: true,
      events: [
        {
          kind: "tool_call",
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          toolCallId: itemId,
          nativeType: "commandExecution",
          nativeItemId: itemId,
          toolName: "commandExecution",
          status,
          observedAt: options.observedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
          completeness,
          ...(omittedBytes !== undefined ? { omittedBytes } : {}),
          ...(command.length > 0 ? { summary: command } : {}),
          inputPayload: {
            command,
            ...(typeof rawItem.cwd === "string" ? { cwd: rawItem.cwd } : {}),
            ...(rawItem.source !== undefined ? { source: rawItem.source } : {}),
            ...(typeof rawItem.scriptPath === "string"
              ? { scriptPath: rawItem.scriptPath }
              : {}),
            ...(rawItem.commandActions !== undefined
              ? { commandActions: rawItem.commandActions }
              : {}),
          },
          outputPayload: {
            exitCode: rawItem.exitCode ?? null,
            aggregatedOutput: aggregatedOutput ?? null,
            status: rawItem.status ?? null,
          },
          ...(aggregatedOutput !== undefined
            ? { outputText: aggregatedOutput }
            : {}),
          nativePayload: rawItem,
        },
      ],
    };
  }

  if (
    (itemType === "mcpToolCall" ||
      itemType === "dynamicToolCall" ||
      itemType === "collabAgentToolCall") &&
    itemId !== undefined
  ) {
    const status = mapToolStatus(rawItem.status);
    const durationMs =
      typeof rawItem.durationMs === "number" &&
      Number.isFinite(rawItem.durationMs) &&
      rawItem.durationMs >= 0
        ? Math.round(rawItem.durationMs)
        : undefined;
    const toolName =
      itemType === "mcpToolCall"
        ? `${typeof rawItem.server === "string" ? rawItem.server : "mcp"}.${typeof rawItem.tool === "string" ? rawItem.tool : "tool"}`
        : typeof rawItem.tool === "string"
          ? rawItem.tool
          : itemType;

    return {
      startedTool: true,
      events: [
        {
          kind: "tool_call",
          ...(harnessVersion !== undefined ? { harnessVersion } : {}),
          toolCallId: itemId,
          nativeType: itemType,
          nativeItemId: itemId,
          toolName,
          status,
          observedAt: options.observedAt,
          ...(durationMs !== undefined ? { durationMs } : {}),
          completeness:
            status === "interrupted" ? "partial_interrupted" : "complete",
          inputPayload:
            itemType === "mcpToolCall"
              ? {
                  server: rawItem.server,
                  tool: rawItem.tool,
                  arguments: rawItem.arguments,
                }
              : itemType === "dynamicToolCall"
                ? {
                    tool: rawItem.tool,
                    namespace: rawItem.namespace,
                    arguments: rawItem.arguments,
                  }
                : rawItem,
          outputPayload:
            itemType === "mcpToolCall"
              ? { result: rawItem.result, error: rawItem.error }
              : itemType === "dynamicToolCall"
                ? {
                    success: rawItem.success,
                    contentItems: rawItem.contentItems,
                  }
                : {
                    agentsStates: rawItem.agentsStates,
                    receiverThreadIds: rawItem.receiverThreadIds,
                  },
          nativePayload: rawItem,
        },
      ],
    };
  }

  const extraFields = extractExtraFields(rawItem, new Set(["id", "type"]));
  return {
    events: [
      {
        kind: "transcript_item",
        ...(harnessVersion !== undefined ? { harnessVersion } : {}),
        itemKind: "native_other",
        role: "final",
        observedAt: options.observedAt,
        nativeType: itemType,
        ...(itemId !== undefined ? { nativeItemId: itemId } : {}),
        contentText: JSON.stringify(rawItem),
        completeness: "complete",
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawItem,
      },
    ],
  };
}

export const codexThreadReadResultSchema = z.looseObject({
  thread: z.looseObject({
    id: z.string().min(1),
    cliVersion: z.string().optional(),
    modelProvider: z.string().optional(),
    model: z.string().nullable().optional(),
    reasoningEffort: z.string().nullable().optional(),
    turns: z
      .array(
        z.looseObject({
          id: z.string().min(1),
          status: z.string(),
          completedAt: z.number().nullable().optional(),
          error: z.unknown().nullable().optional(),
          items: z.array(z.looseObject({ type: z.string() })).default([]),
        }),
      )
      .default([]),
  }),
});

function extractUserMessageItemText(item: Record<string, unknown>): string {
  const content = Array.isArray(item.content) ? item.content : [];
  const parts: string[] = [];
  for (const part of content) {
    if (
      isPlainRecord(part) &&
      part.type === "text" &&
      typeof part.text === "string"
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("");
}

/**
 * Maps a Codex `thread/read` (`includeTurns: true`) payload to a reliable
 * terminal `HarnessTurnOutcome` when the matched turn has settled on disk.
 * Returns `undefined` when the turn is still `inProgress`, lacks a non-null
 * `completedAt` timestamp (Codex synthesizes `status: "interrupted"` with
 * `completedAt: null` for unclosed rollouts), or cannot be uniquely identified.
 */
export function extractCodexTurnRecoveryOutcome(
  rawReadResult: unknown,
  options: {
    readonly nativeSessionId: string;
    readonly nativeTurnId?: string | undefined;
    readonly turnSeq: number;
    readonly promptText?: string | undefined;
    readonly harnessVersion?: string | undefined;
  },
): HarnessTurnOutcome | undefined {
  const parsed = codexThreadReadResultSchema.safeParse(rawReadResult);
  if (!parsed.success) {
    return undefined;
  }
  const thread = parsed.data.thread;
  if (thread.id !== options.nativeSessionId) {
    return undefined;
  }

  let matchedTurn =
    options.nativeTurnId !== undefined
      ? thread.turns.find((t) => t.id === options.nativeTurnId)
      : undefined;

  if (matchedTurn === undefined && options.nativeTurnId === undefined) {
    const candidate = thread.turns[options.turnSeq - 1];
    if (candidate === undefined) {
      return undefined;
    }
    if (options.promptText !== undefined) {
      const userItems = candidate.items.filter(
        (item) => item.type === "userMessage",
      );
      if (userItems.length > 0) {
        const matchesPrompt = userItems.some(
          (item) => extractUserMessageItemText(item) === options.promptText,
        );
        if (!matchesPrompt) {
          return undefined;
        }
      }
    }
    matchedTurn = candidate;
  }

  if (
    matchedTurn === undefined ||
    matchedTurn.status === "inProgress" ||
    matchedTurn.completedAt === null ||
    matchedTurn.completedAt === undefined
  ) {
    return undefined;
  }

  const finalAnswers: string[] = [];
  const fallbackMessages: string[] = [];
  for (const item of matchedTurn.items) {
    if (item.type !== "agentMessage") {
      continue;
    }
    const text = typeof item.text === "string" ? item.text : undefined;
    if (text === undefined || text.length === 0) {
      continue;
    }
    if (item.phase === "final_answer") {
      finalAnswers.push(text);
    } else {
      fallbackMessages.push(text);
    }
  }
  const resultText =
    finalAnswers.length > 0
      ? finalAnswers.join("")
      : fallbackMessages.length > 0
        ? fallbackMessages.join("")
        : undefined;

  const observedHarnessVersion =
    typeof thread.cliVersion === "string" && thread.cliVersion.trim().length > 0
      ? thread.cliVersion.trim()
      : options.harnessVersion;
  const observedProvider =
    typeof thread.modelProvider === "string" &&
    thread.modelProvider.trim().length > 0
      ? thread.modelProvider.trim()
      : undefined;
  const observedModel =
    typeof thread.model === "string" && thread.model.trim().length > 0
      ? thread.model.trim()
      : undefined;
  const observedEffort =
    typeof thread.reasoningEffort === "string" &&
    thread.reasoningEffort.trim().length > 0
      ? thread.reasoningEffort.trim()
      : undefined;

  const observedTarget: ObservedTarget = {
    ...(observedHarnessVersion !== undefined
      ? { harnessVersion: observedHarnessVersion }
      : {}),
    ...(observedProvider !== undefined ? { provider: observedProvider } : {}),
    ...(observedModel !== undefined ? { model: observedModel } : {}),
    ...(observedEffort !== undefined ? { effort: observedEffort } : {}),
    nativeSessionId: thread.id,
  };

  if (matchedTurn.status === "completed") {
    return {
      status: "completed",
      observedTarget,
      ...(resultText !== undefined ? { resultText } : {}),
      nativeContextRecoverable: true,
      hasTranscriptGap: true,
    };
  }

  if (matchedTurn.status === "interrupted") {
    const error = mapCodexTurnError(
      matchedTurn.error,
      "Turn interrupted (recovered from Codex thread rollout).",
    );
    return {
      status: "interrupted",
      observedTarget,
      ...(resultText !== undefined ? { resultText } : {}),
      error: {
        code: "interrupted",
        message:
          error?.message ??
          "Turn interrupted (recovered from Codex thread rollout).",
      },
      nativeContextRecoverable: true,
      hasTranscriptGap: true,
    };
  }

  if (matchedTurn.status === "failed") {
    const error = mapCodexTurnError(
      matchedTurn.error,
      "Codex turn failed (recovered from thread rollout).",
    ) ?? {
      code: "harness_error",
      message: "Codex turn failed (recovered from thread rollout).",
    };
    return {
      status: "failed",
      observedTarget,
      ...(resultText !== undefined ? { resultText } : {}),
      error,
      nativeContextRecoverable: true,
      hasTranscriptGap: true,
    };
  }

  return undefined;
}
