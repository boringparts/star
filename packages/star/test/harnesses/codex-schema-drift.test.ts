import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import {
  assertPinnedCodexBinary,
  withPackageTempDir,
} from "../support/codex-test-env.ts";

type JsonSchemaObject = {
  readonly properties?: Readonly<Record<string, unknown>> | undefined;
  readonly required?: readonly string[] | undefined;
  readonly definitions?: Readonly<Record<string, JsonSchemaObject>> | undefined;
  readonly oneOf?: readonly JsonSchemaObject[] | undefined;
  readonly anyOf?: readonly JsonSchemaObject[] | undefined;
  readonly enum?: readonly unknown[] | undefined;
};

const jsonSchemaObjectSchema: z.ZodType<JsonSchemaObject> = z.lazy(() =>
  z.looseObject({
    properties: z.record(z.string(), z.unknown()).optional(),
    required: z.array(z.string()).optional(),
    definitions: z.record(z.string(), jsonSchemaObjectSchema).optional(),
    oneOf: z.array(jsonSchemaObjectSchema).optional(),
    anyOf: z.array(jsonSchemaObjectSchema).optional(),
    enum: z.array(z.unknown()).optional(),
  }),
);

function readSchema(filePath: string): JsonSchemaObject {
  assert.ok(
    existsSync(filePath),
    `Expected generated schema file: ${filePath}`,
  );
  return jsonSchemaObjectSchema.parse(
    JSON.parse(readFileSync(filePath, "utf8")),
  );
}

function collectDiscriminatorEnums(
  schema: JsonSchemaObject,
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

function collectEnumValues(
  schema: JsonSchemaObject | undefined,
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
  schema: JsonSchemaObject,
  propertyName: string,
  expectedValue: string,
): JsonSchemaObject {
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
  schema: JsonSchemaObject,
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
  schema: JsonSchemaObject,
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

void describe("Codex JSON schema compatibility", () => {
  void it("fails explicitly when the pinned codex binary is missing or version-mismatched", async () => {
    assert.throws(
      () => assertPinnedCodexBinary("/tmp/star-nonexistent-codex-bin"),
      /Isolated verification harness 'codex'.*missing.*setup:verification-env/u,
    );

    await withPackageTempDir("codex-mismatch-", (binDir) => {
      const fakeCodex = path.join(binDir, "codex");
      writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex-cli 0.0.1'\n", "utf8");
      chmodSync(fakeCodex, 0o755);
      assert.throws(
        () => assertPinnedCodexBinary(binDir),
        /Isolated verification harness 'codex' version mismatch.*setup:verification-env/u,
      );
    });
  });

  void it("verifies pinned codex version and validates all depended request & notification schemas", async () => {
    const { executable } = assertPinnedCodexBinary();

    await withPackageTempDir("codex-schema-", (outDir) => {
      execFileSync(
        executable,
        ["app-server", "generate-json-schema", "--out", outDir],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        },
      );

      const clientReq = readSchema(path.join(outDir, "ClientRequest.json"));
      const clientNotif = readSchema(
        path.join(outDir, "ClientNotification.json"),
      );
      const serverNotif = readSchema(
        path.join(outDir, "ServerNotification.json"),
      );

      const clientMethods = new Set(
        collectDiscriminatorEnums(clientReq, "method"),
      );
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
          `ClientRequest schema missing method '${method}'`,
        );
      }

      const clientNotifMethods = new Set(
        collectDiscriminatorEnums(clientNotif, "method"),
      );
      assert.ok(
        clientNotifMethods.has("initialized"),
        "ClientNotification schema missing method 'initialized'",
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
          `ServerNotification schema missing method '${method}'`,
        );
      }

      // initialize
      const initParams = readSchema(
        path.join(outDir, "v1", "InitializeParams.json"),
      );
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
      const initResp = readSchema(
        path.join(outDir, "v1", "InitializeResponse.json"),
      );
      assertHasRequired(
        initResp,
        ["userAgent", "codexHome"],
        "v1/InitializeResponse",
      );

      // config/read
      const configReadParams = readSchema(
        path.join(outDir, "v2", "ConfigReadParams.json"),
      );
      assertHasProperties(
        configReadParams,
        ["cwd", "includeLayers"],
        "v2/ConfigReadParams",
      );
      const configReadResp = readSchema(
        path.join(outDir, "v2", "ConfigReadResponse.json"),
      );
      assertHasRequired(configReadResp, ["config"], "v2/ConfigReadResponse");
      const configDef = configReadResp.definitions?.Config;
      assert.ok(configDef !== undefined, "Config definition missing");
      assertHasProperties(configDef, ["model_provider"], "Config");

      // model/list
      const modelListParams = readSchema(
        path.join(outDir, "v2", "ModelListParams.json"),
      );
      assertHasProperties(
        modelListParams,
        ["cursor", "includeHidden", "limit", "modelProvider"],
        "v2/ModelListParams",
      );
      const modelListResp = readSchema(
        path.join(outDir, "v2", "ModelListResponse.json"),
      );
      assertHasRequired(modelListResp, ["data"], "v2/ModelListResponse");
      assertHasProperties(
        modelListResp,
        ["nextCursor"],
        "v2/ModelListResponse",
      );
      const modelDef = modelListResp.definitions?.Model;
      assert.ok(modelDef !== undefined, "Model definition missing");
      assertHasRequired(
        modelDef,
        [
          "id",
          "model",
          "displayName",
          "hidden",
          "supportedReasoningEfforts",
          "defaultReasoningEffort",
        ],
        "Model",
      );
      const effortOptDef = modelListResp.definitions?.ReasoningEffortOption;
      assert.ok(effortOptDef !== undefined);
      assertHasRequired(
        effortOptDef,
        ["reasoningEffort"],
        "ReasoningEffortOption",
      );

      // thread/start & thread/resume
      const threadStartParams = readSchema(
        path.join(outDir, "v2", "ThreadStartParams.json"),
      );
      assertHasProperties(
        threadStartParams,
        ["cwd", "model", "approvalPolicy", "sandbox"],
        "v2/ThreadStartParams",
      );
      const sandboxMode = threadStartParams.definitions?.SandboxMode;
      assert.ok(
        sandboxMode?.enum?.includes("danger-full-access"),
        "SandboxMode must include danger-full-access",
      );
      const threadStartResp = readSchema(
        path.join(outDir, "v2", "ThreadStartResponse.json"),
      );
      assertHasRequired(
        threadStartResp,
        ["thread", "model", "modelProvider", "approvalPolicy", "sandbox"],
        "v2/ThreadStartResponse",
      );
      assertHasProperties(
        threadStartResp,
        ["reasoningEffort"],
        "v2/ThreadStartResponse",
      );
      const threadDef = threadStartResp.definitions?.Thread;
      assert.ok(threadDef !== undefined);
      assertHasRequired(
        threadDef,
        ["id", "cliVersion", "cwd", "modelProvider"],
        "Thread",
      );

      const threadResumeParams = readSchema(
        path.join(outDir, "v2", "ThreadResumeParams.json"),
      );
      assertHasRequired(
        threadResumeParams,
        ["threadId"],
        "v2/ThreadResumeParams",
      );
      assertHasProperties(
        threadResumeParams,
        ["cwd", "model", "approvalPolicy", "sandbox", "excludeTurns"],
        "v2/ThreadResumeParams",
      );
      const threadResumeResp = readSchema(
        path.join(outDir, "v2", "ThreadResumeResponse.json"),
      );
      assertHasRequired(
        threadResumeResp,
        ["thread", "model", "modelProvider"],
        "v2/ThreadResumeResponse",
      );
      assertHasProperties(
        threadResumeResp,
        ["reasoningEffort"],
        "v2/ThreadResumeResponse",
      );
      const resumeThreadDef = threadResumeResp.definitions?.Thread;
      assert.ok(resumeThreadDef !== undefined);
      assertHasRequired(
        resumeThreadDef,
        ["id", "cliVersion", "cwd", "modelProvider"],
        "ThreadResumeResponse.Thread",
      );

      // thread/read (used for crash/unknown turn recovery)
      const threadReadParams = readSchema(
        path.join(outDir, "v2", "ThreadReadParams.json"),
      );
      assertHasRequired(threadReadParams, ["threadId"], "v2/ThreadReadParams");
      assertHasProperties(
        threadReadParams,
        ["includeTurns"],
        "v2/ThreadReadParams",
      );
      const threadReadResp = readSchema(
        path.join(outDir, "v2", "ThreadReadResponse.json"),
      );
      assertHasRequired(threadReadResp, ["thread"], "v2/ThreadReadResponse");
      const readThreadDef = threadReadResp.definitions?.Thread;
      assert.ok(readThreadDef !== undefined);
      assertHasRequired(
        readThreadDef,
        ["id", "cliVersion", "cwd", "modelProvider", "turns"],
        "ThreadReadResponse.Thread",
      );
      assertHasProperties(
        readThreadDef,
        ["model", "reasoningEffort"],
        "ThreadReadResponse.Thread",
      );
      const readTurnDef = threadReadResp.definitions?.Turn;
      assert.ok(readTurnDef !== undefined);
      assertHasRequired(
        readTurnDef,
        ["id", "items", "status"],
        "ThreadReadResponse.Turn",
      );
      assertHasProperties(
        readTurnDef,
        ["completedAt", "durationMs", "error"],
        "ThreadReadResponse.Turn",
      );

      // turn/start & turn/interrupt & turn/started & turn/completed
      const turnStartParams = readSchema(
        path.join(outDir, "v2", "TurnStartParams.json"),
      );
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
      assert.ok(
        sandboxPolicyDef !== undefined,
        "SandboxPolicy definition missing",
      );
      const sandboxPolicyTypes = collectDiscriminatorEnums(
        sandboxPolicyDef,
        "type",
      );
      assert.ok(
        sandboxPolicyTypes.includes("dangerFullAccess"),
        "SandboxPolicy must include dangerFullAccess",
      );

      const turnStartResp = readSchema(
        path.join(outDir, "v2", "TurnStartResponse.json"),
      );
      assertHasRequired(turnStartResp, ["turn"], "v2/TurnStartResponse");
      const turnStartTurnDef = turnStartResp.definitions?.Turn;
      assert.ok(
        turnStartTurnDef !== undefined,
        "v2/TurnStartResponse.Turn missing",
      );
      assertHasRequired(
        turnStartTurnDef,
        ["id", "items", "status"],
        "v2/TurnStartResponse.Turn",
      );

      const turnInterruptParams = readSchema(
        path.join(outDir, "v2", "TurnInterruptParams.json"),
      );
      assertHasRequired(
        turnInterruptParams,
        ["threadId", "turnId"],
        "v2/TurnInterruptParams",
      );
      const turnInterruptResp = readSchema(
        path.join(outDir, "v2", "TurnInterruptResponse.json"),
      );
      assert.equal(
        turnInterruptResp.properties?.status,
        undefined,
        "turn/interrupt response must not expose a terminal turn status",
      );

      const turnStarted = readSchema(
        path.join(outDir, "v2", "TurnStartedNotification.json"),
      );
      assertHasRequired(
        turnStarted,
        ["threadId", "turn"],
        "v2/TurnStartedNotification",
      );
      const turnStartedTurnDef = turnStarted.definitions?.Turn;
      assert.ok(turnStartedTurnDef !== undefined);
      assertHasRequired(
        turnStartedTurnDef,
        ["id", "items", "status"],
        "TurnStartedNotification.Turn",
      );

      const turnCompleted = readSchema(
        path.join(outDir, "v2", "TurnCompletedNotification.json"),
      );
      assertHasRequired(
        turnCompleted,
        ["threadId", "turn"],
        "v2/TurnCompletedNotification",
      );
      const turnDef = turnCompleted.definitions?.Turn;
      assert.ok(turnDef !== undefined);
      assertHasRequired(turnDef, ["id", "items", "status"], "Turn");
      assertHasProperties(turnDef, ["itemsView", "error"], "Turn");
      const turnItemsViewValues = collectEnumValues(
        turnCompleted.definitions?.TurnItemsView,
      );
      assert.ok(
        turnItemsViewValues.includes("notLoaded"),
        "TurnItemsView must include 'notLoaded'",
      );
      assert.deepStrictEqual(turnCompleted.definitions?.TurnStatus?.enum, [
        "completed",
        "interrupted",
        "failed",
        "inProgress",
      ]);

      // Consumed streaming delta / plan / diff / settings / reroute notifications
      const turnPlanUpdated = readSchema(
        path.join(outDir, "v2", "TurnPlanUpdatedNotification.json"),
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

      const turnDiffUpdated = readSchema(
        path.join(outDir, "v2", "TurnDiffUpdatedNotification.json"),
      );
      assertHasRequired(
        turnDiffUpdated,
        ["diff", "threadId", "turnId"],
        "v2/TurnDiffUpdatedNotification",
      );

      const agentMsgDelta = readSchema(
        path.join(outDir, "v2", "AgentMessageDeltaNotification.json"),
      );
      assertHasRequired(
        agentMsgDelta,
        ["delta", "itemId", "threadId", "turnId"],
        "v2/AgentMessageDeltaNotification",
      );

      const planDelta = readSchema(
        path.join(outDir, "v2", "PlanDeltaNotification.json"),
      );
      assertHasRequired(
        planDelta,
        ["delta", "itemId", "threadId", "turnId"],
        "v2/PlanDeltaNotification",
      );

      const reasoningSummaryDelta = readSchema(
        path.join(outDir, "v2", "ReasoningSummaryTextDeltaNotification.json"),
      );
      assertHasRequired(
        reasoningSummaryDelta,
        ["delta", "itemId", "summaryIndex", "threadId", "turnId"],
        "v2/ReasoningSummaryTextDeltaNotification",
      );

      const reasoningTextDelta = readSchema(
        path.join(outDir, "v2", "ReasoningTextDeltaNotification.json"),
      );
      assertHasRequired(
        reasoningTextDelta,
        ["contentIndex", "delta", "itemId", "threadId", "turnId"],
        "v2/ReasoningTextDeltaNotification",
      );

      const cmdOutputDelta = readSchema(
        path.join(outDir, "v2", "CommandExecutionOutputDeltaNotification.json"),
      );
      assertHasRequired(
        cmdOutputDelta,
        ["delta", "itemId", "threadId", "turnId"],
        "v2/CommandExecutionOutputDeltaNotification",
      );

      const fileChangePatchUpdated = readSchema(
        path.join(outDir, "v2", "FileChangePatchUpdatedNotification.json"),
      );
      assertHasRequired(
        fileChangePatchUpdated,
        ["changes", "itemId", "threadId", "turnId"],
        "v2/FileChangePatchUpdatedNotification",
      );

      const fileChangeOutputDelta = readSchema(
        path.join(outDir, "v2", "FileChangeOutputDeltaNotification.json"),
      );
      assertHasRequired(
        fileChangeOutputDelta,
        ["delta", "itemId", "threadId", "turnId"],
        "v2/FileChangeOutputDeltaNotification",
      );

      const threadSettingsUpdated = readSchema(
        path.join(outDir, "v2", "ThreadSettingsUpdatedNotification.json"),
      );
      assertHasRequired(
        threadSettingsUpdated,
        ["threadId", "threadSettings"],
        "v2/ThreadSettingsUpdatedNotification",
      );
      const threadSettingsDef =
        threadSettingsUpdated.definitions?.ThreadSettings;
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

      const modelRerouted = readSchema(
        path.join(outDir, "v2", "ModelReroutedNotification.json"),
      );
      assertHasRequired(
        modelRerouted,
        ["fromModel", "reason", "threadId", "toModel", "turnId"],
        "v2/ModelReroutedNotification",
      );

      // item/* & ThreadItem variants internal fields
      const itemStarted = readSchema(
        path.join(outDir, "v2", "ItemStartedNotification.json"),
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

      const itemCompleted = readSchema(
        path.join(outDir, "v2", "ItemCompletedNotification.json"),
      );
      assertHasRequired(
        itemCompleted,
        ["item", "threadId", "turnId"],
        "v2/ItemCompletedNotification",
      );
      const threadItemDef = itemCompleted.definitions?.ThreadItem;
      assert.ok(threadItemDef !== undefined);
      const itemTypes = new Set(
        collectDiscriminatorEnums(threadItemDef, "type"),
      );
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
          `ThreadItem missing variant '${itemType}'`,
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

      const mcpItem = findOneOfBranchByType(
        threadItemDef,
        "type",
        "mcpToolCall",
      );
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
      const errorNotif = readSchema(
        path.join(outDir, "v2", "ErrorNotification.json"),
      );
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

      // thread/tokenUsage/updated (5-dim + total)
      const tokenUsageNotif = readSchema(
        path.join(outDir, "v2", "ThreadTokenUsageUpdatedNotification.json"),
      );
      assertHasRequired(
        tokenUsageNotif,
        ["threadId", "turnId", "tokenUsage"],
        "v2/ThreadTokenUsageUpdatedNotification",
      );
      const threadTokenUsage = tokenUsageNotif.definitions?.ThreadTokenUsage;
      assert.ok(threadTokenUsage !== undefined);
      assertHasRequired(
        threadTokenUsage,
        ["last", "total"],
        "ThreadTokenUsage",
      );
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
      const accParams = readSchema(
        path.join(outDir, "v2", "GetAccountParams.json"),
      );
      assertHasProperties(accParams, ["refreshToken"], "v2/GetAccountParams");
      const accResp = readSchema(
        path.join(outDir, "v2", "GetAccountResponse.json"),
      );
      assertHasRequired(
        accResp,
        ["requiresOpenaiAuth"],
        "v2/GetAccountResponse",
      );
      assertHasProperties(accResp, ["account"], "v2/GetAccountResponse");

      const rlResp = readSchema(
        path.join(outDir, "v2", "GetAccountRateLimitsResponse.json"),
      );
      assertHasRequired(
        rlResp,
        ["rateLimits"],
        "v2/GetAccountRateLimitsResponse",
      );
      assertHasProperties(
        rlResp,
        ["rateLimitsByLimitId", "ordinaryUsageAllowed"],
        "v2/GetAccountRateLimitsResponse",
      );
      const rlSnapshot = rlResp.definitions?.RateLimitSnapshot;
      assert.ok(rlSnapshot !== undefined);
      assertHasProperties(
        rlSnapshot,
        [
          "primary",
          "secondary",
          "limitId",
          "limitName",
          "planType",
          "rateLimitReachedType",
          "credits",
          "spendControlReached",
          "individualLimit",
          "normalModelSlug",
        ],
        "RateLimitSnapshot",
      );
      const rlWindow = rlResp.definitions?.RateLimitWindow;
      assert.ok(rlWindow !== undefined);
      assertHasProperties(
        rlWindow,
        ["usedPercent", "windowDurationMins", "resetsAt"],
        "RateLimitWindow",
      );

      const rlUpdated = readSchema(
        path.join(outDir, "v2", "AccountRateLimitsUpdatedNotification.json"),
      );
      assertHasRequired(
        rlUpdated,
        ["rateLimits"],
        "v2/AccountRateLimitsUpdatedNotification",
      );
    });
  });
});
