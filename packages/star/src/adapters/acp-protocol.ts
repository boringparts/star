import type {
  CatalogModel,
  ExecutionTarget,
  ObservedTarget,
  QuotaSnapshot,
  QuotaWindow,
  TokenUsage,
  ToolCallStatus,
  TranscriptCompleteness,
} from "@star/protocol";
import { z } from "zod";

import type { HarnessStreamEvent } from "./types.ts";

export const ACP_PROTOCOL_VERSION = 1;

/**
 * Known non-cancellation ACP `session/prompt` stop reasons that represent a
 * completed turn. Missing or unrecognized values are treated as failures so
 * unknown upstream terminal states are never silently reported as success.
 */
export const KNOWN_ACP_COMPLETED_STOP_REASONS: ReadonlySet<string> = new Set([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "stop_sequence",
]);

export type AcpHarnessFlavor = "agy" | "mcode";

export type AcpSelectOption = {
  readonly value: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly _meta?: Record<string, unknown> | undefined;
};

export type AcpConfigOption = {
  readonly id: string;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: string | undefined;
  readonly type: string;
  readonly currentValue?: string | undefined;
  readonly options?: readonly AcpSelectOption[] | undefined;
  readonly _meta?: Record<string, unknown> | undefined;
};

const acpSelectOptionSchema: z.ZodType<AcpSelectOption> = z.looseObject({
  value: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const acpConfigOptionSchema: z.ZodType<AcpConfigOption> = z.looseObject({
  id: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
  category: z.string().optional(),
  type: z.string(),
  currentValue: z.string().optional(),
  options: z.array(acpSelectOptionSchema).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const acpCapabilitiesRawSchema = z.looseObject({
  loadSession: z.boolean().optional(),
  load_session: z.boolean().optional(),
  sessionCapabilities: z.record(z.string(), z.unknown()).optional(),
  session_capabilities: z.record(z.string(), z.unknown()).optional(),
  promptCapabilities: z.record(z.string(), z.unknown()).optional(),
  mcpCapabilities: z.record(z.string(), z.unknown()).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

const acpInitializeResultSchema = z.looseObject({
  protocolVersion: z.number().int(),
  agentCapabilities: acpCapabilitiesRawSchema.optional(),
  agentInfo: z
    .looseObject({
      name: z.string().optional(),
      title: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
  authMethods: z.array(z.looseObject({ id: z.string() })).optional(),
});

export const acpSessionCreateOrLoadResultSchema = z.looseObject({
  sessionId: z.string().min(1).optional(),
  configOptions: z.array(acpConfigOptionSchema).optional(),
  models: z.record(z.string(), z.unknown()).optional(),
  modes: z.record(z.string(), z.unknown()).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export const acpSetConfigOptionResultSchema = z.looseObject({
  configOptions: z.array(acpConfigOptionSchema).default([]),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

export type AcpInitializeInfo = {
  readonly protocolVersion: number;
  readonly agentName?: string | undefined;
  readonly harnessVersion?: string | undefined;
  readonly capabilities: {
    readonly supportsResume: boolean;
    readonly supportsClose: boolean;
    readonly supportsLoadSession: boolean;
    readonly supportsList: boolean;
    readonly supportsFork: boolean;
    readonly perSessionEnvIdentity?: boolean | undefined;
  };
  readonly raw: Record<string, unknown>;
};

export type AcpToolCallState = {
  toolCallId: string;
  toolName: string;
  nativeType?: string | undefined;
  parentToolCallId?: string | undefined;
  status: ToolCallStatus;
  completeness?: TranscriptCompleteness | undefined;
  rawInput?: unknown;
  rawOutput?: unknown;
  outputText?: string | undefined;
  startedEmitted: boolean;
  settled: boolean;
};

export type AcpContextWindowUpdate = {
  readonly usedTokens: number;
  readonly contextWindow?: number | undefined;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseSemverString(
  rawOutput: string,
  commandPrefix: string,
): {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
} {
  const firstLine = rawOutput.trim().split(/\r?\n/u)[0]?.trim() ?? "";
  const pattern = new RegExp(
    `^(?:${commandPrefix}\\s+)?v?((\\d+)\\.(\\d+)\\.(\\d+)(?:[-+][^\\s]+)?)$`,
    "iu",
  );
  const match = pattern.exec(firstLine);
  if (
    match === null ||
    match[1] === undefined ||
    match[2] === undefined ||
    match[3] === undefined ||
    match[4] === undefined
  ) {
    throw new Error(
      `Unable to parse ${commandPrefix} version from '${firstLine}'.`,
    );
  }
  return {
    version: match[1],
    major: Number.parseInt(match[2], 10),
    minor: Number.parseInt(match[3], 10),
    patch: Number.parseInt(match[4], 10),
  };
}

/** Parses `agy --version` and verifies ACP compatibility (`>= 1.5.0`, major `1`). */
export function assertAgyCompatibleVersion(rawOutput: string): {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
} {
  const parsed = parseSemverString(rawOutput, "agy");
  if (parsed.major !== 1 || parsed.minor < 5) {
    throw new Error(
      `Unsupported agy version '${parsed.version}'; Star requires agy >= 1.5.0 (major 1).`,
    );
  }
  return parsed;
}

/** Parses `mcode --version` and verifies ACP compatibility (`>= 0.8.0`). */
export function assertMcodeCompatibleVersion(rawOutput: string): {
  readonly version: string;
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
} {
  const parsed = parseSemverString(rawOutput, "mcode");
  if (parsed.major === 0 && parsed.minor < 8) {
    throw new Error(
      `Unsupported mcode version '${parsed.version}'; Star requires mcode >= 0.8.0.`,
    );
  }
  return parsed;
}

/** Validates ACP `initialize` handshake result and normalizes session capabilities. */
export function parseAcpInitializeResult(raw: unknown): AcpInitializeInfo {
  const parsed = acpInitializeResultSchema.parse(raw);
  if (parsed.protocolVersion !== ACP_PROTOCOL_VERSION) {
    throw new Error(
      `Unsupported ACP protocolVersion ${String(parsed.protocolVersion)}; expected ${String(ACP_PROTOCOL_VERSION)}.`,
    );
  }
  const caps = parsed.agentCapabilities;
  const sessionCaps =
    caps?.sessionCapabilities ?? caps?.session_capabilities ?? undefined;

  return {
    protocolVersion: parsed.protocolVersion,
    ...(parsed.agentInfo?.name !== undefined
      ? { agentName: parsed.agentInfo.name }
      : {}),
    ...(parsed.agentInfo?.version !== undefined
      ? { harnessVersion: parsed.agentInfo.version }
      : {}),
    capabilities: {
      supportsResume: sessionCaps !== undefined && "resume" in sessionCaps,
      supportsClose: sessionCaps !== undefined && "close" in sessionCaps,
      supportsLoadSession:
        caps?.loadSession === true ||
        caps?.load_session === true ||
        (sessionCaps !== undefined && "load" in sessionCaps),
      supportsList: sessionCaps !== undefined && "list" in sessionCaps,
      supportsFork: sessionCaps !== undefined && "fork" in sessionCaps,
      ...(caps?._meta?.starPerSessionEnvIdentity === true
        ? { perSessionEnvIdentity: true }
        : {}),
    },
    raw: parsed,
  };
}

export function findAcpConfigOption(
  configOptions: readonly AcpConfigOption[] | undefined,
  kind: "model" | "effort" | "permission",
): AcpConfigOption | undefined {
  if (configOptions === undefined || configOptions.length === 0) {
    return undefined;
  }
  if (kind === "model") {
    return configOptions.find(
      (opt) => opt.category === "model" || opt.id === "model",
    );
  }
  if (kind === "effort") {
    return configOptions.find(
      (opt) =>
        opt.category === "thought_level" ||
        opt.id === "thought_level" ||
        opt.id === "thinkingEffort",
    );
  }
  return configOptions.find(
    (opt) =>
      opt.category === "_permission" ||
      opt.id === "permissionMode" ||
      opt.category === "mode" ||
      opt.id === "mode",
  );
}

type McodeModelMeta = {
  readonly providerId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly providerName?: string | undefined;
  readonly variant?: string | undefined;
  readonly effortOptions: readonly string[];
  readonly defaultEffort?: string | undefined;
};

function readMcodeModelMeta(opt: AcpSelectOption): McodeModelMeta | undefined {
  const rawMeta = opt._meta?.["minimax-code/model"];
  if (!isPlainRecord(rawMeta)) {
    return undefined;
  }
  const thinkingRaw = isPlainRecord(rawMeta.thinking)
    ? rawMeta.thinking
    : undefined;
  const effortOptions = Array.isArray(thinkingRaw?.effortOptions)
    ? thinkingRaw.effortOptions
        .filter(
          (e): e is string => typeof e === "string" && e.trim().length > 0,
        )
        .map((e) => e.trim())
    : [];
  const defaultEffortRaw = nonEmptyTrimmed(thinkingRaw?.defaultEffort);
  const defaultEffort =
    defaultEffortRaw !== undefined && effortOptions.includes(defaultEffortRaw)
      ? defaultEffortRaw
      : undefined;

  return {
    providerId: nonEmptyTrimmed(rawMeta.providerId),
    modelId: nonEmptyTrimmed(rawMeta.modelId),
    providerName: nonEmptyTrimmed(rawMeta.providerName),
    variant: nonEmptyTrimmed(rawMeta.variant),
    effortOptions,
    defaultEffort,
  };
}

/**
 * Dynamically extracts the harness model catalog from ACP `configOptions`.
 * When `perModelConfigs` is provided (e.g. after switching `model` in `agy`
 * `session/set_config_option`), each model receives its exact per-model efforts.
 */
export function extractAcpCatalogFromConfigOptions(
  harness: string,
  configOptions: readonly AcpConfigOption[],
  perModelConfigs?: ReadonlyMap<string, readonly AcpConfigOption[]>,
  observedAt = new Date().toISOString(),
): CatalogModel[] {
  const modelOption = findAcpConfigOption(configOptions, "model");
  if (modelOption === undefined || modelOption.options === undefined) {
    return [];
  }

  const activeEffortOption = findAcpConfigOption(configOptions, "effort");
  const models: CatalogModel[] = [];

  for (const opt of modelOption.options) {
    const modelId = opt.value.trim();
    if (modelId.length === 0) {
      continue;
    }

    const mcodeMeta = readMcodeModelMeta(opt);
    const scannedConfig = perModelConfigs?.get(modelId);
    let supportedEfforts: string[] = [];
    let defaultEffort: string | undefined;
    let provider: string | undefined;

    if (mcodeMeta !== undefined) {
      provider = mcodeMeta.providerId ?? mcodeMeta.providerName;
      supportedEfforts = [...mcodeMeta.effortOptions];
      defaultEffort = mcodeMeta.defaultEffort;
    } else if (scannedConfig !== undefined) {
      const scannedEffortOpt = findAcpConfigOption(scannedConfig, "effort");
      if (scannedEffortOpt?.options !== undefined) {
        supportedEfforts = scannedEffortOpt.options
          .map((item) => item.value.trim())
          .filter((value) => value.length > 0);
        const cur = nonEmptyTrimmed(scannedEffortOpt.currentValue);
        if (cur !== undefined && supportedEfforts.includes(cur)) {
          defaultEffort = cur;
        }
      }
    } else if (
      modelId === modelOption.currentValue &&
      activeEffortOption?.options !== undefined
    ) {
      supportedEfforts = activeEffortOption.options
        .map((item) => item.value.trim())
        .filter((value) => value.length > 0);
      const cur = nonEmptyTrimmed(activeEffortOption.currentValue);
      if (cur !== undefined && supportedEfforts.includes(cur)) {
        defaultEffort = cur;
      }
    }

    const displayName = nonEmptyTrimmed(opt.name);
    models.push({
      harness,
      model: modelId,
      ...(provider !== undefined ? { provider } : {}),
      ...(displayName !== undefined ? { displayName } : {}),
      supportedEfforts,
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
      enabled: true,
      observedAt,
    });
  }

  return models;
}

export type AcpConfigSetStep = {
  readonly configId: string;
  readonly value: string;
};

export type AcpConfigPlanResult =
  | {
      readonly ok: true;
      readonly steps: readonly AcpConfigSetStep[];
      readonly modelAlreadySelected: boolean;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

/**
 * Plans pre-prompt `session/set_config_option` calls against the live session's
 * advertised `configOptions`, strictly validating explicit model & effort choices.
 */
export function resolveAcpConfigPlan(options: {
  readonly target: ExecutionTarget;
  readonly configOptions: readonly AcpConfigOption[];
  readonly desiredPermissionMode?: string | undefined;
}): AcpConfigPlanResult {
  const steps: AcpConfigSetStep[] = [];
  const { target, configOptions, desiredPermissionMode } = options;

  const permOption = findAcpConfigOption(configOptions, "permission");
  if (
    desiredPermissionMode !== undefined &&
    permOption !== undefined &&
    permOption.options?.some((o) => o.value === desiredPermissionMode) &&
    permOption.currentValue !== desiredPermissionMode
  ) {
    steps.push({ configId: permOption.id, value: desiredPermissionMode });
  }

  const modelOption = findAcpConfigOption(configOptions, "model");
  if (modelOption !== undefined && modelOption.options !== undefined) {
    const matchedModel = modelOption.options.find(
      (opt) => opt.value === target.model,
    );
    if (matchedModel === undefined) {
      return {
        ok: false,
        message: `Model '${target.model}' is not offered by harness '${target.harness}'.`,
      };
    }

    const modelAlreadySelected = modelOption.currentValue === target.model;
    if (!modelAlreadySelected) {
      steps.push({ configId: modelOption.id, value: target.model });
    }

    // If model metadata already enumerates efforts (e.g. mcode), reject upfront before mutating session config.
    const mcodeMeta = readMcodeModelMeta(matchedModel);
    if (target.effort !== undefined && mcodeMeta !== undefined) {
      if (!mcodeMeta.effortOptions.includes(target.effort)) {
        return {
          ok: false,
          message: `Thinking effort '${target.effort}' is not supported by model '${target.model}' (supported: ${mcodeMeta.effortOptions.join(", ") || "none"}).`,
        };
      }
    } else if (target.effort !== undefined && modelAlreadySelected) {
      const effortOption = findAcpConfigOption(configOptions, "effort");
      const allowed =
        effortOption?.options?.map((opt) => opt.value.trim()) ?? [];
      if (effortOption === undefined || !allowed.includes(target.effort)) {
        return {
          ok: false,
          message: `Thinking effort '${target.effort}' is not supported by model '${target.model}' (supported: ${allowed.join(", ") || "none"}).`,
        };
      }
    }

    return { ok: true, steps, modelAlreadySelected };
  }

  // Fallback when server omits `model` configOption altogether: reject explicit effort since none is advertised.
  if (target.effort !== undefined) {
    return {
      ok: false,
      message: `Thinking effort '${target.effort}' is not supported when harness offers no effort configuration.`,
    };
  }

  return { ok: true, steps, modelAlreadySelected: true };
}

/** Validates and selects explicit effort against updated post-model `configOptions`. */
export function resolveAcpEffortStep(options: {
  readonly requestedEffort: string | undefined;
  readonly modelName: string;
  readonly configOptions: readonly AcpConfigOption[];
}):
  | { readonly ok: true; readonly step?: AcpConfigSetStep | undefined }
  | { readonly ok: false; readonly message: string } {
  const { requestedEffort, modelName, configOptions } = options;
  if (requestedEffort === undefined) {
    return { ok: true };
  }
  const effortOption = findAcpConfigOption(configOptions, "effort");
  const allowed =
    effortOption?.options
      ?.map((opt) => opt.value.trim())
      .filter((v) => v.length > 0) ?? [];
  if (effortOption === undefined || !allowed.includes(requestedEffort)) {
    return {
      ok: false,
      message: `Thinking effort '${requestedEffort}' is not supported by model '${modelName}' (supported: ${allowed.join(", ") || "none"}).`,
    };
  }
  if (effortOption.currentValue === requestedEffort) {
    return { ok: true };
  }
  return {
    ok: true,
    step: { configId: effortOption.id, value: requestedEffort },
  };
}

/** Returns true if an ACP `session/update` item represents historical replay rather than new turn output. */
export function isAcpReplayUpdate(update: unknown): boolean {
  if (!isPlainRecord(update)) {
    return false;
  }
  if (update.isReplay === true) {
    return true;
  }
  const meta = isPlainRecord(update._meta) ? update._meta : undefined;
  if (meta?.isReplay === true || meta?.replay === true) {
    return true;
  }
  return false;
}

/** Extracts parent tool call ID from generic ACP `_meta` or MiniMax PTC child metadata. */
export function extractAcpToolCallParentId(
  update: Record<string, unknown>,
): string | undefined {
  const direct = nonEmptyTrimmed(update.parentToolCallId);
  if (direct !== undefined) {
    return direct;
  }
  const meta = isPlainRecord(update._meta) ? update._meta : undefined;
  const metaDirect =
    nonEmptyTrimmed(meta?.parentToolCallId) ??
    (isPlainRecord(meta?.claudeCode)
      ? nonEmptyTrimmed(meta.claudeCode.parentToolCallId)
      : undefined);
  if (metaDirect !== undefined) {
    return metaDirect;
  }
  const rawOutput = isPlainRecord(update.rawOutput)
    ? update.rawOutput
    : undefined;
  const details = isPlainRecord(rawOutput?.details)
    ? rawOutput.details
    : undefined;
  const ptcChild = isPlainRecord(details?.ptc_child)
    ? details.ptc_child
    : undefined;
  const ptcRecord = isPlainRecord(ptcChild?.record)
    ? ptcChild.record
    : undefined;
  return nonEmptyTrimmed(ptcRecord?.parent_tool_call_id);
}

function extractPtcChildLinks(
  update: Record<string, unknown>,
  parentToolCallId: string,
): readonly string[] {
  const rawOutput = isPlainRecord(update.rawOutput)
    ? update.rawOutput
    : undefined;
  const details = isPlainRecord(rawOutput?.details)
    ? rawOutput.details
    : undefined;
  const ptc = isPlainRecord(details?.ptc) ? details.ptc : undefined;
  const children = Array.isArray(ptc?.child_calls) ? ptc.child_calls : [];
  const childIds: string[] = [];
  for (const child of children) {
    if (!isPlainRecord(child)) {
      continue;
    }
    const cid = nonEmptyTrimmed(child.child_tool_call_id);
    const pid = nonEmptyTrimmed(child.parent_tool_call_id);
    if (cid !== undefined && (pid === undefined || pid === parentToolCallId)) {
      childIds.push(cid);
    }
  }
  return childIds;
}

function mapAcpToolStatus(
  rawStatus: unknown,
  isUpdateNotification: boolean,
  previousStatus?: ToolCallStatus,
): ToolCallStatus {
  if (rawStatus === "completed") {
    return "completed";
  }
  if (
    rawStatus === "failed" ||
    rawStatus === "error" ||
    rawStatus === "cancelled" ||
    rawStatus === "declined"
  ) {
    return "failed";
  }
  if (rawStatus === "interrupted") {
    return "interrupted";
  }
  if (
    rawStatus === "in_progress" ||
    rawStatus === "inProgress" ||
    rawStatus === "running"
  ) {
    return "in_progress";
  }
  if (rawStatus === "pending") {
    return isUpdateNotification ? (previousStatus ?? "started") : "started";
  }
  return isUpdateNotification ? (previousStatus ?? "in_progress") : "started";
}

function extractAcpDiffText(part: Record<string, unknown>): string | undefined {
  if (typeof part.diff === "string" && part.diff.length > 0) {
    return part.diff;
  }
  const diffPath = nonEmptyTrimmed(part.path);
  const oldText =
    typeof part.oldText === "string"
      ? part.oldText
      : typeof part.old_text === "string"
        ? part.old_text
        : undefined;
  const newText =
    typeof part.newText === "string"
      ? part.newText
      : typeof part.new_text === "string"
        ? part.new_text
        : undefined;
  if (
    diffPath === undefined &&
    oldText === undefined &&
    newText === undefined
  ) {
    return undefined;
  }
  const lines: string[] = [];
  if (diffPath !== undefined) {
    lines.push(`--- ${diffPath}`, `+++ ${diffPath}`);
  }
  if (oldText !== undefined) {
    lines.push(`- ${oldText}`);
  }
  if (newText !== undefined) {
    lines.push(`+ ${newText}`);
  }
  return lines.join("\n");
}

function extractAcpTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (isPlainRecord(content)) {
    if (typeof content.text === "string") {
      return content.text;
    }
    if (
      content.type === "diff" ||
      content.newText !== undefined ||
      content.new_text !== undefined ||
      typeof content.diff === "string"
    ) {
      return extractAcpDiffText(content) ?? "";
    }
    if (content.content !== undefined) {
      return extractAcpTextContent(content.content);
    }
    if (
      content.type === "terminal" &&
      typeof content.terminalId === "string" &&
      content.terminalId.length > 0
    ) {
      return `[terminal:${content.terminalId}]`;
    }
    return "";
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => extractAcpTextContent(part))
      .filter((text) => text.length > 0)
      .join("\n");
  }
  return "";
}

function extractAcpLocationsText(locations: unknown): string | undefined {
  if (!Array.isArray(locations) || locations.length === 0) {
    return undefined;
  }
  const lines: string[] = [];
  for (const loc of locations) {
    if (!isPlainRecord(loc)) {
      continue;
    }
    const filePath = nonEmptyTrimmed(loc.path);
    if (filePath === undefined) {
      continue;
    }
    const lineNum =
      typeof loc.line === "number" && Number.isInteger(loc.line)
        ? `:${String(loc.line)}`
        : "";
    lines.push(`${filePath}${lineNum}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Extracts readable output text from ACP `rawOutput`, falling back to standard
 * top-level `update.content` (including `content`/`diff` blocks) and `locations`.
 */
export function extractToolOutputText(
  rawOutput: unknown,
  updateContent?: unknown,
  updateLocations?: unknown,
): string | undefined {
  if (typeof rawOutput === "string") {
    if (rawOutput.length > 0) {
      return rawOutput;
    }
  } else if (isPlainRecord(rawOutput)) {
    const contentText = extractAcpTextContent(rawOutput.content);
    if (contentText.length > 0) {
      return contentText;
    }
    if (typeof rawOutput.text === "string" && rawOutput.text.length > 0) {
      return rawOutput.text;
    }
    if (typeof rawOutput.output === "string" && rawOutput.output.length > 0) {
      return rawOutput.output;
    }
  }
  const topContentText = extractAcpTextContent(updateContent);
  if (topContentText.length > 0) {
    return topContentText;
  }
  return extractAcpLocationsText(updateLocations);
}

function toJsonPayloadRecord(
  value: unknown,
  fallbackKey: string,
): Record<string, unknown> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (isPlainRecord(value)) {
    return value;
  }
  return { [fallbackKey]: value };
}

function extractExtraFields(
  update: Record<string, unknown>,
  excludedKeys: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(update)) {
    if (!excludedKeys.has(key) && value !== undefined) {
      extra[key] = value;
    }
  }
  return Object.keys(extra).length > 0 ? extra : undefined;
}

type ExtractedAcpAttachment = {
  readonly delivery: "inline_bytes" | "external_reference";
  readonly mediaType?: string | undefined;
  readonly originalName?: string | undefined;
  readonly bytesBase64?: string | undefined;
  readonly externalUri?: string | undefined;
};

function basenameFromUri(uri: string | undefined): string | undefined {
  if (uri === undefined || uri.length === 0) {
    return undefined;
  }
  const clean = uri.split(/[?#]/u)[0] ?? "";
  const tail = clean.split("/").pop();
  return tail !== undefined && tail.length > 0 ? tail : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

function extractAcpOmittedBytes(
  update: Record<string, unknown>,
): number | undefined {
  const direct = readPositiveInt(update.omittedBytes);
  if (direct !== undefined) {
    return direct;
  }
  if (isPlainRecord(update._meta)) {
    return readPositiveInt(update._meta.omittedBytes);
  }
  return undefined;
}

function extractAcpAttachmentFromBlock(
  block: unknown,
): ExtractedAcpAttachment | undefined {
  if (!isPlainRecord(block)) {
    return undefined;
  }
  if (block.type === "content" && block.content !== undefined) {
    return extractAcpAttachmentFromBlock(block.content);
  }
  const metaName =
    isPlainRecord(block._meta) && typeof block._meta.name === "string"
      ? nonEmptyTrimmed(block._meta.name)
      : undefined;
  const blockName = nonEmptyTrimmed(block.name) ?? metaName;

  if (
    block.type === "image" &&
    typeof block.data === "string" &&
    block.data.length > 0
  ) {
    const mediaType = nonEmptyTrimmed(block.mimeType);
    return {
      delivery: "inline_bytes",
      ...(mediaType !== undefined ? { mediaType } : {}),
      ...(blockName !== undefined ? { originalName: blockName } : {}),
      bytesBase64: block.data,
    };
  }

  if (block.type === "resource" && isPlainRecord(block.resource)) {
    const res = block.resource;
    const uri = nonEmptyTrimmed(res.uri);
    const mediaType = nonEmptyTrimmed(res.mimeType);
    const originalName = blockName ?? basenameFromUri(uri);
    if (typeof res.blob === "string" && res.blob.length > 0) {
      return {
        delivery: "inline_bytes",
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
        bytesBase64: res.blob,
      };
    }
    if (uri !== undefined && typeof res.text !== "string") {
      return {
        delivery: "external_reference",
        externalUri: uri,
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
      };
    }
  }

  if (block.type === "resource_link") {
    const uri = nonEmptyTrimmed(block.uri);
    if (uri !== undefined) {
      const mediaType = nonEmptyTrimmed(block.mimeType);
      const originalName = blockName ?? basenameFromUri(uri);
      return {
        delivery: "external_reference",
        externalUri: uri,
        ...(mediaType !== undefined ? { mediaType } : {}),
        ...(originalName !== undefined ? { originalName } : {}),
      };
    }
  }
  return undefined;
}

function extractAcpAttachmentBlocks(
  content: unknown,
): readonly ExtractedAcpAttachment[] {
  if (Array.isArray(content)) {
    const out: ExtractedAcpAttachment[] = [];
    for (const part of content) {
      const att = extractAcpAttachmentFromBlock(part);
      if (att !== undefined) {
        out.push(att);
      }
    }
    return out;
  }
  const single = extractAcpAttachmentFromBlock(content);
  return single !== undefined ? [single] : [];
}

export type MappedAcpSessionUpdate = {
  readonly events: readonly HarnessStreamEvent[];
  readonly assistantTextDelta?: string | undefined;
  readonly updatedConfigOptions?: readonly AcpConfigOption[] | undefined;
  readonly contextUpdate?: AcpContextWindowUpdate | undefined;
  readonly gapDetected?: boolean | undefined;
};

/**
 * Translates an ACP `session/update` notification into Star stream events while
 * maintaining fragment order, `_meta` fields, late tool inputs/outputs, and
 * parent-child `toolCallId` links.
 */
export function mapAcpSessionUpdate(
  rawParams: unknown,
  context: {
    readonly harnessVersion?: string | undefined;
    readonly observedAt: string;
    readonly toolStates: Map<string, AcpToolCallState>;
  },
): MappedAcpSessionUpdate {
  if (!isPlainRecord(rawParams) || !isPlainRecord(rawParams.update)) {
    return { events: [] };
  }
  const update = rawParams.update;
  if (isAcpReplayUpdate(update)) {
    return { events: [] };
  }

  const updateType = nonEmptyTrimmed(update.sessionUpdate);
  if (updateType === undefined) {
    return { events: [] };
  }

  const versionField =
    context.harnessVersion !== undefined
      ? { harnessVersion: context.harnessVersion }
      : {};

  if (updateType === "config_option_update") {
    const parsedConfig = z
      .array(acpConfigOptionSchema)
      .safeParse(update.configOptions);
    if (parsedConfig.success) {
      return { events: [], updatedConfigOptions: parsedConfig.data };
    }
    return { events: [] };
  }

  if (updateType === "usage_update") {
    const used =
      typeof update.used === "number" &&
      Number.isInteger(update.used) &&
      update.used >= 0
        ? update.used
        : undefined;
    const size =
      typeof update.size === "number" &&
      Number.isInteger(update.size) &&
      update.size > 0
        ? update.size
        : undefined;
    if (used !== undefined) {
      return {
        events: [],
        contextUpdate: {
          usedTokens: used,
          ...(size !== undefined ? { contextWindow: size } : {}),
        },
      };
    }
    return { events: [] };
  }

  if (updateType === "agent_message_chunk") {
    const text = extractAcpTextContent(update.content);
    const attachments = extractAcpAttachmentBlocks(update.content);
    const omittedBytes = extractAcpOmittedBytes(update);
    const hasMetaGap =
      omittedBytes !== undefined ||
      (isPlainRecord(update._meta) && update._meta.transcriptGap === true);
    const nativeItemId = nonEmptyTrimmed(update.messageId);
    const extraFields = extractExtraFields(
      update,
      new Set(["sessionUpdate", "messageId", "content"]),
    );
    const events: HarnessStreamEvent[] = [];
    if (text.length > 0 || (attachments.length === 0 && !hasMetaGap)) {
      events.push({
        kind: "transcript_item",
        ...versionField,
        itemKind: "assistant_message",
        role: "delta",
        observedAt: context.observedAt,
        nativeType: "agent_message_chunk",
        ...(nativeItemId !== undefined ? { nativeItemId } : {}),
        contentText: text,
        completeness: "unknown",
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawParams,
      });
    }
    for (const [attIdx, att] of attachments.entries()) {
      const attNativeId =
        nativeItemId !== undefined
          ? attachments.length === 1 && text.length === 0
            ? nativeItemId
            : `${nativeItemId}:attachment:${String(attIdx)}`
          : undefined;
      events.push({
        kind: "transcript_item",
        ...versionField,
        itemKind: "attachment",
        role: "standalone",
        observedAt: context.observedAt,
        nativeType: "agent_message_chunk",
        ...(attNativeId !== undefined ? { nativeItemId: attNativeId } : {}),
        contentText:
          att.originalName !== undefined
            ? `Attached ${att.originalName}`
            : "Attached binary content",
        completeness: "complete",
        attachment: att,
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawParams,
      });
    }
    if (hasMetaGap) {
      const metaGapSummary =
        isPlainRecord(update._meta) &&
        typeof update._meta.gapSummary === "string" &&
        update._meta.gapSummary.trim().length > 0
          ? update._meta.gapSummary.trim()
          : "Harness reported omitted transcript chunk.";
      events.push({
        kind: "transcript_item",
        ...versionField,
        itemKind: "gap",
        role: "gap",
        observedAt: context.observedAt,
        nativeType: "agent_message_chunk",
        completeness: "missing_gap",
        ...(omittedBytes !== undefined ? { omittedBytes } : {}),
        summary: metaGapSummary,
        nativePayload: rawParams,
      });
    }
    return {
      ...(text.length > 0 || (attachments.length === 0 && !hasMetaGap)
        ? { assistantTextDelta: text }
        : {}),
      ...(hasMetaGap ? { gapDetected: true } : {}),
      events,
    };
  }

  if (updateType === "agent_thought_chunk") {
    const text = extractAcpTextContent(update.content);
    const nativeItemId = nonEmptyTrimmed(update.messageId);
    const extraFields = extractExtraFields(
      update,
      new Set(["sessionUpdate", "messageId", "content"]),
    );
    return {
      events: [
        {
          kind: "transcript_item",
          ...versionField,
          itemKind: "thought",
          role: "delta",
          observedAt: context.observedAt,
          nativeType: "agent_thought_chunk",
          ...(nativeItemId !== undefined ? { nativeItemId } : {}),
          contentText: text,
          completeness: "unknown",
          ...(extraFields !== undefined ? { extraFields } : {}),
          nativePayload: rawParams,
        },
      ],
    };
  }

  if (updateType === "plan") {
    const extraFields = extractExtraFields(update, new Set(["sessionUpdate"]));
    const contentText = JSON.stringify(
      Array.isArray(update.entries) ? update.entries : update,
    );
    return {
      events: [
        {
          kind: "transcript_item",
          ...versionField,
          itemKind: "plan",
          role: "standalone",
          observedAt: context.observedAt,
          nativeType: "plan",
          contentText,
          completeness: "complete",
          ...(extraFields !== undefined ? { extraFields } : {}),
          nativePayload: rawParams,
        },
      ],
    };
  }

  if (updateType === "tool_call" || updateType === "tool_call_update") {
    const toolCallId = nonEmptyTrimmed(update.toolCallId);
    if (toolCallId === undefined) {
      return { events: [] };
    }
    const isUpdate = updateType === "tool_call_update";
    const existing = context.toolStates.get(toolCallId);
    const toolName =
      nonEmptyTrimmed(update.name) ??
      nonEmptyTrimmed(update.title) ??
      existing?.toolName ??
      "tool";
    const nativeType =
      nonEmptyTrimmed(update.kind) ?? existing?.nativeType ?? updateType;
    const nextParentId =
      extractAcpToolCallParentId(update) ?? existing?.parentToolCallId;
    const status = mapAcpToolStatus(update.status, isUpdate, existing?.status);
    const hasOwnRawInput =
      update.rawInput !== undefined || update.input !== undefined;
    const rawInput =
      update.rawInput !== undefined
        ? update.rawInput
        : update.input !== undefined
          ? update.input
          : existing?.rawInput;
    const hasOwnRawOutput =
      update.rawOutput !== undefined || update.output !== undefined;
    const hasOwnOutputContent = update.content !== undefined;
    const rawOutput =
      update.rawOutput !== undefined
        ? update.rawOutput
        : update.output !== undefined
          ? update.output
          : existing?.rawOutput;
    const rawExtractedOutputText = extractToolOutputText(
      rawOutput,
      update.content,
      update.locations,
    );
    const isConfirmedEmptyRawOutput =
      hasOwnRawOutput &&
      rawOutput === "" &&
      update.content === undefined &&
      update.locations === undefined &&
      status === "completed";
    const outputText =
      rawExtractedOutputText ??
      (isConfirmedEmptyRawOutput
        ? ""
        : hasOwnRawOutput || hasOwnOutputContent
          ? undefined
          : existing?.outputText);
    const isTerminal =
      status === "completed" || status === "failed" || status === "interrupted";
    const omittedBytes = extractAcpOmittedBytes(update);
    const hasTruncatedMeta =
      omittedBytes !== undefined ||
      (isPlainRecord(update._meta) && update._meta.truncated === true);
    const completeness: TranscriptCompleteness =
      status === "interrupted"
        ? "partial_interrupted"
        : hasTruncatedMeta
          ? "truncated_by_harness"
          : isTerminal
            ? isConfirmedEmptyRawOutput
              ? "empty"
              : "complete"
            : "unknown";
    const toolAttachments = extractAcpAttachmentBlocks(update.content);
    const inputPayload = toJsonPayloadRecord(rawInput, "input");
    const outputPayload = toJsonPayloadRecord(rawOutput, "output");
    const isEmptyPlaceholderInput =
      isPlainRecord(rawInput) &&
      Object.keys(rawInput).length === 0 &&
      !isTerminal;
    const inputCompleteness: TranscriptCompleteness = isEmptyPlaceholderInput
      ? "unknown"
      : "complete";
    const allowInputUpdate =
      hasOwnRawInput &&
      existing !== undefined &&
      JSON.stringify(rawInput) !== JSON.stringify(existing.rawInput);

    const nextState: AcpToolCallState = {
      toolCallId,
      toolName,
      nativeType,
      ...(nextParentId !== undefined ? { parentToolCallId: nextParentId } : {}),
      status,
      completeness,
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(rawOutput !== undefined ? { rawOutput } : {}),
      ...(outputText !== undefined ? { outputText } : {}),
      startedEmitted: true,
      settled: isTerminal,
    };
    context.toolStates.set(toolCallId, nextState);

    const events: HarnessStreamEvent[] = [
      {
        kind: "tool_call",
        ...versionField,
        toolCallId,
        ...(nextParentId !== undefined
          ? { parentToolCallId: nextParentId }
          : {}),
        nativeType,
        nativeItemId: toolCallId,
        toolName,
        status,
        observedAt: context.observedAt,
        completeness,
        ...(omittedBytes !== undefined ? { omittedBytes } : {}),
        ...(inputPayload !== undefined ? { inputCompleteness } : {}),
        ...(allowInputUpdate ? { allowInputUpdate: true } : {}),
        ...(inputPayload !== undefined ? { inputPayload } : {}),
        ...(outputText !== undefined ? { outputText } : {}),
        ...(outputPayload !== undefined ? { outputPayload } : {}),
        nativePayload: rawParams,
      },
    ];
    for (const [attIdx, att] of toolAttachments.entries()) {
      events.push({
        kind: "transcript_item",
        ...versionField,
        itemKind: "attachment",
        role: "standalone",
        observedAt: context.observedAt,
        nativeType: updateType,
        nativeItemId: `${toolCallId}:attachment:${String(attIdx)}`,
        toolCallId,
        contentText:
          att.originalName !== undefined
            ? `Attached ${att.originalName}`
            : "Attached binary content",
        completeness: "complete",
        attachment: att,
        nativePayload: rawParams,
      });
    }

    // If a parent tool completion arrives with `ptc.child_calls`, emit a link-only update so existing child outputs are never overwritten.
    for (const childId of extractPtcChildLinks(update, toolCallId)) {
      const childState = context.toolStates.get(childId);
      if (
        childState !== undefined &&
        childState.parentToolCallId === undefined
      ) {
        childState.parentToolCallId = toolCallId;
        events.push({
          kind: "tool_call",
          ...versionField,
          toolCallId: childState.toolCallId,
          parentToolCallId: toolCallId,
          ...(childState.nativeType !== undefined
            ? { nativeType: childState.nativeType }
            : {}),
          nativeItemId: childState.toolCallId,
          toolName: childState.toolName,
          status: childState.status,
          observedAt: context.observedAt,
          completeness:
            childState.completeness ??
            (childState.settled ? "complete" : "unknown"),
          parentLinkOnly: true,
        });
      }
    }

    return { events };
  }

  const nativeItemId =
    nonEmptyTrimmed(update.messageId) ??
    nonEmptyTrimmed(update.id) ??
    nonEmptyTrimmed(update.toolCallId);
  const omittedBytes = extractAcpOmittedBytes(update);
  const extraFields = extractExtraFields(
    update,
    new Set(["sessionUpdate", "messageId", "id", "toolCallId"]),
  );
  return {
    events: [
      {
        kind: "transcript_item",
        ...versionField,
        itemKind: "native_other",
        role: "final",
        observedAt: context.observedAt,
        nativeType: updateType,
        ...(nativeItemId !== undefined ? { nativeItemId } : {}),
        contentText: JSON.stringify(rawParams),
        completeness:
          omittedBytes !== undefined ? "truncated_by_harness" : "complete",
        ...(omittedBytes !== undefined ? { omittedBytes } : {}),
        ...(extraFields !== undefined ? { extraFields } : {}),
        nativePayload: rawParams,
      },
    ],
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

export type AcpResolvedPromptUsage = {
  readonly tokens: TokenUsage;
  readonly usageIncomplete: boolean;
  readonly contextWindow?:
    | {
        readonly usedTokens: number;
        readonly maxTokens?: number | undefined;
      }
    | undefined;
  readonly nativeUsage: Record<string, unknown>;
};

/**
 * Extracts turn-level token usage from ACP `session/prompt` response while
 * keeping missing token fields absent and separating `usage_update` context level.
 */
export function resolveAcpPromptUsage(options: {
  readonly promptResult: unknown;
  readonly contextUpdate?: AcpContextWindowUpdate | undefined;
}): AcpResolvedPromptUsage | undefined {
  const result = isPlainRecord(options.promptResult)
    ? options.promptResult
    : {};
  const meta = isPlainRecord(result._meta) ? result._meta : undefined;
  const turnMeta = isPlainRecord(meta?.["minimax-code/turn"])
    ? meta["minimax-code/turn"]
    : undefined;
  const agyMeta = isPlainRecord(meta?.antigravity)
    ? meta.antigravity
    : undefined;
  const agyTurnUsage = isPlainRecord(agyMeta?.turnUsage)
    ? agyMeta.turnUsage
    : undefined;

  const rawUsage = isPlainRecord(result.usage) ? result.usage : agyTurnUsage;

  const inputTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "inputTokens") ??
        readNonNegInt(rawUsage, "input_tokens"))
      : undefined;
  const outputTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "outputTokens") ??
        readNonNegInt(rawUsage, "output_tokens"))
      : undefined;
  const totalTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "totalTokens") ??
        readNonNegInt(rawUsage, "total_tokens"))
      : undefined;
  const cachedInputTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "cachedReadTokens") ??
        readNonNegInt(rawUsage, "cacheReadTokens") ??
        readNonNegInt(rawUsage, "cachedInputTokens") ??
        readNonNegInt(rawUsage, "cache_read_tokens"))
      : undefined;
  const cacheWriteInputTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "cachedWriteTokens") ??
        readNonNegInt(rawUsage, "cacheWriteTokens") ??
        readNonNegInt(rawUsage, "cacheWriteInputTokens"))
      : undefined;
  const reasoningOutputTokens =
    rawUsage !== undefined
      ? (readNonNegInt(rawUsage, "thoughtTokens") ??
        readNonNegInt(rawUsage, "thinking_tokens") ??
        readNonNegInt(rawUsage, "reasoningOutputTokens"))
      : undefined;

  const tokens: TokenUsage = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };

  const explicitIncomplete =
    turnMeta?.usageIncomplete === true ||
    result.stopReason === "cancelled" ||
    result.usageIncomplete === true;
  const hasAnyTokenField = Object.keys(tokens).length > 0;

  if (
    !hasAnyTokenField &&
    !explicitIncomplete &&
    options.contextUpdate === undefined
  ) {
    return undefined;
  }

  const usageIncomplete =
    explicitIncomplete ||
    (hasAnyTokenField &&
      (inputTokens === undefined || outputTokens === undefined));

  const contextWindow =
    options.contextUpdate !== undefined
      ? {
          usedTokens: options.contextUpdate.usedTokens,
          ...(options.contextUpdate.contextWindow !== undefined
            ? { maxTokens: options.contextUpdate.contextWindow }
            : {}),
        }
      : undefined;

  const nativeUsage: Record<string, unknown> = {
    ...(rawUsage !== undefined ? { promptUsage: rawUsage } : {}),
    ...(turnMeta !== undefined ? { turnMeta } : {}),
    ...(agyTurnUsage !== undefined ? { agyTurnUsage } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };

  return {
    tokens,
    usageIncomplete,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    nativeUsage,
  };
}

function matchMcodeOptionValue(
  catalogConfigOptions: readonly AcpConfigOption[],
  providerId: string | undefined,
  modelId: string,
  variant: string | undefined,
): string | undefined {
  const modelOption = findAcpConfigOption(catalogConfigOptions, "model");
  if (modelOption?.options === undefined) {
    return undefined;
  }
  const matches = modelOption.options.filter((opt) => {
    const meta = readMcodeModelMeta(opt);
    if (meta === undefined) {
      return false;
    }
    return (
      meta.modelId === modelId &&
      (providerId === undefined || meta.providerId === providerId)
    );
  });
  if (matches.length === 1) {
    return matches[0]?.value;
  }
  if (matches.length > 1 && variant !== undefined) {
    const exactVariant = matches.find(
      (opt) => readMcodeModelMeta(opt)?.variant === variant,
    );
    if (exactVariant !== undefined) {
      return exactVariant.value;
    }
  }
  return undefined;
}

/**
 * Extracts observed target strictly from server responses/notifications (never
 * echoing `requestedTarget`), and detects server-initiated substitutions.
 */
export function extractAcpObservedTarget(options: {
  readonly requestedTarget: ExecutionTarget;
  readonly catalogConfigOptions: readonly AcpConfigOption[];
  readonly configuredConfigOptions?: readonly AcpConfigOption[] | undefined;
  readonly updatedConfigOptions?: readonly AcpConfigOption[] | undefined;
  readonly promptResult?: unknown;
  readonly harnessVersion?: string | undefined;
  readonly nativeSessionId?: string | undefined;
}): {
  readonly observedTarget: ObservedTarget;
  readonly diverged: boolean;
  readonly summary?: string | undefined;
} {
  let provider: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;

  // Apply pre-prompt server-confirmed config, then live turn updates, then turn _meta.
  const applyConfig = (cfg: readonly AcpConfigOption[] | undefined) => {
    if (cfg === undefined || cfg.length === 0) {
      return;
    }
    const modelOpt = findAcpConfigOption(cfg, "model");
    const modelVal = nonEmptyTrimmed(modelOpt?.currentValue);
    if (modelVal !== undefined) {
      model = modelVal;
      const selectedOpt = modelOpt?.options?.find((o) => o.value === modelVal);
      const mcodeMeta =
        selectedOpt !== undefined ? readMcodeModelMeta(selectedOpt) : undefined;
      if (mcodeMeta?.providerId !== undefined) {
        provider = mcodeMeta.providerId;
      }
    }
    const effortOpt = findAcpConfigOption(cfg, "effort");
    const effortVal = nonEmptyTrimmed(effortOpt?.currentValue);
    if (effortVal !== undefined) {
      effort = effortVal;
    }
  };

  applyConfig(options.configuredConfigOptions);
  applyConfig(options.updatedConfigOptions);

  const promptRecord = isPlainRecord(options.promptResult)
    ? options.promptResult
    : undefined;
  const meta = isPlainRecord(promptRecord?._meta)
    ? promptRecord._meta
    : undefined;
  const turnMeta = isPlainRecord(meta?.["minimax-code/turn"])
    ? meta["minimax-code/turn"]
    : undefined;
  const turnModel = isPlainRecord(turnMeta?.model)
    ? turnMeta.model
    : isPlainRecord(meta?.model)
      ? meta.model
      : isPlainRecord(meta?.antigravity) &&
          isPlainRecord(meta.antigravity.model)
        ? meta.antigravity.model
        : undefined;

  if (turnModel !== undefined) {
    const turnProvider =
      nonEmptyTrimmed(turnModel.providerId) ??
      nonEmptyTrimmed(turnModel.provider);
    const turnModelId =
      nonEmptyTrimmed(turnModel.modelId) ?? nonEmptyTrimmed(turnModel.id);
    const turnVariant = nonEmptyTrimmed(turnModel.variant);
    if (turnProvider !== undefined) {
      provider = turnProvider;
    }
    if (turnModelId !== undefined) {
      model =
        matchMcodeOptionValue(
          options.updatedConfigOptions ??
            options.configuredConfigOptions ??
            options.catalogConfigOptions,
          turnProvider,
          turnModelId,
          turnVariant,
        ) ??
        (turnProvider !== undefined
          ? `${turnProvider}/${turnModelId}`
          : turnModelId);
    }
  } else {
    const directModel = nonEmptyTrimmed(meta?.model);
    if (directModel !== undefined) {
      model = directModel;
    }
    const directProvider = nonEmptyTrimmed(meta?.provider);
    if (directProvider !== undefined) {
      provider = directProvider;
    }
  }

  const metaEffort =
    nonEmptyTrimmed(meta?.effort) ??
    nonEmptyTrimmed(meta?.thoughtLevel) ??
    nonEmptyTrimmed(turnMeta?.thinkingEffort) ??
    (isPlainRecord(meta?.antigravity)
      ? nonEmptyTrimmed(meta.antigravity.thoughtLevel)
      : undefined);
  if (metaEffort !== undefined) {
    effort = metaEffort;
  }

  const modelDiverged =
    model !== undefined && model !== options.requestedTarget.model;
  const effortDiverged =
    options.requestedTarget.effort !== undefined &&
    effort !== undefined &&
    effort !== options.requestedTarget.effort;
  const diverged = modelDiverged || effortDiverged;

  const summary = modelDiverged
    ? `Requested model '${options.requestedTarget.model}' diverged to '${model ?? ""}'`
    : effortDiverged
      ? `Requested effort '${options.requestedTarget.effort ?? ""}' diverged to '${effort ?? ""}'`
      : undefined;

  const observedTarget: ObservedTarget = {
    ...(options.harnessVersion !== undefined
      ? { harnessVersion: options.harnessVersion }
      : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(options.nativeSessionId !== undefined
      ? { nativeSessionId: options.nativeSessionId }
      : {}),
  };

  return {
    observedTarget,
    diverged,
    ...(summary !== undefined ? { summary } : {}),
  };
}

/** Parses `agy usage --json` output into normalized `gemini` and `3p` windows. */
export function parseAgyUsageOutput(
  rawStdout: string,
  observedAt: string,
): Omit<QuotaSnapshot, "snapshotId" | "nodeId"> | undefined {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawStdout);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsedJson)) {
    return undefined;
  }

  const command = isPlainRecord(parsedJson.command)
    ? parsedJson.command
    : undefined;
  const data = isPlainRecord(command?.data)
    ? command.data
    : isPlainRecord(parsedJson.data)
      ? parsedJson.data
      : parsedJson;
  const groups = Array.isArray(data?.groups) ? data.groups : [];
  if (groups.length === 0) {
    return undefined;
  }

  const windows: QuotaWindow[] = [];
  for (const group of groups) {
    if (!isPlainRecord(group)) {
      continue;
    }
    const groupName = nonEmptyTrimmed(group.name);
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!isPlainRecord(bucket)) {
        continue;
      }
      const bucketId = nonEmptyTrimmed(bucket.id);
      const rawWindow = nonEmptyTrimmed(bucket.window);
      const pool =
        bucketId?.startsWith("gemini") ||
        (groupName !== undefined && /gemini/iu.test(groupName))
          ? "gemini"
          : bucketId?.startsWith("3p") ||
              (groupName !== undefined && /(claude|gpt|3p)/iu.test(groupName))
            ? "3p"
            : undefined;
      const period =
        rawWindow === "5h" || bucketId?.endsWith("5h")
          ? "5h"
          : rawWindow === "weekly" || bucketId?.endsWith("weekly")
            ? "weekly"
            : rawWindow;
      if (period === undefined) {
        continue;
      }
      const windowKey =
        pool !== undefined ? `${pool}:${period}` : (bucketId ?? period);
      const windowDurationMins =
        period === "5h" ? 300 : period === "weekly" ? 10080 : undefined;

      const rawFrac = bucket.remaining_fraction;
      const clampedFrac =
        typeof rawFrac === "number" && Number.isFinite(rawFrac)
          ? Math.max(0, Math.min(1, rawFrac))
          : undefined;
      const remainingPercent =
        clampedFrac !== undefined
          ? Number((clampedFrac * 100).toFixed(4))
          : undefined;
      const usedPercent =
        clampedFrac !== undefined
          ? Number(((1 - clampedFrac) * 100).toFixed(4))
          : undefined;

      const rawReset = nonEmptyTrimmed(bucket.reset_time);
      const parsedResetMs =
        rawReset !== undefined ? Date.parse(rawReset) : Number.NaN;
      // Treat missing or epoch-zero timestamps (`1970-01-01T00:00:00Z`) as unset.
      const resetsAt =
        rawReset !== undefined &&
        !Number.isNaN(parsedResetMs) &&
        parsedResetMs > 0
          ? rawReset
          : undefined;

      windows.push({
        scope: pool !== undefined ? "pool" : "unknown",
        ...(pool !== undefined ? { pool } : {}),
        windowKey,
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
        ...(usedPercent !== undefined ? { usedPercent } : {}),
        ...(remainingPercent !== undefined ? { remainingPercent } : {}),
        ...(clampedFrac !== undefined ? { limited: clampedFrac <= 0 } : {}),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        nativeFields: {
          ...(groupName !== undefined ? { groupName } : {}),
          ...bucket,
        },
      });
    }
  }

  if (windows.length === 0) {
    return undefined;
  }

  return {
    harness: "agy",
    observedAt,
    windows,
  };
}

/** Classifies ACP JSON-RPC and HTTP errors into canonical Star error codes. */
export function classifyAcpRpcAuthOrRecoverableError(options: {
  readonly rpcCode?: number | undefined;
  readonly message: string;
}): "auth_failed" | "rate_limited" | "not_found" | "harness_error" {
  const msg = options.message.toLowerCase();
  if (
    options.rpcCode === -32000 ||
    options.rpcCode === 401 ||
    /\b401\b|unauthorized|authentication required|sign in|login|api key/iu.test(
      msg,
    )
  ) {
    return "auth_failed";
  }
  if (
    options.rpcCode === 429 ||
    /\b429\b|rate limit|quota exceeded|too many requests/iu.test(msg)
  ) {
    return "rate_limited";
  }
  if (
    options.rpcCode === -32002 ||
    /resource not found|session not found/iu.test(msg)
  ) {
    return "not_found";
  }
  return "harness_error";
}
