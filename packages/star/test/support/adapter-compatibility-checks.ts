import assert from "node:assert/strict";

import { z } from "zod";

import {
  ACP_PROTOCOL_VERSION,
  parseAcpInitializeResult,
  type AcpInitializeInfo,
} from "../../src/adapters/acp-protocol.ts";

export type CodexJsonSchemaObject = {
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly definitions?:
    | Readonly<Record<string, CodexJsonSchemaObject>>
    | undefined;
  readonly oneOf?: readonly CodexJsonSchemaObject[] | undefined;
  readonly anyOf?: readonly CodexJsonSchemaObject[] | undefined;
  readonly enum?: readonly unknown[] | undefined;
};

export const codexJsonSchemaObjectSchema: z.ZodType<CodexJsonSchemaObject> =
  z.lazy(() =>
    z.looseObject({
      properties: z.record(z.string(), z.unknown()).optional(),
      required: z.array(z.string()).optional(),
      definitions: z.record(z.string(), codexJsonSchemaObjectSchema).optional(),
      oneOf: z.array(codexJsonSchemaObjectSchema).optional(),
      anyOf: z.array(codexJsonSchemaObjectSchema).optional(),
      enum: z.array(z.unknown()).optional(),
    }),
  );

export const openApiDocSchema = z.looseObject({
  openapi: z.string(),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.looseObject({
    schemas: z.record(z.string(), z.unknown()),
  }),
});

export type OpenApiDoc = z.output<typeof openApiDocSchema>;

type OpenApiJsonSchema = {
  readonly $ref?: unknown;
  readonly properties?: unknown;
  readonly required?: unknown;
  readonly items?: unknown;
  readonly oneOf?: unknown;
  readonly anyOf?: unknown;
  readonly style?: unknown;
  readonly schema?: unknown;
  readonly name?: unknown;
  readonly in?: unknown;
  readonly parameters?: unknown;
  readonly requestBody?: unknown;
  readonly content?: unknown;
  readonly enum?: unknown;
  readonly responses?: unknown;
};

const openApiJsonSchemaZ = z.looseObject({
  $ref: z.unknown().optional(),
  properties: z.unknown().optional(),
  required: z.unknown().optional(),
  items: z.unknown().optional(),
  oneOf: z.unknown().optional(),
  anyOf: z.unknown().optional(),
  style: z.unknown().optional(),
  schema: z.unknown().optional(),
  name: z.unknown().optional(),
  in: z.unknown().optional(),
  parameters: z.unknown().optional(),
  requestBody: z.unknown().optional(),
  content: z.unknown().optional(),
  enum: z.unknown().optional(),
  responses: z.unknown().optional(),
});

function toStringEnumSet(
  actual: readonly unknown[] | undefined,
  label: string,
): Set<string> {
  assert.ok(
    Array.isArray(actual),
    `Schema ${label} is missing string enum array`,
  );
  const values = new Set<string>();
  for (const item of actual) {
    assert.equal(
      typeof item,
      "string",
      `Schema ${label} contains non-string enum value '${String(item)}'`,
    );
    values.add(item);
  }
  return values;
}

/**
 * Verifies an enum matches the expected set regardless of array ordering.
 * Newly introduced terminal values fail explicitly so they are reviewed before
 * upgrading a pinned harness baseline.
 */
export function assertExactEnumSet(
  actual: readonly unknown[] | undefined,
  expected: readonly string[],
  label: string,
  reviewTarget: string,
): void {
  const actualSet = toStringEnumSet(actual, label);
  const expectedSet = new Set(expected);
  const missing = expected.filter((value) => !actualSet.has(value));
  const extra = [...actualSet].filter((value) => !expectedSet.has(value));

  assert.equal(
    missing.length,
    0,
    `Schema ${label} is missing expected value(s) [${missing.join(", ")}] consumed by ${reviewTarget}`,
  );
  assert.equal(
    extra.length,
    0,
    `Schema ${label} added unrecognized value(s) [${extra.join(", ")}]; review ${reviewTarget} before upgrading`,
  );
}

/** Verifies an enum contains every value Star sends or queries, ignoring order and extras. */
export function assertEnumIncludes(
  actual: readonly unknown[] | undefined,
  required: readonly string[],
  label: string,
  consumer: string,
): void {
  const actualSet = toStringEnumSet(actual, label);
  const missing = required.filter((value) => !actualSet.has(value));
  assert.equal(
    missing.length,
    0,
    `Schema ${label} is missing required value(s) [${missing.join(", ")}] consumed by ${consumer}`,
  );
}

function getCodexSchema(
  schemas: Readonly<Record<string, CodexJsonSchemaObject>>,
  key: string,
): CodexJsonSchemaObject {
  const schema = schemas[key];
  assert.ok(schema !== undefined, `Missing Codex schema '${key}'`);
  return schema;
}

function collectDiscriminatorEnums(
  schema: CodexJsonSchemaObject,
  propertyName: string,
): readonly string[] {
  const values: string[] = [];
  for (const branch of schema.oneOf ?? []) {
    const rawProp = branch.properties?.[propertyName];
    if (
      typeof rawProp !== "object" ||
      rawProp === null ||
      !("enum" in rawProp) ||
      !Array.isArray(rawProp.enum)
    ) {
      continue;
    }
    for (const val of rawProp.enum) {
      if (typeof val === "string") {
        values.push(val);
      }
    }
  }
  return values;
}

function collectCodexEnumValues(
  schema: CodexJsonSchemaObject | undefined,
): readonly string[] {
  if (schema === undefined) {
    return [];
  }
  const values: string[] = [];
  for (const val of schema.enum ?? []) {
    if (typeof val === "string") {
      values.push(val);
    }
  }
  for (const branch of [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])]) {
    for (const val of branch.enum ?? []) {
      if (typeof val === "string") {
        values.push(val);
      }
    }
  }
  return values;
}

function findOneOfBranchByType(
  schema: CodexJsonSchemaObject,
  propertyName: string,
  expectedValue: string,
): CodexJsonSchemaObject {
  const branch = (schema.oneOf ?? []).find((candidate) => {
    const rawProp = candidate.properties?.[propertyName];
    return (
      typeof rawProp === "object" &&
      rawProp !== null &&
      "enum" in rawProp &&
      Array.isArray(rawProp.enum) &&
      rawProp.enum.includes(expectedValue)
    );
  });
  assert.ok(
    branch !== undefined,
    `Missing branch with ${propertyName}='${expectedValue}'`,
  );
  return branch;
}

function assertHasProperties(
  schema: CodexJsonSchemaObject,
  expectedKeys: readonly string[],
  label: string,
): void {
  const props = schema.properties ?? {};
  for (const key of expectedKeys) {
    assert.ok(
      key in props,
      `Schema ${label} is missing required/expected property '${key}'`,
    );
  }
}

function assertHasRequired(
  schema: CodexJsonSchemaObject,
  expectedKeys: readonly string[],
  label: string,
): void {
  const required = new Set(schema.required ?? []);
  for (const key of expectedKeys) {
    assert.ok(
      required.has(key),
      `Schema ${label} no longer marks '${key}' as required`,
    );
  }
}

export const CODEX_REQUIRED_SCHEMA_FILES: readonly string[] = [
  "ClientRequest.json",
  "ClientNotification.json",
  "ServerNotification.json",
  "v1/InitializeParams.json",
  "v1/InitializeResponse.json",
  "v2/ConfigReadParams.json",
  "v2/ConfigReadResponse.json",
  "v2/ModelListParams.json",
  "v2/ModelListResponse.json",
  "v2/ThreadStartParams.json",
  "v2/ThreadStartResponse.json",
  "v2/ThreadResumeParams.json",
  "v2/ThreadResumeResponse.json",
  "v2/ThreadReadParams.json",
  "v2/ThreadReadResponse.json",
  "v2/TurnStartParams.json",
  "v2/TurnStartResponse.json",
  "v2/TurnInterruptParams.json",
  "v2/TurnInterruptResponse.json",
  "v2/TurnStartedNotification.json",
  "v2/TurnCompletedNotification.json",
  "v2/TurnPlanUpdatedNotification.json",
  "v2/TurnDiffUpdatedNotification.json",
  "v2/AgentMessageDeltaNotification.json",
  "v2/PlanDeltaNotification.json",
  "v2/ReasoningSummaryTextDeltaNotification.json",
  "v2/ReasoningTextDeltaNotification.json",
  "v2/CommandExecutionOutputDeltaNotification.json",
  "v2/FileChangePatchUpdatedNotification.json",
  "v2/FileChangeOutputDeltaNotification.json",
  "v2/ThreadSettingsUpdatedNotification.json",
  "v2/ModelReroutedNotification.json",
  "v2/ItemStartedNotification.json",
  "v2/ItemCompletedNotification.json",
  "v2/ErrorNotification.json",
  "v2/ThreadTokenUsageUpdatedNotification.json",
  "v2/GetAccountParams.json",
  "v2/GetAccountResponse.json",
  "v2/GetAccountRateLimitsResponse.json",
  "v2/AccountRateLimitsUpdatedNotification.json",
];

/**
 * Validates only the Codex app-server requests, notifications, fields, and
 * terminal status enums actually consumed by `codex-adapter.ts` and
 * `codex-protocol.ts`.
 */
export function assertCodexSchemasCompatible(
  schemas: Readonly<Record<string, CodexJsonSchemaObject>>,
): void {
  const clientReq = getCodexSchema(schemas, "ClientRequest.json");
  const clientNotif = getCodexSchema(schemas, "ClientNotification.json");
  const serverNotif = getCodexSchema(schemas, "ServerNotification.json");

  const clientMethods = new Set(collectDiscriminatorEnums(clientReq, "method"));
  for (const method of [
    "initialize",
    "config/read",
    "model/list",
    "thread/start",
    "thread/resume",
    "thread/read",
    "turn/start",
    "turn/interrupt",
    "account/read",
    "account/rateLimits/read",
  ]) {
    assert.ok(
      clientMethods.has(method),
      `ClientRequest schema missing method '${method}' consumed by codex-adapter.ts`,
    );
  }

  const clientNotifMethods = new Set(
    collectDiscriminatorEnums(clientNotif, "method"),
  );
  assert.ok(
    clientNotifMethods.has("initialized"),
    "ClientNotification schema missing method 'initialized' consumed by codex-adapter.ts",
  );

  const serverMethods = new Set(
    collectDiscriminatorEnums(serverNotif, "method"),
  );
  for (const method of [
    "turn/started",
    "turn/completed",
    "turn/plan/updated",
    "turn/diff/updated",
    "item/started",
    "item/completed",
    "item/agentMessage/delta",
    "item/plan/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/textDelta",
    "item/commandExecution/outputDelta",
    "item/fileChange/patchUpdated",
    "item/fileChange/outputDelta",
    "error",
    "thread/tokenUsage/updated",
    "thread/settings/updated",
    "model/rerouted",
    "account/rateLimits/updated",
  ]) {
    assert.ok(
      serverMethods.has(method),
      `ServerNotification schema missing method '${method}' consumed by codex-adapter.ts`,
    );
  }

  // initialize
  const initParams = getCodexSchema(schemas, "v1/InitializeParams.json");
  assertHasRequired(initParams, ["clientInfo"], "v1/InitializeParams");
  assertHasProperties(
    initParams,
    ["capabilities", "clientInfo"],
    "v1/InitializeParams",
  );
  const initCaps = initParams.definitions?.InitializeCapabilities;
  assert.ok(
    initCaps !== undefined,
    "InitializeCapabilities definition missing",
  );
  assertHasProperties(
    initCaps,
    ["experimentalApi"],
    "v1/InitializeParams.InitializeCapabilities",
  );
  const initResp = getCodexSchema(schemas, "v1/InitializeResponse.json");
  assertHasRequired(initResp, ["userAgent"], "v1/InitializeResponse");

  // config/read
  const configReadParams = getCodexSchema(schemas, "v2/ConfigReadParams.json");
  assertHasProperties(
    configReadParams,
    ["cwd", "includeLayers"],
    "v2/ConfigReadParams",
  );
  const configReadResp = getCodexSchema(schemas, "v2/ConfigReadResponse.json");
  assertHasRequired(configReadResp, ["config"], "v2/ConfigReadResponse");
  const configDef = configReadResp.definitions?.Config;
  assert.ok(configDef !== undefined, "Config definition missing");
  assertHasProperties(configDef, ["model_provider"], "Config");

  // model/list
  const modelListParams = getCodexSchema(schemas, "v2/ModelListParams.json");
  assertHasProperties(
    modelListParams,
    ["cursor", "includeHidden", "limit"],
    "v2/ModelListParams",
  );
  const modelListResp = getCodexSchema(schemas, "v2/ModelListResponse.json");
  assertHasRequired(modelListResp, ["data"], "v2/ModelListResponse");
  assertHasProperties(modelListResp, ["nextCursor"], "v2/ModelListResponse");
  const modelDef = modelListResp.definitions?.Model;
  assert.ok(modelDef !== undefined, "Model definition missing");
  assertHasRequired(modelDef, ["model"], "Model");
  assertHasProperties(
    modelDef,
    [
      "displayName",
      "hidden",
      "supportedReasoningEfforts",
      "defaultReasoningEffort",
    ],
    "Model",
  );
  const effortOptDef = modelListResp.definitions?.ReasoningEffortOption;
  assert.ok(effortOptDef !== undefined, "ReasoningEffortOption missing");
  assertHasRequired(effortOptDef, ["reasoningEffort"], "ReasoningEffortOption");

  // thread/start & thread/resume
  const threadStartParams = getCodexSchema(
    schemas,
    "v2/ThreadStartParams.json",
  );
  assertHasProperties(
    threadStartParams,
    ["cwd", "model", "approvalPolicy", "sandbox"],
    "v2/ThreadStartParams",
  );
  assertEnumIncludes(
    threadStartParams.definitions?.SandboxMode?.enum,
    ["danger-full-access"],
    "ThreadStartParams.SandboxMode",
    "codex-adapter.ts",
  );
  const threadStartResp = getCodexSchema(
    schemas,
    "v2/ThreadStartResponse.json",
  );
  assertHasRequired(threadStartResp, ["thread"], "v2/ThreadStartResponse");
  assertHasProperties(
    threadStartResp,
    ["model", "modelProvider", "reasoningEffort"],
    "v2/ThreadStartResponse",
  );
  const startThreadDef = threadStartResp.definitions?.Thread;
  assert.ok(startThreadDef !== undefined, "ThreadStartResponse.Thread missing");
  assertHasRequired(startThreadDef, ["id"], "ThreadStartResponse.Thread");
  assertHasProperties(
    startThreadDef,
    ["cliVersion", "modelProvider"],
    "ThreadStartResponse.Thread",
  );

  const threadResumeParams = getCodexSchema(
    schemas,
    "v2/ThreadResumeParams.json",
  );
  assertHasRequired(threadResumeParams, ["threadId"], "v2/ThreadResumeParams");
  assertHasProperties(
    threadResumeParams,
    ["cwd", "model", "approvalPolicy", "sandbox", "excludeTurns"],
    "v2/ThreadResumeParams",
  );
  const threadResumeResp = getCodexSchema(
    schemas,
    "v2/ThreadResumeResponse.json",
  );
  assertHasRequired(threadResumeResp, ["thread"], "v2/ThreadResumeResponse");
  assertHasProperties(
    threadResumeResp,
    ["model", "modelProvider", "reasoningEffort"],
    "v2/ThreadResumeResponse",
  );
  const resumeThreadDef = threadResumeResp.definitions?.Thread;
  assert.ok(
    resumeThreadDef !== undefined,
    "ThreadResumeResponse.Thread missing",
  );
  assertHasRequired(resumeThreadDef, ["id"], "ThreadResumeResponse.Thread");
  assertHasProperties(
    resumeThreadDef,
    ["cliVersion", "modelProvider"],
    "ThreadResumeResponse.Thread",
  );

  // thread/read
  const threadReadParams = getCodexSchema(schemas, "v2/ThreadReadParams.json");
  assertHasRequired(threadReadParams, ["threadId"], "v2/ThreadReadParams");
  assertHasProperties(
    threadReadParams,
    ["includeTurns"],
    "v2/ThreadReadParams",
  );
  const threadReadResp = getCodexSchema(schemas, "v2/ThreadReadResponse.json");
  assertHasRequired(threadReadResp, ["thread"], "v2/ThreadReadResponse");
  const readThreadDef = threadReadResp.definitions?.Thread;
  assert.ok(readThreadDef !== undefined, "ThreadReadResponse.Thread missing");
  assertHasRequired(readThreadDef, ["id"], "ThreadReadResponse.Thread");
  assertHasProperties(
    readThreadDef,
    ["cliVersion", "modelProvider", "model", "reasoningEffort", "turns"],
    "ThreadReadResponse.Thread",
  );
  const readTurnDef = threadReadResp.definitions?.Turn;
  assert.ok(readTurnDef !== undefined, "ThreadReadResponse.Turn missing");
  assertHasRequired(readTurnDef, ["id", "status"], "ThreadReadResponse.Turn");
  assertHasProperties(
    readTurnDef,
    ["items", "completedAt", "error"],
    "ThreadReadResponse.Turn",
  );

  // turn/start & turn/interrupt & turn/started & turn/completed
  const turnStartParams = getCodexSchema(schemas, "v2/TurnStartParams.json");
  assertHasRequired(
    turnStartParams,
    ["threadId", "input"],
    "v2/TurnStartParams",
  );
  assertHasProperties(
    turnStartParams,
    ["cwd", "model", "effort", "approvalPolicy", "sandboxPolicy"],
    "v2/TurnStartParams",
  );
  const sandboxPolicyDef = turnStartParams.definitions?.SandboxPolicy;
  assert.ok(sandboxPolicyDef !== undefined, "SandboxPolicy definition missing");
  assertEnumIncludes(
    collectDiscriminatorEnums(sandboxPolicyDef, "type"),
    ["dangerFullAccess"],
    "TurnStartParams.SandboxPolicy.type",
    "codex-adapter.ts",
  );

  const turnStartResp = getCodexSchema(schemas, "v2/TurnStartResponse.json");
  assertHasRequired(turnStartResp, ["turn"], "v2/TurnStartResponse");
  const turnStartTurnDef = turnStartResp.definitions?.Turn;
  assert.ok(
    turnStartTurnDef !== undefined,
    "v2/TurnStartResponse.Turn missing",
  );
  assertHasRequired(turnStartTurnDef, ["id"], "v2/TurnStartResponse.Turn");
  assertHasProperties(
    turnStartTurnDef,
    ["status"],
    "v2/TurnStartResponse.Turn",
  );

  const turnInterruptParams = getCodexSchema(
    schemas,
    "v2/TurnInterruptParams.json",
  );
  assertHasRequired(
    turnInterruptParams,
    ["threadId", "turnId"],
    "v2/TurnInterruptParams",
  );
  const turnInterruptResp = getCodexSchema(
    schemas,
    "v2/TurnInterruptResponse.json",
  );
  assert.equal(
    turnInterruptResp.properties?.status,
    undefined,
    "turn/interrupt response must not expose a terminal turn status",
  );

  const turnStarted = getCodexSchema(
    schemas,
    "v2/TurnStartedNotification.json",
  );
  assertHasRequired(
    turnStarted,
    ["threadId", "turn"],
    "v2/TurnStartedNotification",
  );
  const turnStartedTurnDef = turnStarted.definitions?.Turn;
  assert.ok(
    turnStartedTurnDef !== undefined,
    "TurnStartedNotification.Turn missing",
  );
  assertHasRequired(turnStartedTurnDef, ["id"], "TurnStartedNotification.Turn");
  assertHasProperties(
    turnStartedTurnDef,
    ["status"],
    "TurnStartedNotification.Turn",
  );

  const turnCompleted = getCodexSchema(
    schemas,
    "v2/TurnCompletedNotification.json",
  );
  assertHasRequired(
    turnCompleted,
    ["threadId", "turn"],
    "v2/TurnCompletedNotification",
  );
  const turnDef = turnCompleted.definitions?.Turn;
  assert.ok(turnDef !== undefined, "TurnCompletedNotification.Turn missing");
  assertHasRequired(
    turnDef,
    ["id", "status"],
    "TurnCompletedNotification.Turn",
  );
  assertHasProperties(
    turnDef,
    ["items", "itemsView", "error"],
    "TurnCompletedNotification.Turn",
  );
  assertEnumIncludes(
    collectCodexEnumValues(turnCompleted.definitions?.TurnItemsView),
    ["notLoaded"],
    "TurnCompletedNotification.TurnItemsView",
    "codex-adapter.ts",
  );
  assertExactEnumSet(
    turnCompleted.definitions?.TurnStatus?.enum,
    ["completed", "interrupted", "failed", "inProgress"],
    "TurnCompleted.TurnStatus",
    "codex-adapter.ts / codex-protocol.ts",
  );

  // Consumed streaming notifications
  const turnPlanUpdated = getCodexSchema(
    schemas,
    "v2/TurnPlanUpdatedNotification.json",
  );
  assertHasRequired(
    turnPlanUpdated,
    ["plan", "threadId", "turnId"],
    "v2/TurnPlanUpdatedNotification",
  );
  assertHasProperties(
    turnPlanUpdated,
    ["explanation"],
    "v2/TurnPlanUpdatedNotification",
  );

  assertHasRequired(
    getCodexSchema(schemas, "v2/TurnDiffUpdatedNotification.json"),
    ["diff", "threadId", "turnId"],
    "v2/TurnDiffUpdatedNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/AgentMessageDeltaNotification.json"),
    ["delta", "itemId", "threadId", "turnId"],
    "v2/AgentMessageDeltaNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/PlanDeltaNotification.json"),
    ["delta", "itemId", "threadId", "turnId"],
    "v2/PlanDeltaNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/ReasoningSummaryTextDeltaNotification.json"),
    ["delta", "itemId", "summaryIndex", "threadId", "turnId"],
    "v2/ReasoningSummaryTextDeltaNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/ReasoningTextDeltaNotification.json"),
    ["contentIndex", "delta", "itemId", "threadId", "turnId"],
    "v2/ReasoningTextDeltaNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/CommandExecutionOutputDeltaNotification.json"),
    ["delta", "itemId", "threadId", "turnId"],
    "v2/CommandExecutionOutputDeltaNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/FileChangePatchUpdatedNotification.json"),
    ["changes", "itemId", "threadId", "turnId"],
    "v2/FileChangePatchUpdatedNotification",
  );
  assertHasRequired(
    getCodexSchema(schemas, "v2/FileChangeOutputDeltaNotification.json"),
    ["delta", "itemId", "threadId", "turnId"],
    "v2/FileChangeOutputDeltaNotification",
  );

  const threadSettingsUpdated = getCodexSchema(
    schemas,
    "v2/ThreadSettingsUpdatedNotification.json",
  );
  assertHasRequired(
    threadSettingsUpdated,
    ["threadId", "threadSettings"],
    "v2/ThreadSettingsUpdatedNotification",
  );
  const threadSettingsDef = threadSettingsUpdated.definitions?.ThreadSettings;
  assert.ok(
    threadSettingsDef !== undefined,
    "ThreadSettings definition missing",
  );
  assertHasRequired(
    threadSettingsDef,
    ["model", "modelProvider"],
    "ThreadSettings",
  );
  assertHasProperties(threadSettingsDef, ["effort"], "ThreadSettings");

  assertHasRequired(
    getCodexSchema(schemas, "v2/ModelReroutedNotification.json"),
    ["fromModel", "reason", "threadId", "toModel", "turnId"],
    "v2/ModelReroutedNotification",
  );

  // item/* & ThreadItem variants
  const itemStarted = getCodexSchema(
    schemas,
    "v2/ItemStartedNotification.json",
  );
  assertHasRequired(
    itemStarted,
    ["item", "threadId", "turnId"],
    "v2/ItemStartedNotification",
  );
  const startedThreadItemDef = itemStarted.definitions?.ThreadItem;
  assert.ok(startedThreadItemDef !== undefined);
  assertHasRequired(
    findOneOfBranchByType(startedThreadItemDef, "type", "commandExecution"),
    ["command", "id", "status", "type"],
    "ItemStarted.ThreadItem.commandExecution",
  );

  const itemCompleted = getCodexSchema(
    schemas,
    "v2/ItemCompletedNotification.json",
  );
  assertHasRequired(
    itemCompleted,
    ["item", "threadId", "turnId"],
    "v2/ItemCompletedNotification",
  );
  const threadItemDef = itemCompleted.definitions?.ThreadItem;
  assert.ok(threadItemDef !== undefined);
  const itemTypes = new Set(collectDiscriminatorEnums(threadItemDef, "type"));
  for (const itemType of [
    "userMessage",
    "agentMessage",
    "reasoning",
    "plan",
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "dynamicToolCall",
    "collabAgentToolCall",
  ]) {
    assert.ok(
      itemTypes.has(itemType),
      `ThreadItem missing variant '${itemType}' consumed by codex-protocol.ts`,
    );
  }

  assertHasRequired(
    findOneOfBranchByType(threadItemDef, "type", "userMessage"),
    ["content", "id", "type"],
    "ThreadItem.userMessage",
  );
  const agentMsgItem = findOneOfBranchByType(
    threadItemDef,
    "type",
    "agentMessage",
  );
  assertHasRequired(
    agentMsgItem,
    ["id", "text", "type"],
    "ThreadItem.agentMessage",
  );
  assertHasProperties(agentMsgItem, ["phase"], "ThreadItem.agentMessage");

  const reasoningItem = findOneOfBranchByType(
    threadItemDef,
    "type",
    "reasoning",
  );
  assertHasRequired(reasoningItem, ["id", "type"], "ThreadItem.reasoning");
  assertHasProperties(
    reasoningItem,
    ["summary", "content"],
    "ThreadItem.reasoning",
  );

  assertHasRequired(
    findOneOfBranchByType(threadItemDef, "type", "plan"),
    ["id", "text", "type"],
    "ThreadItem.plan",
  );
  assertHasRequired(
    findOneOfBranchByType(threadItemDef, "type", "fileChange"),
    ["changes", "id", "status", "type"],
    "ThreadItem.fileChange",
  );

  const cmdItem = findOneOfBranchByType(
    threadItemDef,
    "type",
    "commandExecution",
  );
  assertHasRequired(
    cmdItem,
    ["command", "id", "status", "type"],
    "ThreadItem.commandExecution",
  );
  assertHasProperties(
    cmdItem,
    [
      "cwd",
      "source",
      "scriptPath",
      "commandActions",
      "aggregatedOutput",
      "exitCode",
      "durationMs",
    ],
    "ThreadItem.commandExecution",
  );

  const mcpItem = findOneOfBranchByType(threadItemDef, "type", "mcpToolCall");
  assertHasRequired(
    mcpItem,
    ["arguments", "id", "server", "status", "tool", "type"],
    "ThreadItem.mcpToolCall",
  );
  assertHasProperties(
    mcpItem,
    ["durationMs", "result", "error"],
    "ThreadItem.mcpToolCall",
  );

  const dynItem = findOneOfBranchByType(
    threadItemDef,
    "type",
    "dynamicToolCall",
  );
  assertHasRequired(
    dynItem,
    ["arguments", "id", "status", "tool", "type"],
    "ThreadItem.dynamicToolCall",
  );
  assertHasProperties(
    dynItem,
    ["namespace", "durationMs", "success", "contentItems"],
    "ThreadItem.dynamicToolCall",
  );

  const collabItem = findOneOfBranchByType(
    threadItemDef,
    "type",
    "collabAgentToolCall",
  );
  assertHasRequired(
    collabItem,
    ["agentsStates", "id", "receiverThreadIds", "status", "tool", "type"],
    "ThreadItem.collabAgentToolCall",
  );
  assertHasProperties(
    collabItem,
    ["prompt", "model"],
    "ThreadItem.collabAgentToolCall",
  );

  // error (with willRetry)
  const errorNotif = getCodexSchema(schemas, "v2/ErrorNotification.json");
  assertHasRequired(
    errorNotif,
    ["error", "threadId", "turnId", "willRetry"],
    "v2/ErrorNotification",
  );
  const turnErrDef = errorNotif.definitions?.TurnError;
  assert.ok(turnErrDef !== undefined);
  assertHasRequired(turnErrDef, ["message"], "TurnError");
  assertHasProperties(
    turnErrDef,
    ["codexErrorInfo", "additionalDetails"],
    "TurnError",
  );

  // thread/tokenUsage/updated
  const tokenUsageNotif = getCodexSchema(
    schemas,
    "v2/ThreadTokenUsageUpdatedNotification.json",
  );
  assertHasRequired(
    tokenUsageNotif,
    ["threadId", "turnId", "tokenUsage"],
    "v2/ThreadTokenUsageUpdatedNotification",
  );
  const threadTokenUsage = tokenUsageNotif.definitions?.ThreadTokenUsage;
  assert.ok(threadTokenUsage !== undefined);
  assertHasRequired(threadTokenUsage, ["last", "total"], "ThreadTokenUsage");
  const breakdown = tokenUsageNotif.definitions?.TokenUsageBreakdown;
  assert.ok(breakdown !== undefined);
  assertHasProperties(
    breakdown,
    [
      "inputTokens",
      "cachedInputTokens",
      "cacheWriteInputTokens",
      "outputTokens",
      "reasoningOutputTokens",
      "totalTokens",
    ],
    "TokenUsageBreakdown",
  );

  // account/read, account/rateLimits/read, account/rateLimits/updated
  assertHasProperties(
    getCodexSchema(schemas, "v2/GetAccountParams.json"),
    ["refreshToken"],
    "v2/GetAccountParams",
  );
  const accResp = getCodexSchema(schemas, "v2/GetAccountResponse.json");
  assertHasRequired(accResp, ["requiresOpenaiAuth"], "v2/GetAccountResponse");
  assertHasProperties(accResp, ["account"], "v2/GetAccountResponse");

  const rlResp = getCodexSchema(
    schemas,
    "v2/GetAccountRateLimitsResponse.json",
  );
  assertHasRequired(rlResp, ["rateLimits"], "v2/GetAccountRateLimitsResponse");
  assertHasProperties(
    rlResp,
    ["rateLimitsByLimitId", "ordinaryUsageAllowed"],
    "v2/GetAccountRateLimitsResponse",
  );
  const rlSnapshot = rlResp.definitions?.RateLimitSnapshot;
  assert.ok(rlSnapshot !== undefined, "RateLimitSnapshot missing");
  assertHasProperties(
    rlSnapshot,
    ["primary", "secondary", "limitId", "rateLimitReachedType"],
    "RateLimitSnapshot",
  );
  const rlWindow = rlResp.definitions?.RateLimitWindow;
  assert.ok(rlWindow !== undefined, "RateLimitWindow missing");
  assertHasProperties(
    rlWindow,
    ["usedPercent", "windowDurationMins", "resetsAt"],
    "RateLimitWindow",
  );

  assertHasRequired(
    getCodexSchema(schemas, "v2/AccountRateLimitsUpdatedNotification.json"),
    ["rateLimits"],
    "v2/AccountRateLimitsUpdatedNotification",
  );
}

function asOpenApiSchema(value: unknown, label: string): OpenApiJsonSchema {
  const parsed = openApiJsonSchemaZ.safeParse(value);
  assert.ok(
    parsed.success && !Array.isArray(value),
    `Expected object schema at ${label}`,
  );
  return parsed.data;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : {};
}

function resolveSchemaRef(
  doc: OpenApiDoc,
  raw: unknown,
  label: string,
): OpenApiJsonSchema {
  let current = asOpenApiSchema(raw, label);
  const seen = new Set<string>();
  while (typeof current.$ref === "string") {
    const ref = current.$ref;
    assert.ok(!seen.has(ref), `Circular $ref detected at ${label}: ${ref}`);
    seen.add(ref);
    const prefix = "#/components/schemas/";
    assert.ok(ref.startsWith(prefix), `Unsupported $ref '${ref}' at ${label}`);
    const name = ref.slice(prefix.length);
    const target = doc.components.schemas[name];
    assert.ok(target !== undefined, `Missing referenced schema '${name}'`);
    current = asOpenApiSchema(target, name);
  }
  return current;
}

function assertObjectHasProperties(
  doc: OpenApiDoc,
  schema: OpenApiJsonSchema,
  keys: readonly string[],
  label: string,
): void {
  const resolved = resolveSchemaRef(doc, schema, label);
  const props = asRecord(resolved.properties);
  for (const key of keys) {
    assert.ok(key in props, `Schema ${label} missing property '${key}'`);
  }
}

function assertObjectRequired(
  doc: OpenApiDoc,
  schema: OpenApiJsonSchema,
  keys: readonly string[],
  label: string,
): void {
  const resolved = resolveSchemaRef(doc, schema, label);
  const required = new Set(
    Array.isArray(resolved.required)
      ? resolved.required.filter((k): k is string => typeof k === "string")
      : [],
  );
  for (const key of keys) {
    assert.ok(required.has(key), `Schema ${label} no longer requires '${key}'`);
  }
}

function assertPathOperation(
  doc: OpenApiDoc,
  apiPath: string,
  method: "get" | "post" | "delete" | "patch" | "put",
): OpenApiJsonSchema {
  const pathEntry = doc.paths[apiPath];
  assert.ok(
    pathEntry !== undefined,
    `Missing OpenAPI path '${apiPath}' consumed by opencode-adapter.ts`,
  );
  return asOpenApiSchema(
    pathEntry[method],
    `${method.toUpperCase()} ${apiPath}`,
  );
}

/**
 * Validates only the OpenCode V2 endpoints, parameters, request/response
 * fields, terminal outcomes, and SSE events actually consumed by
 * `opencode-adapter.ts` and `opencode-protocol.ts`.
 */
export function assertOpenCodeOpenApiCompatible(doc: OpenApiDoc): void {
  assert.ok(
    doc.openapi.startsWith("3.1"),
    `Expected OpenAPI 3.1.x, got ${doc.openapi}`,
  );

  // 18 endpoints actively called by opencode-adapter.ts (excludes unused
  // integration, model/default, and experimental log/wait endpoints).
  const requiredOps: readonly [
    string,
    "get" | "post" | "delete" | "patch" | "put",
  ][] = [
    ["/api/info", "get"],
    ["/api/event", "get"],
    ["/api/plugin", "get"],
    ["/api/provider", "get"],
    ["/api/model", "get"],
    ["/api/experimental/usage/limits", "get"],
    ["/api/session", "post"],
    ["/api/session/{sessionID}", "get"],
    ["/api/session/{sessionID}/prompt", "post"],
    ["/api/session/{sessionID}/inbox", "get"],
    ["/api/session/{sessionID}/inbox/{inboxID}", "delete"],
    ["/api/session/{sessionID}/interrupt", "post"],
    ["/api/session/{sessionID}/message", "get"],
    ["/api/session/{sessionID}/permission/{requestID}/reply", "post"],
    ["/api/session/{sessionID}/form/{formID}", "delete"],
    ["/api/experimental/job", "get"],
    ["/api/experimental/job/{id}/cancel", "post"],
    ["/api/shell/{id}", "delete"],
  ];

  for (const [apiPath, method] of requiredOps) {
    assertPathOperation(doc, apiPath, method);
  }

  for (const queryPath of [
    "/api/model",
    "/api/plugin",
    "/api/provider",
    "/api/experimental/usage/limits",
  ]) {
    const op = assertPathOperation(doc, queryPath, "get");
    const params = Array.isArray(op.parameters) ? op.parameters : [];
    const locationParam = params
      .map((p) => openApiJsonSchemaZ.safeParse(p))
      .find((r) => r.success && r.data.name === "location")?.data;
    assert.ok(
      locationParam !== undefined,
      `${queryPath} missing 'location' query param (expected location[directory])`,
    );
    assert.equal(locationParam.style, "deepObject");
    assertObjectHasProperties(
      doc,
      asOpenApiSchema(locationParam.schema, `${queryPath}.location`),
      ["directory"],
      `${queryPath}.location.schema`,
    );
  }

  const getJobOp = assertPathOperation(doc, "/api/experimental/job", "get");
  const jobParams = new Map(
    (Array.isArray(getJobOp.parameters) ? getJobOp.parameters : []).flatMap(
      (p) => {
        const r = openApiJsonSchemaZ.safeParse(p);
        return r.success && typeof r.data.name === "string"
          ? [[r.data.name, r.data] as const]
          : [];
      },
    ),
  );
  for (const requiredJobParam of ["sessionID", "descendants", "status"]) {
    assert.ok(
      jobParams.has(requiredJobParam),
      `GET /api/experimental/job missing query param '${requiredJobParam}'`,
    );
  }
  const jobStatusSchema = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Job.Status" },
    "Job.Status",
  );
  assertEnumIncludes(
    Array.isArray(jobStatusSchema.enum) ? jobStatusSchema.enum : undefined,
    ["running"],
    "Job.Status",
    "opencode-adapter.ts",
  );
  const descendantsAnyOf = asOpenApiSchema(
    jobParams.get("descendants")?.schema,
    "job.descendants.schema",
  ).anyOf;
  assert.ok(
    Array.isArray(descendantsAnyOf) &&
      descendantsAnyOf.some((branch) => {
        const b = asRecord(branch);
        return (
          Array.isArray(b.enum) &&
          b.enum.includes("true") &&
          b.enum.includes("false")
        );
      }),
    "GET /api/experimental/job 'descendants' query param missing 'true'/'false' enum",
  );

  const deleteFormOp = assertPathOperation(
    doc,
    "/api/session/{sessionID}/form/{formID}",
    "delete",
  );
  const deleteFormMsgParam = (
    Array.isArray(deleteFormOp.parameters) ? deleteFormOp.parameters : []
  )
    .map((p) => openApiJsonSchemaZ.safeParse(p))
    .find((r) => r.success && r.data.name === "message")?.data;
  assert.ok(
    deleteFormMsgParam !== undefined && deleteFormMsgParam.in === "query",
    "DELETE /api/session/{sessionID}/form/{formID} missing 'message' query param",
  );

  const getJsonRequestSchema = (
    op: OpenApiJsonSchema,
    label: string,
  ): OpenApiJsonSchema => {
    const body = asOpenApiSchema(op.requestBody, `${label}.requestBody`);
    const contentMap = asRecord(body.content);
    const appJson = asOpenApiSchema(
      contentMap["application/json"],
      `${label}.application/json`,
    );
    return asOpenApiSchema(appJson.schema, `${label}.schema`);
  };

  assertObjectHasProperties(
    doc,
    getJsonRequestSchema(
      assertPathOperation(doc, "/api/session", "post"),
      "POST /api/session",
    ),
    ["model", "location", "permissions"],
    "POST /api/session (opencode-adapter.ts)",
  );
  assertObjectHasProperties(
    doc,
    getJsonRequestSchema(
      assertPathOperation(doc, "/api/session/{sessionID}/prompt", "post"),
      "POST /prompt",
    ),
    ["text"],
    "POST /api/session/{sessionID}/prompt (opencode-adapter.ts)",
  );
  assertObjectHasProperties(
    doc,
    getJsonRequestSchema(
      assertPathOperation(
        doc,
        "/api/session/{sessionID}/permission/{requestID}/reply",
        "post",
      ),
      "POST /permission/reply",
    ),
    ["decision", "message"],
    "POST permission reply (opencode-adapter.ts)",
  );

  const modelInfo = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Model.Info" },
    "Model.Info",
  );
  assertObjectRequired(
    doc,
    modelInfo,
    ["id", "modelID", "providerID", "enabled"],
    "Model.Info (opencode-protocol.ts)",
  );
  assertObjectHasProperties(
    doc,
    modelInfo,
    ["name", "type", "variants", "cost", "status"],
    "Model.Info (opencode-protocol.ts)",
  );
  const modelTypeSchema = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Model.Type" },
    "Model.Type",
  );
  assert.ok(
    Array.isArray(modelTypeSchema.anyOf) &&
      modelTypeSchema.anyOf.some((b) => {
        const e = asRecord(b).enum;
        return Array.isArray(e) && e.includes("chat");
      }),
    "Model.Type union missing 'chat'",
  );
  assertObjectHasProperties(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Model.Variant" },
      "Model.Variant",
    ),
    ["id"],
    "Model.Variant (opencode-protocol.ts)",
  );
  const modelCostSchema = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Model.Cost" },
    "Model.Cost",
  );
  assertObjectRequired(
    doc,
    modelCostSchema,
    ["input", "output"],
    "Model.Cost (opencode-protocol.ts)",
  );
  assertObjectHasProperties(
    doc,
    modelCostSchema,
    ["cache"],
    "Model.Cost (opencode-protocol.ts)",
  );
  assertObjectHasProperties(
    doc,
    asOpenApiSchema(
      asRecord(modelCostSchema.properties).cache,
      "Model.Cost.cache",
    ),
    ["read", "write"],
    "Model.Cost.cache (opencode-protocol.ts)",
  );
  assertObjectHasProperties(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Model.Ref" },
      "Model.Ref",
    ),
    ["providerID", "id", "variant"],
    "Model.Ref (opencode-protocol.ts)",
  );
  assertObjectHasProperties(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Provider.Info" },
      "Provider.Info",
    ),
    ["id", "integrationID", "activation"],
    "Provider.Info (opencode-protocol.ts)",
  );

  const sessionInfoSchema = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.Info" },
    "Session.Info",
  );
  assertObjectHasProperties(
    doc,
    sessionInfoSchema,
    ["id", "parentID", "model", "location", "outcome"],
    "Session.Info (opencode-protocol.ts)",
  );
  const outcomeSchema = asOpenApiSchema(
    asRecord(sessionInfoSchema.properties).outcome,
    "Session.Info.outcome",
  );
  assertExactEnumSet(
    Array.isArray(outcomeSchema.enum) ? outcomeSchema.enum : undefined,
    ["succeeded", "failed", "interrupted"],
    "Session.Info.outcome",
    "opencode-adapter.ts / opencode-protocol.ts",
  );

  const getJson200Schema = (
    op: OpenApiJsonSchema,
    label: string,
  ): OpenApiJsonSchema => {
    const responses = asRecord(op.responses);
    const okResp = resolveSchemaRef(doc, responses["200"], `${label}.200`);
    const contentMap = asRecord(okResp.content);
    const appJson = asOpenApiSchema(
      contentMap["application/json"],
      `${label}.200.json`,
    );
    return resolveSchemaRef(doc, appJson.schema, `${label}.200.schema`);
  };

  assertObjectRequired(
    doc,
    getJson200Schema(
      assertPathOperation(doc, "/api/info", "get"),
      "GET /api/info",
    ),
    ["version", "pid"],
    "ServerInfo (opencode-protocol.ts)",
  );
  assertObjectRequired(
    doc,
    getJson200Schema(
      assertPathOperation(doc, "/api/plugin", "get"),
      "GET /api/plugin",
    ),
    ["data"],
    "GET /api/plugin",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Plugin.Info" },
      "Plugin.Info",
    ),
    ["state"],
    "Plugin.Info (opencode-protocol.ts)",
  );
  const pluginState = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Plugin.State" },
    "Plugin.State",
  );
  const pluginStatuses = new Set(
    (Array.isArray(pluginState.anyOf) ? pluginState.anyOf : [])
      .map((b) => asRecord(asRecord(asRecord(b).properties).status).enum)
      .flatMap((e) => (Array.isArray(e) ? e : []))
      .filter((v): v is string => typeof v === "string"),
  );
  assert.ok(pluginStatuses.has("active"));
  assert.ok(pluginStatuses.has("failed"));

  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Location.PublicRef" },
      "Location.PublicRef",
    ),
    ["directory"],
    "Location.PublicRef",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Permission.Rule" },
      "Permission.Rule",
    ),
    ["action", "resource", "effect"],
    "Permission.Rule",
  );
  assertEnumIncludes(
    Array.isArray(
      resolveSchemaRef(
        doc,
        { $ref: "#/components/schemas/Permission.Effect" },
        "Permission.Effect",
      ).enum,
    )
      ? (resolveSchemaRef(
          doc,
          { $ref: "#/components/schemas/Permission.Effect" },
          "Permission.Effect",
        ).enum as readonly unknown[])
      : undefined,
    ["allow", "deny"],
    "Permission.Effect",
    "opencode-adapter.ts",
  );
  assertEnumIncludes(
    Array.isArray(
      resolveSchemaRef(
        doc,
        { $ref: "#/components/schemas/Permission.Reply" },
        "Permission.Reply",
      ).enum,
    )
      ? (resolveSchemaRef(
          doc,
          { $ref: "#/components/schemas/Permission.Reply" },
          "Permission.Reply",
        ).enum as readonly unknown[])
      : undefined,
    ["once", "reject"],
    "Permission.Reply",
    "opencode-adapter.ts",
  );

  assertObjectHasProperties(
    doc,
    getJson200Schema(
      assertPathOperation(doc, "/api/session/{sessionID}/prompt", "post"),
      "POST /prompt",
    ),
    ["data"],
    "POST /prompt.200",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Inbox.User" },
      "Session.Inbox.User",
    ),
    ["id", "sessionID"],
    "Session.Inbox.User",
  );
  const inboxInfo = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.Inbox.Info" },
    "Session.Inbox.Info",
  );
  assert.ok(Array.isArray(inboxInfo.anyOf) && inboxInfo.anyOf.length > 0);
  for (const branch of inboxInfo.anyOf) {
    assertObjectRequired(
      doc,
      resolveSchemaRef(doc, branch, "Session.Inbox.Info.branch"),
      ["id", "type"],
      "Session.Inbox.Info.branch",
    );
  }
  const inboxItem = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.Inbox.Item" },
    "Session.Inbox.Item",
  );
  const inboxItemTypes = new Set(
    (Array.isArray(inboxItem.anyOf) ? inboxItem.anyOf : [])
      .map((b) => asRecord(asRecord(asRecord(b).properties).type).enum)
      .flatMap((e) => (Array.isArray(e) ? e : []))
      .filter((v): v is string => typeof v === "string"),
  );
  assert.ok(inboxItemTypes.has("user"));
  assert.ok(inboxItemTypes.has("synthetic"));

  assertObjectRequired(
    doc,
    getJson200Schema(
      assertPathOperation(doc, "/api/session/{sessionID}/interrupt", "post"),
      "POST /interrupt",
    ),
    ["interrupted"],
    "SessionInterruptResponse",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Job.Subagent" },
      "Job.Subagent",
    ),
    ["kind", "id", "sessionID", "status", "childSessionID"],
    "Job.Subagent",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Job.Shell" },
      "Job.Shell",
    ),
    ["kind", "id", "sessionID", "status", "shellID"],
    "Job.Shell",
  );

  assertObjectRequired(
    doc,
    getJson200Schema(
      assertPathOperation(doc, "/api/session/{sessionID}/message", "get"),
      "GET /message",
    ),
    ["data"],
    "SessionMessagesResponse",
  );
  const assistantMsg = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.Message.Assistant" },
    "Session.Message.Assistant",
  );
  assertObjectRequired(
    doc,
    assistantMsg,
    ["id", "type", "content"],
    "Session.Message.Assistant",
  );
  assertObjectHasProperties(
    doc,
    assistantMsg,
    ["model", "finish", "cost", "tokens", "error"],
    "Session.Message.Assistant",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.Assistant.Text" },
      "Assistant.Text",
    ),
    ["type", "text"],
    "Assistant.Text",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.Assistant.Reasoning" },
      "Assistant.Reasoning",
    ),
    ["type", "text"],
    "Assistant.Reasoning",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.Assistant.Tool" },
      "Assistant.Tool",
    ),
    ["type", "id", "name", "state"],
    "Assistant.Tool",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.ToolState.Streaming" },
      "ToolState.Streaming",
    ),
    ["status", "input"],
    "ToolState.Streaming",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.ToolState.Running" },
      "ToolState.Running",
    ),
    ["status", "input", "metadata"],
    "ToolState.Running",
  );
  const completedToolState = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.Message.ToolState.Completed" },
    "ToolState.Completed",
  );
  assertObjectRequired(
    doc,
    completedToolState,
    ["status", "input", "content"],
    "ToolState.Completed",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/Session.Message.ToolState.Error" },
      "ToolState.Error",
    ),
    ["status", "input", "error"],
    "ToolState.Error",
  );
  const structuredErr = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/Session.StructuredError" },
    "Session.StructuredError",
  );
  assertObjectRequired(
    doc,
    structuredErr,
    ["type", "message"],
    "Session.StructuredError",
  );
  assertObjectHasProperties(
    doc,
    structuredErr,
    ["status", "retryAfterMs"],
    "Session.StructuredError",
  );

  // Follow $ref / anyOf dynamically instead of hardcoding OpenAPI conflict suffixes like `_1`.
  const contentItemsSchema = resolveSchemaRef(
    doc,
    asRecord(completedToolState.properties).content,
    "ToolState.Completed.content",
  );
  const contentItemUnion = resolveSchemaRef(
    doc,
    contentItemsSchema.items,
    "ToolState.Completed.content.items",
  );
  const contentBranches = [
    ...(Array.isArray(contentItemUnion.oneOf) ? contentItemUnion.oneOf : []),
    ...(Array.isArray(contentItemUnion.anyOf) ? contentItemUnion.anyOf : []),
  ].map((branch, idx) =>
    resolveSchemaRef(
      doc,
      branch,
      `ToolState.Completed.content.items[${String(idx)}]`,
    ),
  );
  const findContentBranch = (expectedType: string): OpenApiJsonSchema => {
    const match = contentBranches.find((branch) => {
      const typeEnum = asRecord(asRecord(branch.properties).type).enum;
      return Array.isArray(typeEnum) && typeEnum.includes(expectedType);
    });
    assert.ok(
      match !== undefined,
      `ToolState.Completed.content items missing branch with type='${expectedType}'`,
    );
    return match;
  };
  assertObjectRequired(
    doc,
    findContentBranch("text"),
    ["type", "text"],
    "ToolState.Completed.content[text]",
  );
  assertObjectRequired(
    doc,
    findContentBranch("file"),
    ["type", "uri", "mime"],
    "ToolState.Completed.content[file]",
  );

  const usageInfo = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/UsageLimits.Info" },
    "UsageLimits.Info",
  );
  assertObjectHasProperties(
    doc,
    usageInfo,
    ["go"],
    "UsageLimits.Info (opencode-protocol.ts)",
  );
  assertObjectRequired(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/UsageLimits.Go" },
      "UsageLimits.Go",
    ),
    ["rolling", "weekly", "monthly"],
    "UsageLimits.Go",
  );
  assertObjectHasProperties(
    doc,
    resolveSchemaRef(
      doc,
      { $ref: "#/components/schemas/UsageLimits.Meter" },
      "UsageLimits.Meter",
    ),
    ["percent", "limited", "resetsAt"],
    "UsageLimits.Meter",
  );

  // Validate consumed V2Event union event types & payload shapes.
  const eventTypes = new Set<string>();
  const collectEventTypes = (rawUnion: unknown, unionLabel: string): void => {
    const resolvedUnion = resolveSchemaRef(doc, rawUnion, unionLabel);
    const branches = [
      ...(Array.isArray(resolvedUnion.oneOf) ? resolvedUnion.oneOf : []),
      ...(Array.isArray(resolvedUnion.anyOf) ? resolvedUnion.anyOf : []),
    ];
    for (const rawBranch of branches) {
      const resolved = resolveSchemaRef(doc, rawBranch, `${unionLabel}.branch`);
      if (Array.isArray(resolved.oneOf) || Array.isArray(resolved.anyOf)) {
        collectEventTypes(resolved, `${unionLabel}.nested`);
      }
      const props = asRecord(resolved.properties);
      const typeProp = z
        .looseObject({ enum: z.array(z.unknown()).optional() })
        .safeParse(props.type);
      if (typeProp.success) {
        for (const val of typeProp.data.enum ?? []) {
          if (typeof val === "string") {
            eventTypes.add(val);
          }
        }
      }
    }
  };
  collectEventTypes({ $ref: "#/components/schemas/V2Event" }, "V2Event");
  const serverConnected = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/V2Event.server.connected" },
    "V2Event.server.connected",
  );
  const connectedTypeProp = z
    .looseObject({ enum: z.array(z.unknown()).optional() })
    .safeParse(asRecord(serverConnected.properties).type);
  if (connectedTypeProp.success) {
    for (const val of connectedTypeProp.data.enum ?? []) {
      if (typeof val === "string") {
        eventTypes.add(val);
      }
    }
  }

  for (const requiredEvent of [
    "server.connected",
    "plugin.updated",
    "model.updated",
    "provider.updated",
    "integration.updated",
    "credential.updated",
    "credential.switched",
    "models-dev.refreshed",
    "config.updated",
    "session.created",
    "session.inbox.enqueued",
    "session.inbox.delivered",
    "session.inbox.cancelled",
    "session.execution.started",
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
    "session.step.started",
    "session.step.ended",
    "session.step.failed",
    "session.reasoning.delta",
    "session.reasoning.ended",
    "session.text.delta",
    "session.text.ended",
    "session.tool.input.started",
    "session.tool.input.delta",
    "session.tool.input.ended",
    "session.tool.called",
    "session.tool.progress",
    "session.tool.success",
    "session.tool.failed",
    "session.retry.scheduled",
    "experimental.job.updated",
    "permission.asked",
    "form.created",
  ]) {
    assert.ok(
      eventTypes.has(requiredEvent),
      `V2Event union missing required event '${requiredEvent}' consumed by opencode-adapter.ts`,
    );
  }

  const eventDataContracts: Readonly<Record<string, readonly string[]>> = {
    "session.created": ["sessionID", "parentID"],
    "experimental.job.updated": ["info"],
    "permission.asked": ["id", "sessionID", "action", "resources"],
    "form.created": ["form"],
    "session.inbox.enqueued": ["sessionID", "inboxID", "item"],
    "session.inbox.delivered": ["sessionID", "inboxID"],
    "session.inbox.cancelled": ["sessionID", "inboxID"],
    "session.execution.started": ["sessionID"],
    "session.execution.succeeded": ["sessionID"],
    "session.execution.failed": ["sessionID", "error"],
    "session.execution.interrupted": ["sessionID", "reason"],
    "session.step.started": [
      "sessionID",
      "assistantMessageID",
      "model",
      "agent",
      "started",
    ],
    "session.step.ended": [
      "sessionID",
      "assistantMessageID",
      "finish",
      "cost",
      "tokens",
    ],
    "session.step.failed": [
      "sessionID",
      "assistantMessageID",
      "error",
      "cost",
      "tokens",
      "finish",
    ],
    "session.reasoning.delta": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "delta",
    ],
    "session.reasoning.ended": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "text",
    ],
    "session.text.delta": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "delta",
    ],
    "session.text.ended": [
      "sessionID",
      "assistantMessageID",
      "ordinal",
      "text",
    ],
    "session.tool.input.started": [
      "sessionID",
      "assistantMessageID",
      "id",
      "name",
    ],
    "session.tool.input.delta": [
      "sessionID",
      "assistantMessageID",
      "id",
      "delta",
    ],
    "session.tool.input.ended": [
      "sessionID",
      "assistantMessageID",
      "id",
      "text",
    ],
    "session.tool.called": [
      "sessionID",
      "assistantMessageID",
      "id",
      "input",
      "executed",
    ],
    "session.tool.progress": [
      "sessionID",
      "assistantMessageID",
      "id",
      "metadata",
    ],
    "session.tool.success": [
      "sessionID",
      "assistantMessageID",
      "id",
      "content",
      "metadata",
    ],
    "session.tool.failed": [
      "sessionID",
      "assistantMessageID",
      "id",
      "error",
      "content",
      "metadata",
    ],
    "session.retry.scheduled": [
      "sessionID",
      "assistantMessageID",
      "attempt",
      "at",
      "error",
    ],
  };

  for (const [eventName, expectedProps] of Object.entries(eventDataContracts)) {
    const evSchema = resolveSchemaRef(
      doc,
      { $ref: `#/components/schemas/${eventName}` },
      eventName,
    );
    const dataSchema = asOpenApiSchema(
      asRecord(evSchema.properties).data,
      `${eventName}.data`,
    );
    assertObjectHasProperties(
      doc,
      dataSchema,
      expectedProps,
      `${eventName}.data`,
    );
  }

  // Follow form.created.data.form $ref dynamically instead of hardcoding `Form.Info_1`.
  const formCreatedEvent = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/form.created" },
    "form.created",
  );
  const formCreatedData = asOpenApiSchema(
    asRecord(formCreatedEvent.properties).data,
    "form.created.data",
  );
  const formInfoSchema = resolveSchemaRef(
    doc,
    asRecord(formCreatedData.properties).form,
    "form.created.data.form",
  );
  assertObjectRequired(
    doc,
    formInfoSchema,
    ["id", "sessionID"],
    "form.created.data.form (opencode-adapter.ts)",
  );

  const stepEnded = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/session.step.ended" },
    "session.step.ended",
  );
  assertObjectRequired(
    doc,
    asOpenApiSchema(
      asRecord(stepEnded.properties).data,
      "session.step.ended.data",
    ),
    ["sessionID", "assistantMessageID", "finish", "cost", "tokens"],
    "session.step.ended.data",
  );
  const tokenSchema = resolveSchemaRef(
    doc,
    { $ref: "#/components/schemas/TokenUsage.Info" },
    "TokenUsage.Info",
  );
  assertObjectRequired(
    doc,
    tokenSchema,
    ["input", "output", "reasoning", "cache"],
    "TokenUsage.Info",
  );
  assertObjectRequired(
    doc,
    asOpenApiSchema(asRecord(tokenSchema.properties).cache, "TokenUsage.cache"),
    ["read", "write"],
    "TokenUsage.Info.cache",
  );
}

/**
 * Validates ACP `initialize` results strictly on the capabilities Star invokes:
 * protocol version 1 and at least one cold-restore RPC (`session/resume` or
 * `session/load`). Unused optional capabilities (`list`, `fork`, `close`) are
 * verified as booleans without blocking upgrades when absent.
 */
export function assertAcpInitializeCompatible(
  rawInit: unknown,
  expectedHarnessVersion?: string,
): AcpInitializeInfo {
  const init = parseAcpInitializeResult(rawInit);
  assert.equal(
    init.protocolVersion,
    ACP_PROTOCOL_VERSION,
    `Expected ACP protocolVersion ${String(ACP_PROTOCOL_VERSION)}, got ${String(init.protocolVersion)}`,
  );
  if (expectedHarnessVersion !== undefined) {
    assert.equal(init.harnessVersion, expectedHarnessVersion);
  }
  assert.equal(
    init.capabilities.supportsResume || init.capabilities.supportsLoadSession,
    true,
    "ACP initialize must declare session/resume or loadSession capability for cold session restore",
  );
  assert.equal(typeof init.capabilities.supportsClose, "boolean");
  assert.equal(typeof init.capabilities.supportsList, "boolean");
  assert.equal(typeof init.capabilities.supportsFork, "boolean");
  return init;
}
