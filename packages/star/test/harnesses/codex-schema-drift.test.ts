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

void describe("S3 Codex static JSON schema drift check", () => {
  void it("fails explicitly when the pinned codex binary is missing or version-mismatched", async () => {
    assert.throws(
      () => assertPinnedCodexBinary("/tmp/star-nonexistent-codex-bin"),
      /not found on PATH/u,
    );

    await withPackageTempDir("codex-mismatch-", (binDir) => {
      const fakeCodex = path.join(binDir, "codex");
      writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex-cli 0.0.1'\n", "utf8");
      chmodSync(fakeCodex, 0o755);
      assert.throws(
        () => assertPinnedCodexBinary(binDir),
        /Codex binary version mismatch/u,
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
      const serverNotif = readSchema(
        path.join(outDir, "ServerNotification.json"),
      );

      const clientMethods = new Set(
        collectDiscriminatorEnums(clientReq, "method"),
      );
      for (const method of [
        "initialize",
        "model/list",
        "thread/start",
        "thread/resume",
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
        "error",
        "thread/tokenUsage/updated",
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
      const initResp = readSchema(
        path.join(outDir, "v1", "InitializeResponse.json"),
      );
      assertHasRequired(
        initResp,
        ["userAgent", "codexHome"],
        "v1/InitializeResponse",
      );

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

      // turn/start & turn/interrupt & turn/completed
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
      assert.deepStrictEqual(turnCompleted.definitions?.TurnStatus?.enum, [
        "completed",
        "interrupted",
        "failed",
        "inProgress",
      ]);

      // item/*
      const itemStarted = readSchema(
        path.join(outDir, "v2", "ItemStartedNotification.json"),
      );
      assertHasRequired(
        itemStarted,
        ["item", "threadId", "turnId"],
        "v2/ItemStartedNotification",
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
        ["primary", "secondary", "limitId", "planType", "rateLimitReachedType"],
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
