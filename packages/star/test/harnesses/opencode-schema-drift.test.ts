import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";

import { z } from "zod";

import { withPackageTempDir } from "../support/codex-test-env.ts";
import { assertPinnedOpenCodeBinary } from "../support/opencode-test-env.ts";

const openApiDocSchema = z.looseObject({
  openapi: z.string(),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.looseObject({
    schemas: z.record(z.string(), z.unknown()),
  }),
});

type OpenApiDoc = z.output<typeof openApiDocSchema>;
type JsonSchema = {
  readonly $ref?: unknown;
  readonly properties?: unknown;
  readonly required?: unknown;
  readonly oneOf?: unknown;
  readonly anyOf?: unknown;
  readonly style?: unknown;
  readonly schema?: unknown;
  readonly name?: unknown;
  readonly parameters?: unknown;
  readonly requestBody?: unknown;
  readonly content?: unknown;
  readonly enum?: unknown;
  readonly responses?: unknown;
};

const jsonSchemaZ = z.looseObject({
  $ref: z.unknown().optional(),
  properties: z.unknown().optional(),
  required: z.unknown().optional(),
  oneOf: z.unknown().optional(),
  anyOf: z.unknown().optional(),
  style: z.unknown().optional(),
  schema: z.unknown().optional(),
  name: z.unknown().optional(),
  parameters: z.unknown().optional(),
  requestBody: z.unknown().optional(),
  content: z.unknown().optional(),
  enum: z.unknown().optional(),
  responses: z.unknown().optional(),
});

function asSchema(value: unknown, label: string): JsonSchema {
  const parsed = jsonSchemaZ.safeParse(value);
  assert.ok(
    parsed.success && !Array.isArray(value),
    `Expected object schema at ${label}`,
  );
  return parsed.data;
}

function resolveSchemaRef(
  doc: OpenApiDoc,
  raw: unknown,
  label: string,
): JsonSchema {
  let current = asSchema(raw, label);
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
    current = asSchema(target, name);
  }
  return current;
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  const parsed = z.record(z.string(), z.unknown()).safeParse(value);
  return parsed.success ? parsed.data : {};
}

function assertObjectHasProperties(
  doc: OpenApiDoc,
  schema: JsonSchema,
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
  schema: JsonSchema,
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
): JsonSchema {
  const pathEntry = doc.paths[apiPath];
  assert.ok(pathEntry !== undefined, `Missing OpenAPI path '${apiPath}'`);
  return asSchema(pathEntry[method], `${method.toUpperCase()} ${apiPath}`);
}

void describe("OpenCode OpenAPI schema compatibility", () => {
  void it(
    "fails explicitly when the pinned opencode binary is missing or version-mismatched",
    { timeout: 60_000 },
    async () => {
      assert.throws(
        () => assertPinnedOpenCodeBinary("/tmp/star-nonexistent-opencode-bin"),
        /Isolated verification harness 'opencode'.*missing.*setup:verification-env/u,
      );

      await withPackageTempDir("opencode-mismatch-", (binDir) => {
        const fakeOpenCode = path.join(binDir, "opencode");
        writeFileSync(
          fakeOpenCode,
          "#!/bin/sh\necho 'opencode v0.0.1'\n",
          "utf8",
        );
        chmodSync(fakeOpenCode, 0o755);
        assert.throws(
          () => assertPinnedOpenCodeBinary(binDir),
          /Isolated verification harness 'opencode' version mismatch.*setup:verification-env/u,
        );
      });
    },
  );

  void it(
    "verifies live /openapi.json contract across endpoints, query params, control APIs, usage limits, and V2Event types",
    { timeout: 60_000 },
    async () => {
      const { executable, version } = assertPinnedOpenCodeBinary();

      await withPackageTempDir("opencode-schema-", async (tempDir) => {
        const homeDir = path.join(tempDir, "home");
        const xdgData = path.join(tempDir, "xdg-data");
        const xdgConfig = path.join(tempDir, "xdg-config");
        const xdgState = path.join(tempDir, "xdg-state");
        const xdgCache = path.join(tempDir, "xdg-cache");
        for (const dir of [homeDir, xdgData, xdgConfig, xdgState, xdgCache]) {
          mkdirSync(dir, { recursive: true });
        }

        const password = "opencode-contract-password-entropy";
        const child = spawn(executable, ["serve", "--stdio", "--port", "0"], {
          cwd: tempDir,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: homeDir,
            XDG_DATA_HOME: xdgData,
            XDG_CONFIG_HOME: xdgConfig,
            XDG_STATE_HOME: xdgState,
            XDG_CACHE_HOME: xdgCache,
            OPENCODE_DB: ":memory:",
            OPENCODE_DISABLE_AUTOUPDATE: "1",
            OPENCODE_PASSWORD: password,
          },
        });

        const stderrChunks: string[] = [];
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderrChunks.push(chunk);
        });

        const exitPromise = new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>((resolve) => {
          child.once("exit", (code, signal) => {
            resolve({ code, signal });
          });
        });

        try {
          const baseUrl = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
              reject(
                new Error(
                  `Timed out waiting for opencode serve URL line. stderr=${stderrChunks.join("")}`,
                ),
              );
            }, 15_000);
            const rl = createInterface({ input: child.stdout });
            rl.once("line", (line) => {
              clearTimeout(timer);
              rl.close();
              try {
                const parsed = z
                  .object({ url: z.string().url() })
                  .parse(JSON.parse(line));
                resolve(parsed.url);
              } catch (err) {
                reject(err);
              }
            });
            child.once("exit", (code, signal) => {
              clearTimeout(timer);
              reject(
                new Error(
                  `opencode serve exited prematurely (${String(code)}/${String(signal)}). stderr=${stderrChunks.join("")}`,
                ),
              );
            });
          });

          const unauthRes = await fetch(`${baseUrl}/api/info`, {
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(
            unauthRes.status,
            401,
            "Expected OPENCODE_PASSWORD Basic Auth protection on /api/info",
          );

          const authHeader = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
          const infoRes = await fetch(`${baseUrl}/api/info`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(infoRes.status, 200);
          const infoJson = z
            .object({ version: z.string(), pid: z.number().int().positive() })
            .parse(await infoRes.json());
          assert.equal(infoJson.version, version);

          const openApiRes = await fetch(`${baseUrl}/openapi.json`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(openApiRes.status, 200);
          const doc = openApiDocSchema.parse(await openApiRes.json());
          assert.ok(
            doc.openapi.startsWith("3.1"),
            `Expected OpenAPI 3.1.x, got ${doc.openapi}`,
          );

          // 1. Validate required endpoints & methods.
          const requiredOps: readonly [
            string,
            "get" | "post" | "delete" | "patch" | "put",
          ][] = [
            ["/api/info", "get"],
            ["/api/event", "get"],
            ["/api/plugin", "get"],
            ["/api/provider", "get"],
            ["/api/integration", "get"],
            ["/api/model", "get"],
            ["/api/model/default", "get"],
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
            ["/api/experimental/session/{sessionID}/log", "get"],
            ["/api/experimental/session/{sessionID}/wait", "post"],
            ["/api/experimental/job", "get"],
            ["/api/experimental/job/{id}/cancel", "post"],
            ["/api/shell/{id}", "delete"],
          ];

          for (const [apiPath, method] of requiredOps) {
            assertPathOperation(doc, apiPath, method);
          }

          // 2. Validate `location[directory]` deepObject query parameter on discovery & usage endpoints.
          for (const queryPath of [
            "/api/model",
            "/api/plugin",
            "/api/provider",
            "/api/experimental/usage/limits",
          ]) {
            const op = assertPathOperation(doc, queryPath, "get");
            const params = Array.isArray(op.parameters) ? op.parameters : [];
            const locationParam = params
              .map((p) => jsonSchemaZ.safeParse(p))
              .find((r) => r.success && r.data.name === "location")?.data;
            assert.ok(
              locationParam !== undefined,
              `${queryPath} missing 'location' query param (expected location[directory])`,
            );
            assert.equal(locationParam.style, "deepObject");
            assertObjectHasProperties(
              doc,
              asSchema(locationParam.schema, `${queryPath}.location`),
              ["directory"],
              `${queryPath}.location.schema`,
            );
          }

          // 2b. Validate query params on job listing & form deletion endpoints.
          const getJobOp = assertPathOperation(
            doc,
            "/api/experimental/job",
            "get",
          );
          const jobParams = new Map(
            (Array.isArray(getJobOp.parameters)
              ? getJobOp.parameters
              : []
            ).flatMap((p) => {
              const r = jsonSchemaZ.safeParse(p);
              return r.success && typeof r.data.name === "string"
                ? [[r.data.name, r.data] as const]
                : [];
            }),
          );
          for (const requiredJobParam of [
            "sessionID",
            "descendants",
            "status",
          ]) {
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
          assert.deepEqual(jobStatusSchema.enum, [
            "running",
            "completed",
            "error",
            "cancelled",
          ]);
          const descendantsAnyOf = asSchema(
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
            Array.isArray(deleteFormOp.parameters)
              ? deleteFormOp.parameters
              : []
          )
            .map((p) => jsonSchemaZ.safeParse(p))
            .find((r) => r.success && r.data.name === "message")?.data;
          assert.ok(
            deleteFormMsgParam !== undefined &&
              deleteFormMsgParam.in === "query",
            "DELETE /api/session/{sessionID}/form/{formID} missing 'message' query param",
          );

          // 3. Validate request body contracts for POST /api/session, /prompt, /permission/:id/reply.
          const getJsonRequestSchema = (
            op: JsonSchema,
            label: string,
          ): JsonSchema => {
            const body = asSchema(op.requestBody, `${label}.requestBody`);
            const contentMap = asRecord(body.content);
            const appJson = asSchema(
              contentMap["application/json"],
              `${label}.application/json`,
            );
            return asSchema(appJson.schema, `${label}.schema`);
          };

          assertObjectHasProperties(
            doc,
            getJsonRequestSchema(
              assertPathOperation(doc, "/api/session", "post"),
              "POST /api/session",
            ),
            ["model", "location", "permissions", "title"],
            "POST /api/session",
          );

          assertObjectHasProperties(
            doc,
            getJsonRequestSchema(
              assertPathOperation(
                doc,
                "/api/session/{sessionID}/prompt",
                "post",
              ),
              "POST /prompt",
            ),
            ["text", "delivery", "resume"],
            "POST /api/session/{sessionID}/prompt",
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
            "POST permission reply",
          );

          // 4. Validate Model.Info, Model.Ref, Provider.Info, Session.Info, UsageLimits.Info.
          const modelInfo = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Model.Info" },
            "Model.Info",
          );
          assertObjectRequired(
            doc,
            modelInfo,
            [
              "id",
              "modelID",
              "providerID",
              "name",
              "variants",
              "cost",
              "status",
              "enabled",
              "limit",
            ],
            "Model.Info",
          );
          assertObjectHasProperties(doc, modelInfo, ["type"], "Model.Info");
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
            ["id", "settings", "headers", "body"],
            "Model.Variant",
          );
          const modelCostSchema = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Model.Cost" },
            "Model.Cost",
          );
          assertObjectRequired(
            doc,
            modelCostSchema,
            ["input", "output", "cache"],
            "Model.Cost",
          );
          assertObjectRequired(
            doc,
            asSchema(
              asRecord(modelCostSchema.properties).cache,
              "Model.Cost.cache",
            ),
            ["read", "write"],
            "Model.Cost.cache",
          );
          assertObjectHasProperties(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Model.Ref" },
              "Model.Ref",
            ),
            ["providerID", "id", "variant"],
            "Model.Ref",
          );
          assertObjectHasProperties(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Provider.Info" },
              "Provider.Info",
            ),
            [
              "id",
              "integrationID",
              "activation",
              "settings",
              "headers",
              "body",
            ],
            "Provider.Info",
          );
          const sessionInfoSchema = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Session.Info" },
            "Session.Info",
          );
          assertObjectHasProperties(
            doc,
            sessionInfoSchema,
            [
              "id",
              "parentID",
              "model",
              "location",
              "cost",
              "tokens",
              "outcome",
            ],
            "Session.Info",
          );
          assert.deepEqual(
            asSchema(
              asRecord(sessionInfoSchema.properties).outcome,
              "Session.Info.outcome",
            ).enum,
            ["succeeded", "failed", "interrupted"],
          );

          // 4b. Validate control API responses, ServerInfo, plugins, permissions, inbox, jobs, and message shapes.
          const getJson200Schema = (
            op: JsonSchema,
            label: string,
          ): JsonSchema => {
            const responses = asRecord(op.responses);
            const okResp = resolveSchemaRef(
              doc,
              responses["200"],
              `${label}.200`,
            );
            const contentMap = asRecord(okResp.content);
            const appJson = asSchema(
              contentMap["application/json"],
              `${label}.200.json`,
            );
            return resolveSchemaRef(doc, appJson.schema, `${label}.200.schema`);
          };

          const serverInfoSchema = getJson200Schema(
            assertPathOperation(doc, "/api/info", "get"),
            "GET /api/info",
          );
          assertObjectRequired(
            doc,
            serverInfoSchema,
            ["version", "pid"],
            "ServerInfo",
          );

          const pluginListResp = getJson200Schema(
            assertPathOperation(doc, "/api/plugin", "get"),
            "GET /api/plugin",
          );
          assertObjectRequired(
            doc,
            pluginListResp,
            ["data"],
            "GET /api/plugin",
          );
          const pluginInfo = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Plugin.Info" },
            "Plugin.Info",
          );
          assertObjectRequired(
            doc,
            pluginInfo,
            ["source", "features", "state"],
            "Plugin.Info",
          );
          const pluginState = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Plugin.State" },
            "Plugin.State",
          );
          const pluginStatuses = new Set(
            (Array.isArray(pluginState.anyOf) ? pluginState.anyOf : [])
              .map(
                (b) => asRecord(asRecord(asRecord(b).properties).status).enum,
              )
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
          const permRule = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Permission.Rule" },
            "Permission.Rule",
          );
          assertObjectRequired(
            doc,
            permRule,
            ["action", "resource", "effect"],
            "Permission.Rule",
          );
          assert.deepEqual(
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Permission.Effect" },
              "Permission.Effect",
            ).enum,
            ["allow", "deny", "ask"],
          );
          assert.deepEqual(
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Permission.Reply" },
              "Permission.Reply",
            ).enum,
            ["once", "always", "reject"],
          );

          const promptResp = getJson200Schema(
            assertPathOperation(doc, "/api/session/{sessionID}/prompt", "post"),
            "POST /prompt",
          );
          assertObjectHasProperties(
            doc,
            promptResp,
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
          assert.ok(
            Array.isArray(inboxInfo.anyOf) && inboxInfo.anyOf.length > 0,
          );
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
              assertPathOperation(
                doc,
                "/api/session/{sessionID}/interrupt",
                "post",
              ),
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

          const msgResp = getJson200Schema(
            assertPathOperation(doc, "/api/session/{sessionID}/message", "get"),
            "GET /message",
          );
          assertObjectRequired(
            doc,
            msgResp,
            ["data", "cursor"],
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
            ["id", "time", "type", "agent", "model", "content"],
            "Session.Message.Assistant",
          );
          assertObjectHasProperties(
            doc,
            assistantMsg,
            ["finish", "cost", "tokens", "error", "retry"],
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
              {
                $ref: "#/components/schemas/Session.Message.Assistant.Reasoning",
              },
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
            ["type", "id", "name", "state", "time"],
            "Assistant.Tool",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              {
                $ref: "#/components/schemas/Session.Message.ToolState.Streaming",
              },
              "ToolState.Streaming",
            ),
            ["status", "input"],
            "ToolState.Streaming",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              {
                $ref: "#/components/schemas/Session.Message.ToolState.Running",
              },
              "ToolState.Running",
            ),
            ["status", "input", "metadata"],
            "ToolState.Running",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              {
                $ref: "#/components/schemas/Session.Message.ToolState.Completed",
              },
              "ToolState.Completed",
            ),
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
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Session.StructuredError" },
              "Session.StructuredError",
            ),
            ["type", "message"],
            "Session.StructuredError",
          );
          assertObjectHasProperties(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Session.StructuredError" },
              "Session.StructuredError",
            ),
            ["status", "retryAfterMs"],
            "Session.StructuredError",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Tool.TextContent" },
              "Tool.TextContent",
            ),
            ["type", "text"],
            "Tool.TextContent",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Tool.FileContent_1" },
              "Tool.FileContent_1",
            ),
            ["type", "uri", "mime"],
            "Tool.FileContent_1",
          );
          assertObjectRequired(
            doc,
            resolveSchemaRef(
              doc,
              { $ref: "#/components/schemas/Form.Info_1" },
              "Form.Info_1",
            ),
            ["id", "sessionID", "title", "fields"],
            "Form.Info_1",
          );
          const usageInfo = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/UsageLimits.Info" },
            "UsageLimits.Info",
          );
          assertObjectHasProperties(
            doc,
            usageInfo,
            ["workspace", "go", "budgets"],
            "UsageLimits.Info",
          );
          const goLimits = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/UsageLimits.Go" },
            "UsageLimits.Go",
          );
          assertObjectRequired(
            doc,
            goLimits,
            ["rolling", "weekly", "monthly"],
            "UsageLimits.Go",
          );
          const meterSchema = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/UsageLimits.Meter" },
            "UsageLimits.Meter",
          );
          assertObjectHasProperties(
            doc,
            meterSchema,
            ["percent", "limited", "resetsAt"],
            "UsageLimits.Meter",
          );

          // 5. Validate depended V2EventEncoded union event types & payload shapes.
          const collectEventTypes = (
            rawUnion: unknown,
            unionLabel: string,
          ): void => {
            const resolvedUnion = resolveSchemaRef(doc, rawUnion, unionLabel);
            const branches = [
              ...(Array.isArray(resolvedUnion.oneOf)
                ? resolvedUnion.oneOf
                : []),
              ...(Array.isArray(resolvedUnion.anyOf)
                ? resolvedUnion.anyOf
                : []),
            ];
            for (const rawBranch of branches) {
              const resolved = resolveSchemaRef(
                doc,
                rawBranch,
                `${unionLabel}.branch`,
              );
              if (
                Array.isArray(resolved.oneOf) ||
                Array.isArray(resolved.anyOf)
              ) {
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

          const eventTypes = new Set<string>();
          collectEventTypes(
            { $ref: "#/components/schemas/V2Event" },
            "V2Event",
          );
          const serverConnected = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/V2Event.server.connected" },
            "V2Event.server.connected",
          );
          const connectedProps = asRecord(serverConnected.properties);
          const connectedTypeProp = z
            .looseObject({ enum: z.array(z.unknown()).optional() })
            .safeParse(connectedProps.type);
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
            "session.reasoning.started",
            "session.reasoning.delta",
            "session.reasoning.ended",
            "session.text.started",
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
            "session.usage.updated",
            "experimental.job.updated",
            "permission.asked",
            "form.created",
          ]) {
            assert.ok(
              eventTypes.has(requiredEvent),
              `V2Event union missing required event '${requiredEvent}'`,
            );
          }

          // Validate data payload contracts for all consumed SSE events.
          const eventDataContracts: Readonly<
            Record<string, readonly string[]>
          > = {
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

          for (const [eventName, expectedProps] of Object.entries(
            eventDataContracts,
          )) {
            const evSchema = resolveSchemaRef(
              doc,
              { $ref: `#/components/schemas/${eventName}` },
              eventName,
            );
            const dataSchema = asSchema(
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

          const stepEnded = resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/session.step.ended" },
            "session.step.ended",
          );
          const stepEndedData = asSchema(
            asRecord(stepEnded.properties).data,
            "session.step.ended.data",
          );
          assertObjectRequired(
            doc,
            stepEndedData,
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
            asSchema(
              asRecord(tokenSchema.properties).cache,
              "TokenUsage.cache",
            ),
            ["read", "write"],
            "TokenUsage.Info.cache",
          );
        } finally {
          child.stdin.end();
          const exitResult = await Promise.race([
            exitPromise,
            new Promise<{
              readonly code: number | null;
              readonly signal: NodeJS.Signals | null;
            }>((resolve) =>
              setTimeout(() => {
                child.kill("SIGKILL");
                resolve({ code: null, signal: "SIGKILL" });
              }, 5000),
            ),
          ]);
          assert.equal(
            exitResult.code,
            0,
            `Expected opencode serve to exit 0 cleanly on stdin EOF, got code=${String(exitResult.code)} signal=${String(exitResult.signal)}`,
          );
        }
      });
    },
  );
});
