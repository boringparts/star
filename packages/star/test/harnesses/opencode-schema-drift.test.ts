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

void describe("S3 OpenCode OpenAPI schema drift check", () => {
  void it("fails explicitly when the pinned opencode binary is missing or version-mismatched", async () => {
    assert.throws(
      () => assertPinnedOpenCodeBinary("/tmp/star-nonexistent-opencode-bin"),
      /not found on PATH/u,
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
        /OpenCode binary version mismatch/u,
      );
    });
  });

  void it("verifies live /openapi.json contract across endpoints, query params, control APIs, usage limits, and V2Event types", async () => {
    const { executable, version } = assertPinnedOpenCodeBinary();

    await withPackageTempDir("opencode-s3-", async (tempDir) => {
      const homeDir = path.join(tempDir, "home");
      const xdgData = path.join(tempDir, "xdg-data");
      const xdgConfig = path.join(tempDir, "xdg-config");
      const xdgState = path.join(tempDir, "xdg-state");
      const xdgCache = path.join(tempDir, "xdg-cache");
      for (const dir of [homeDir, xdgData, xdgConfig, xdgState, xdgCache]) {
        mkdirSync(dir, { recursive: true });
      }

      const password = "s3-contract-password-entropy";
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

        const unauthRes = await fetch(`${baseUrl}/api/info`);
        assert.equal(
          unauthRes.status,
          401,
          "Expected OPENCODE_PASSWORD Basic Auth protection on /api/info",
        );

        const authHeader = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
        const infoRes = await fetch(`${baseUrl}/api/info`, {
          headers: { authorization: authHeader },
        });
        assert.equal(infoRes.status, 200);
        const infoJson = z
          .object({ version: z.string(), pid: z.number().int().positive() })
          .parse(await infoRes.json());
        assert.equal(infoJson.version, version);

        const openApiRes = await fetch(`${baseUrl}/openapi.json`, {
          headers: { authorization: authHeader },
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
            assertPathOperation(doc, "/api/session/{sessionID}/prompt", "post"),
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
          ["id", "integrationID", "activation", "settings", "headers", "body"],
          "Provider.Info",
        );
        assertObjectHasProperties(
          doc,
          resolveSchemaRef(
            doc,
            { $ref: "#/components/schemas/Session.Info" },
            "Session.Info",
          ),
          ["id", "parentID", "model", "location", "cost", "tokens", "outcome"],
          "Session.Info",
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
            ...(Array.isArray(resolvedUnion.oneOf) ? resolvedUnion.oneOf : []),
            ...(Array.isArray(resolvedUnion.anyOf) ? resolvedUnion.anyOf : []),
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
        collectEventTypes({ $ref: "#/components/schemas/V2Event" }, "V2Event");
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
        assertObjectHasProperties(
          doc,
          tokenSchema,
          ["input", "output", "reasoning", "cache"],
          "TokenUsage.Info",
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
  });
});
