import { createHash } from "node:crypto";

import type {
  CatalogModel,
  QuotaSnapshot,
  QuotaWindow,
  TokenUsage,
  TurnError,
  UsageCost,
} from "@star/protocol";
import { z } from "zod";

const CREDENTIAL_FIELD_KEYS_LOWER = new Set([
  "apikey",
  "token",
  "accesstoken",
  "refreshtoken",
  "password",
  "secret",
  "authorization",
  "x-api-key",
]);

const CATALOG_METADATA_BLOCK_KEYS = new Set(["settings", "headers", "body"]);

const TOOL_PAYLOAD_EVENT_DATA_KEYS = new Set(["input", "metadata", "content"]);

export const openCodeServerInfoSchema = z.looseObject({
  version: z.string().min(1),
  pid: z.number().int().positive(),
});

export const openCodePluginInfoSchema = z.looseObject({
  id: z.string().optional(),
  source: z.unknown().optional(),
  features: z.unknown().optional(),
  state: z.looseObject({
    status: z.string(),
    error: z.string().optional(),
  }),
});

export const openCodePluginListResponseSchema = z.object({
  data: z.array(openCodePluginInfoSchema),
});

export const openCodeProviderInfoSchema = z.looseObject({
  id: z.string().min(1),
  canonical: z.string().optional(),
  integrationID: z.string().optional(),
  name: z.string().optional(),
  activation: z.string().optional(),
});

export const openCodeProviderListResponseSchema = z.object({
  data: z.array(openCodeProviderInfoSchema),
});

export const openCodeModelCostTierSchema = z.looseObject({
  input: z.number(),
  output: z.number(),
  cache: z
    .looseObject({
      read: z.number().optional(),
      write: z.number().optional(),
    })
    .optional(),
});

export const openCodeModelInfoSchema = z.looseObject({
  id: z.string().min(1),
  modelID: z.string().min(1),
  providerID: z.string().min(1),
  name: z.string().optional(),
  type: z.string().optional(),
  enabled: z.boolean(),
  status: z.string().optional(),
  variants: z
    .array(
      z.looseObject({
        id: z.string().min(1),
      }),
    )
    .default([]),
  cost: z.array(openCodeModelCostTierSchema).default([]),
});

export const openCodeModelListResponseSchema = z.object({
  data: z.array(openCodeModelInfoSchema),
});

export const openCodeModelRefSchema = z.looseObject({
  providerID: z.string().min(1),
  id: z.string().min(1),
  variant: z.string().optional(),
});

export const openCodeSessionInfoSchema = z.looseObject({
  id: z.string().min(1),
  parentID: z.string().optional(),
  model: openCodeModelRefSchema.optional(),
  // Accept null and unrecognized strings so reconnect reconciliation fails
  // closed instead of crashing on upstream schema additions.
  outcome: z.string().nullable().optional(),
  location: z
    .looseObject({
      directory: z.string().optional(),
    })
    .optional(),
});

export const openCodeSessionResponseSchema = z.object({
  data: openCodeSessionInfoSchema,
});

export const openCodePromptResponseSchema = z.object({
  data: z.looseObject({
    id: z.string().min(1),
    sessionID: z.string().optional(),
  }),
});

export const openCodeInboxItemSchema = z.looseObject({
  id: z.string().min(1),
  type: z.string().optional(),
  payload: z.unknown().optional(),
});

export const openCodeInboxListResponseSchema = z.object({
  data: z.array(openCodeInboxItemSchema),
});

export const openCodeInterruptResponseSchema = z.looseObject({
  interrupted: z.boolean(),
});

export const openCodeJobInfoSchema = z.looseObject({
  kind: z.string(),
  id: z.string().min(1),
  sessionID: z.string().min(1),
  status: z.string(),
  childSessionID: z.string().optional(),
  shellID: z.string().optional(),
});

export const openCodeJobListResponseSchema = z.object({
  data: z.array(openCodeJobInfoSchema),
});

export const openCodeTokenUsageSchema = z.looseObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  reasoning: z.number().nonnegative().default(0),
  cache: z
    .looseObject({
      read: z.number().nonnegative().default(0),
      write: z.number().nonnegative().default(0),
    })
    .default({ read: 0, write: 0 }),
});

export const openCodeStructuredErrorSchema = z.looseObject({
  type: z.string().optional(),
  message: z.string(),
  status: z.number().int().optional(),
  retryAfterMs: z.number().nonnegative().optional(),
});

export const openCodeUsageMeterSchema = z.looseObject({
  percent: z.number(),
  limited: z.boolean().optional(),
  resetsAt: z.number().optional(),
});

export const openCodeUsageLimitsDataSchema = z.looseObject({
  workspace: z.unknown().optional(),
  go: z
    .looseObject({
      rolling: openCodeUsageMeterSchema.optional(),
      weekly: openCodeUsageMeterSchema.optional(),
      monthly: openCodeUsageMeterSchema.optional(),
    })
    .nullable()
    .optional(),
  budgets: z.array(z.unknown()).optional(),
});

export const openCodeUsageLimitsResponseSchema = z.object({
  data: openCodeUsageLimitsDataSchema.nullable(),
});

export const openCodeToolStateSchema = z.looseObject({
  status: z.string(),
  input: z.unknown().optional(),
  content: z.array(z.unknown()).optional(),
  error: openCodeStructuredErrorSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  data: z.unknown().optional(),
});

export const openCodeAssistantMessageSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("assistant"),
  model: openCodeModelRefSchema.optional(),
  content: z
    .array(
      z.looseObject({
        type: z.string(),
        text: z.string().optional(),
        id: z.string().optional(),
        name: z.string().optional(),
        executed: z.boolean().optional(),
        state: openCodeToolStateSchema.optional(),
        input: z.unknown().optional(),
        status: z.string().optional(),
        output: z.unknown().optional(),
      }),
    )
    .default([]),
  finish: z.string().optional(),
  cost: z.number().nonnegative().optional(),
  tokens: openCodeTokenUsageSchema.optional(),
  error: openCodeStructuredErrorSchema.optional(),
});

export const openCodeMessageListResponseSchema = z.object({
  data: z.array(
    z.looseObject({
      id: z.string().min(1),
      type: z.string(),
    }),
  ),
});

export type OpenCodeModelRef = {
  readonly providerID: string;
  readonly id: string;
};

export type OpenCodeCatalogLookupEntry = {
  readonly qualifiedModel: string;
  readonly providerID: string;
  readonly id: string;
  readonly modelID: string;
  readonly enabled: boolean;
  readonly supportedVariants: readonly string[];
  readonly hasCostTable: boolean;
};

/**
 * Parses `opencode --version` output and enforces major version `2` required
 * by the OpenCode V2 `/api/*` contract.
 */
export function assertOpenCodeV2CompatibleVersion(rawOutput: string): {
  readonly version: string;
  readonly major: number;
} {
  const firstLine = rawOutput.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  const match = /^(?:opencode\s+)?v?((\d+)\.\d+\.\d+(?:[-+][^\s]+)?)$/iu.exec(
    firstLine,
  );
  if (match === null || match[1] === undefined || match[2] === undefined) {
    throw new Error(`Unable to parse OpenCode version from '${firstLine}'.`);
  }
  const major = Number.parseInt(match[2], 10);
  if (major !== 2) {
    throw new Error(
      `Unsupported OpenCode version '${match[1]}' (major ${String(major)}); Star requires OpenCode V2 (2.x).`,
    );
  }
  return {
    version: match[1],
    major,
  };
}

/**
 * Splits a qualified OpenCode model string (`<providerID>/<id>`) at the first
 * slash only, preserving case sensitivity and any nested slashes in `id`.
 */
export function parseOpenCodeModelRef(
  qualifiedModel: string,
): OpenCodeModelRef | undefined {
  const firstSlash = qualifiedModel.indexOf("/");
  if (firstSlash <= 0 || firstSlash >= qualifiedModel.length - 1) {
    return undefined;
  }
  return {
    providerID: qualifiedModel.slice(0, firstSlash),
    id: qualifiedModel.slice(firstSlash + 1),
  };
}

export function formatOpenCodeModelRef(providerID: string, id: string): string {
  return `${providerID}/${id}`;
}

/**
 * Strips credential secret fields (`apiKey`, `authorization`, `token`, `secret`,
 * `password`, `x-api-key`) from tool input/output payloads while preserving
 * legitimate `settings`, `headers`, and `body` parameters.
 */
export function sanitizeOpenCodeToolPayload(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOpenCodeToolPayload(item));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (CREDENTIAL_FIELD_KEYS_LOWER.has(key.toLowerCase())) {
      continue;
    }
    out[key] = sanitizeOpenCodeToolPayload(entry);
  }
  return out;
}

function sanitizeEventDataForTool(data: unknown): unknown {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return sanitizeOpenCodeRawEvent(data);
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(data)) {
    if (CREDENTIAL_FIELD_KEYS_LOWER.has(key.toLowerCase())) {
      continue;
    }
    if (TOOL_PAYLOAD_EVENT_DATA_KEYS.has(key)) {
      out[key] = sanitizeOpenCodeToolPayload(entry);
    } else if (CATALOG_METADATA_BLOCK_KEYS.has(key)) {
      continue;
    } else {
      out[key] = sanitizeOpenCodeRawEvent(entry);
    }
  }
  return out;
}

/**
 * Strips provider/model credentials, auth headers, settings, and opaque bodies
 * from catalog/provider metadata and raw SSE events while preserving tool
 * `input`/`metadata`/`content` arguments apart from credential fields.
 */
export function sanitizeOpenCodeRawEvent(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeOpenCodeRawEvent(item));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const isToolEvent =
    "type" in value &&
    typeof value.type === "string" &&
    value.type.startsWith("session.tool.");
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (
      CREDENTIAL_FIELD_KEYS_LOWER.has(key.toLowerCase()) ||
      CATALOG_METADATA_BLOCK_KEYS.has(key)
    ) {
      continue;
    }
    if (isToolEvent && key === "data") {
      out[key] = sanitizeEventDataForTool(entry);
    } else {
      out[key] = sanitizeOpenCodeRawEvent(entry);
    }
  }
  return out;
}

/**
 * Maps `/api/model` entries (supplemented with `/api/provider`) into `star`
 * catalog models. Visibility follows each workspace model's `enabled` flag
 * without rejecting `activation: "auto"` or providers without `/api/integration`.
 */
export function mapOpenCodeModelsToCatalog(options: {
  readonly observedAt: string;
  readonly models: readonly z.output<typeof openCodeModelInfoSchema>[];
  readonly providers?: readonly z.output<typeof openCodeProviderInfoSchema>[];
}): {
  readonly models: readonly CatalogModel[];
  readonly lookup: ReadonlyMap<string, OpenCodeCatalogLookupEntry>;
} {
  const catalogModels: CatalogModel[] = [];
  const lookup = new Map<string, OpenCodeCatalogLookupEntry>();
  const seen = new Set<string>();

  for (const modelInfo of options.models) {
    if (modelInfo.type !== undefined && modelInfo.type !== "chat") {
      continue;
    }
    const qualifiedModel = formatOpenCodeModelRef(
      modelInfo.providerID,
      modelInfo.id,
    );
    if (seen.has(qualifiedModel)) {
      continue;
    }
    seen.add(qualifiedModel);

    const supportedVariants: string[] = [];
    for (const variant of modelInfo.variants) {
      if (!supportedVariants.includes(variant.id)) {
        supportedVariants.push(variant.id);
      }
    }

    const displayName =
      modelInfo.name !== undefined && modelInfo.name.trim().length > 0
        ? modelInfo.name
        : qualifiedModel;

    catalogModels.push({
      harness: "opencode",
      model: qualifiedModel,
      provider: modelInfo.providerID,
      displayName,
      supportedEfforts: supportedVariants,
      enabled: modelInfo.enabled,
      observedAt: options.observedAt,
    });

    lookup.set(qualifiedModel, {
      qualifiedModel,
      providerID: modelInfo.providerID,
      id: modelInfo.id,
      modelID: modelInfo.modelID,
      enabled: modelInfo.enabled,
      supportedVariants,
      hasCostTable: modelInfo.cost.length > 0,
    });
  }

  return {
    models: catalogModels,
    lookup,
  };
}

function clampPercent(raw: number): number {
  if (!Number.isFinite(raw)) {
    return 0;
  }
  return Math.max(0, Math.min(100, raw));
}

/**
 * Extracts `data.go` (`rolling`, `weekly`, `monthly`) from OpenCode's local
 * `/api/experimental/usage/limits` into `opencode-go`-scoped windows, leaving
 * all other providers unpopulated.
 */
export function parseOpenCodeUsageLimits(
  rawData: z.output<typeof openCodeUsageLimitsDataSchema> | null | undefined,
  observedAt: string,
): Omit<QuotaSnapshot, "snapshotId" | "nodeId"> {
  const windows: QuotaWindow[] = [];
  const go = rawData?.go;
  if (go !== undefined && go !== null) {
    const entries: readonly (readonly [
      "rolling" | "weekly" | "monthly",
      z.output<typeof openCodeUsageMeterSchema> | undefined,
    ])[] = [
      ["rolling", go.rolling],
      ["weekly", go.weekly],
      ["monthly", go.monthly],
    ];
    for (const [windowKey, meter] of entries) {
      if (meter === undefined) {
        continue;
      }
      const resetsAt =
        typeof meter.resetsAt === "number" && Number.isFinite(meter.resetsAt)
          ? new Date(meter.resetsAt).toISOString()
          : undefined;
      windows.push({
        scope: "provider",
        provider: "opencode-go",
        windowKey,
        usedPercent: clampPercent(meter.percent),
        remainingPercent: clampPercent(100 - meter.percent),
        ...(meter.limited !== undefined ? { limited: meter.limited } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        nativeFields: {
          percent: meter.percent,
          ...(meter.limited !== undefined ? { limited: meter.limited } : {}),
          ...(meter.resetsAt !== undefined ? { resetsAt: meter.resetsAt } : {}),
        },
      });
    }
  }

  return {
    harness: "opencode",
    observedAt,
    windows,
  };
}

/**
 * Normalizes OpenCode's partitioned `TokenUsage.Info` (where cached and
 * reasoning counts are already subtracted from `input` and `output`) into Star's
 * 5-dimensional token ledger plus exact `totalTokens`.
 */
export function mapOpenCodeStepTokens(
  raw: z.output<typeof openCodeTokenUsageSchema>,
): TokenUsage {
  const inputTokens = Math.max(0, Math.trunc(raw.input));
  const cachedInputTokens = Math.max(0, Math.trunc(raw.cache.read));
  const cacheWriteInputTokens = Math.max(0, Math.trunc(raw.cache.write));
  const outputTokens = Math.max(0, Math.trunc(raw.output));
  const reasoningOutputTokens = Math.max(0, Math.trunc(raw.reasoning));
  const totalTokens =
    inputTokens +
    cachedInputTokens +
    cacheWriteInputTokens +
    outputTokens +
    reasoningOutputTokens;

  return {
    inputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

/**
 * Classifies OpenCode step cost without mislabeling zero or pricing-table
 * estimates as provider-billed actuals.
 */
export function classifyOpenCodeStepCost(options: {
  readonly cost: number | undefined;
  readonly modelHasCostTable: boolean;
}): UsageCost | undefined {
  if (
    options.cost === undefined ||
    !Number.isFinite(options.cost) ||
    options.cost < 0
  ) {
    return undefined;
  }
  const source =
    options.cost > 0 && options.modelHasCostTable
      ? ("harness_reported_estimate" as const)
      : ("harness_reported_unknown" as const);
  return {
    rawAmount: options.cost,
    currency: "USD",
    source,
  };
}

export function classifyOpenCodeStructuredError(
  error:
    | z.output<typeof openCodeStructuredErrorSchema>
    | {
        readonly message: string;
        readonly type?: string | undefined;
        readonly status?: number | undefined;
        readonly retryAfterMs?: number | undefined;
      },
): {
  readonly code: TurnError["code"];
  readonly message: string;
  readonly isRateLimit: boolean;
  readonly retryAfterMs?: number | undefined;
} {
  const status = error.status;
  const lowered = `${error.type ?? ""} ${error.message}`.toLowerCase();
  if (
    status === 429 ||
    lowered.includes("rate limit") ||
    lowered.includes("too many requests")
  ) {
    return {
      code: "rate_limited",
      message: error.message,
      isRateLimit: true,
      ...(error.retryAfterMs !== undefined
        ? { retryAfterMs: error.retryAfterMs }
        : {}),
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    lowered.includes("auth") ||
    lowered.includes("unauthorized")
  ) {
    return {
      code: "auth_failed",
      message: error.message,
      isRateLimit: false,
    };
  }
  return {
    code: "harness_error",
    message: error.message,
    isRateLimit: false,
  };
}

export type ExtractedOpenCodeToolAttachment = {
  readonly delivery: "external_reference";
  readonly mediaType: string;
  readonly originalName?: string | undefined;
  readonly externalUri: string;
};

export function extractOpenCodeToolContent(content: readonly unknown[]): {
  readonly outputText: string;
  readonly attachments: readonly ExtractedOpenCodeToolAttachment[];
  readonly attachment?: ExtractedOpenCodeToolAttachment | undefined;
} {
  const texts: string[] = [];
  const attachments: ExtractedOpenCodeToolAttachment[] = [];

  for (const item of content) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly uri?: unknown;
      readonly mime?: unknown;
      readonly name?: unknown;
    };
    if (rec.type === "text" && typeof rec.text === "string") {
      texts.push(rec.text);
    } else if (rec.type === "file" && typeof rec.uri === "string") {
      attachments.push({
        delivery: "external_reference",
        mediaType:
          typeof rec.mime === "string" && rec.mime.length > 0
            ? rec.mime
            : "application/octet-stream",
        ...(typeof rec.name === "string" && rec.name.length > 0
          ? { originalName: rec.name }
          : {}),
        externalUri: rec.uri,
      });
    }
  }

  return {
    outputText: texts.join("\n"),
    attachments,
    ...(attachments[0] !== undefined ? { attachment: attachments[0] } : {}),
  };
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
