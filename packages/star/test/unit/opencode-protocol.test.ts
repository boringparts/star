import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertOpenCodeV2CompatibleVersion,
  classifyOpenCodeStepCost,
  classifyOpenCodeStructuredError,
  extractOpenCodeToolContent,
  formatOpenCodeModelRef,
  mapOpenCodeModelsToCatalog,
  mapOpenCodeStepTokens,
  parseOpenCodeModelRef,
  parseOpenCodeUsageLimits,
  sanitizeOpenCodeRawEvent,
  sanitizeOpenCodeToolPayload,
} from "../../src/adapters/opencode-protocol.ts";

void describe("OpenCode protocol helpers S1 contracts", () => {
  void it("validates V2 major version compatibility and rejects incompatible versions", () => {
    assert.deepStrictEqual(
      assertOpenCodeV2CompatibleVersion("opencode v2.4.5\n"),
      {
        version: "2.4.5",
        major: 2,
      },
    );
    assert.deepStrictEqual(assertOpenCodeV2CompatibleVersion("2.99.1-beta"), {
      version: "2.99.1-beta",
      major: 2,
    });
    assert.throws(
      () => assertOpenCodeV2CompatibleVersion("opencode v1.9.0"),
      /Unsupported OpenCode version/u,
    );
    assert.throws(
      () => assertOpenCodeV2CompatibleVersion("opencode v3.0.0"),
      /Unsupported OpenCode version/u,
    );
    assert.throws(
      () => assertOpenCodeV2CompatibleVersion("not-a-version"),
      /Unable to parse OpenCode version/u,
    );
  });

  void it("splits model references at the first slash while preserving case and nested slashes", () => {
    assert.deepStrictEqual(parseOpenCodeModelRef("star-one/same/id"), {
      providerID: "star-one",
      id: "same/id",
    });
    assert.deepStrictEqual(parseOpenCodeModelRef("MiniMax-CN/MiniMax-M2.5"), {
      providerID: "MiniMax-CN",
      id: "MiniMax-M2.5",
    });
    assert.equal(
      formatOpenCodeModelRef("star-two", "same/id"),
      "star-two/same/id",
    );
    assert.equal(parseOpenCodeModelRef("no-slash"), undefined);
    assert.equal(parseOpenCodeModelRef("/missing-provider"), undefined);
    assert.equal(parseOpenCodeModelRef("provider/"), undefined);
  });

  void it("maps catalog models using id (not modelID), keeps activation=auto and missing integration, and never leaks secrets", () => {
    const observedAt = "2026-12-13T00:00:00.000Z";
    const result = mapOpenCodeModelsToCatalog({
      observedAt,
      providers: [
        {
          id: "minimax-cn-coding-plan",
          name: "MiniMax Coding Plan (CN)",
          activation: "auto",
          integrationID: "minimax-cn-coding-plan",
          settings: {
            apiKey: "SECRET_MINIMAX_KEY",
            baseURL: "https://api.minimaxi.com",
          },
          headers: { Authorization: "Bearer SECRET_HEADER" },
        },
        {
          id: "opencode-go",
          name: "OpenCode Go",
          activation: "enabled",
          integrationID: "opencode",
          settings: { token: "SECRET_GO_TOKEN" },
        },
        {
          id: "star-one",
          name: "Star One",
          activation: "enabled",
        },
        {
          id: "star-two",
          name: "Star Two",
          activation: "enabled",
        },
      ],
      models: [
        {
          id: "alias/model-v1",
          modelID: "upstream-different-model-id",
          providerID: "minimax-cn-coding-plan",
          name: "MiniMax Alias",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [
            { id: "high", settings: { apiKey: "SECRET_VARIANT_KEY" } },
          ],
          cost: [{ input: 1, output: 2, cache: { read: 0.1, write: 0 } }],
          settings: { apiKey: "SECRET_MODEL_KEY" },
          headers: { "x-api-key": "SECRET_MODEL_HEADER" },
          body: { secretBody: "TOP_SECRET" },
          limit: { context: 128_000 },
        },
        {
          id: "glm-5",
          modelID: "glm-5",
          providerID: "opencode-go",
          name: "GLM 5",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [],
          cost: [],
          limit: { context: 128_000 },
        },
        {
          id: "same/id",
          modelID: "same/id",
          providerID: "star-one",
          name: "Same One",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [{ id: "high" }],
          cost: [],
          limit: { context: 128_000 },
        },
        {
          id: "same/id",
          modelID: "same/id",
          providerID: "star-two",
          name: "Same Two",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [],
          cost: [],
          limit: { context: 128_000 },
        },
        {
          id: "disabled-model",
          modelID: "disabled-model",
          providerID: "star-two",
          name: "Disabled",
          type: "chat",
          enabled: false,
          status: "active",
          variants: [{ id: "low" }],
          cost: [],
          limit: { context: 128_000 },
        },
      ],
    });

    const minimax = result.models.find(
      (m) => m.model === "minimax-cn-coding-plan/alias/model-v1",
    );
    assert.ok(
      minimax !== undefined,
      "activation=auto enabled model must stay visible",
    );
    assert.equal(minimax.provider, "minimax-cn-coding-plan");
    assert.deepStrictEqual(minimax.supportedEfforts, ["high"]);
    assert.equal(minimax.defaultEffort, undefined);

    const go = result.models.find((m) => m.model === "opencode-go/glm-5");
    assert.ok(
      go !== undefined,
      "opencode-go without separate integration must stay visible",
    );
    assert.equal(go.provider, "opencode-go");

    const one = result.models.find((m) => m.model === "star-one/same/id");
    const two = result.models.find((m) => m.model === "star-two/same/id");
    assert.ok(one !== undefined && two !== undefined);
    assert.deepStrictEqual(one.supportedEfforts, ["high"]);
    assert.deepStrictEqual(two.supportedEfforts, []);

    const disabled = result.models.find(
      (m) => m.model === "star-two/disabled-model",
    );
    assert.equal(disabled?.enabled, false);

    const serialized = JSON.stringify(result.models);
    assert.equal(serialized.includes("SECRET_"), false);
    assert.equal(serialized.includes("upstream-different-model-id"), false);

    const lookupAlias = result.lookup.get(
      "minimax-cn-coding-plan/alias/model-v1",
    );
    assert.equal(lookupAlias?.id, "alias/model-v1");
    assert.equal(lookupAlias?.modelID, "upstream-different-model-id");
    assert.equal(lookupAlias?.hasCostTable, true);
    assert.equal(result.lookup.get("opencode-go/glm-5")?.hasCostTable, false);
  });

  void it("scopes OpenCode usage limits strictly to opencode-go and leaves other providers blank", () => {
    const observedAt = "2026-12-13T00:00:00.000Z";
    const snapshot = parseOpenCodeUsageLimits(
      {
        workspace: {
          rolling: { percent: 99, limited: true, resetsAt: 1797160000000 },
        },
        go: {
          rolling: { percent: 0, limited: false, resetsAt: 1797160332778 },
          weekly: { percent: 13, limited: false, resetsAt: 1797206400000 },
          monthly: { percent: 29, limited: false, resetsAt: 1798031197000 },
        },
        budgets: [],
      },
      observedAt,
    );

    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.harness, "opencode");
    assert.equal(snapshot.windows.length, 3);
    assert.ok(
      snapshot.windows.every(
        (w) => w.scope === "provider" && w.provider === "opencode-go",
      ),
    );
    assert.equal(snapshot.windows[1]?.windowKey, "weekly");
    assert.equal(snapshot.windows[1]?.usedPercent, 13);
    assert.equal(snapshot.windows[1]?.remainingPercent, 87);
    assert.equal(
      snapshot.windows[1]?.resetsAt,
      new Date(1797206400000).toISOString(),
    );

    const empty = parseOpenCodeUsageLimits(null, observedAt);
    assert.ok(empty !== undefined);
    assert.deepStrictEqual(empty.windows, []);
  });

  void it("normalizes partitioned OpenCode tokens and never labels 0 or catalog cost as actual", () => {
    const tokens = mapOpenCodeStepTokens({
      input: 100,
      output: 20,
      reasoning: 15,
      cache: { read: 40, write: 10 },
    });
    assert.deepStrictEqual(tokens, {
      inputTokens: 100,
      cachedInputTokens: 40,
      cacheWriteInputTokens: 10,
      outputTokens: 20,
      reasoningOutputTokens: 15,
      totalTokens: 185,
    });

    assert.deepStrictEqual(
      classifyOpenCodeStepCost({ cost: 0, modelHasCostTable: true }),
      {
        rawAmount: 0,
        currency: "USD",
        source: "harness_reported_unknown",
      },
    );
    assert.deepStrictEqual(
      classifyOpenCodeStepCost({ cost: 0.0042, modelHasCostTable: true }),
      {
        rawAmount: 0.0042,
        currency: "USD",
        source: "harness_reported_estimate",
      },
    );
    assert.deepStrictEqual(
      classifyOpenCodeStepCost({ cost: 0.0042, modelHasCostTable: false }),
      {
        rawAmount: 0.0042,
        currency: "USD",
        source: "harness_reported_unknown",
      },
    );
  });

  void it("classifies structured HTTP/provider errors and sanitizes secrets from raw events", () => {
    assert.deepStrictEqual(
      classifyOpenCodeStructuredError({
        type: "api_error",
        message: "Too Many Requests",
        status: 429,
        retryAfterMs: 250,
      }),
      {
        code: "rate_limited",
        message: "Too Many Requests",
        isRateLimit: true,
        retryAfterMs: 250,
      },
    );
    assert.deepStrictEqual(
      classifyOpenCodeStructuredError({
        type: "auth_error",
        message: "Invalid API key",
        status: 401,
      }),
      {
        code: "auth_failed",
        message: "Invalid API key",
        isRateLimit: false,
      },
    );

    const sanitized = sanitizeOpenCodeRawEvent({
      type: "provider.updated",
      data: {
        provider: {
          id: "star-one",
          settings: { apiKey: "SECRET_SHOULD_VANISH" },
          headers: { Authorization: "Bearer SECRET" },
          body: { secret: 1 },
        },
      },
    });
    const text = JSON.stringify(sanitized);
    assert.equal(text.includes("SECRET_SHOULD_VANISH"), false);
    assert.equal(text.includes("Bearer SECRET"), false);

    // Optional #2: Tool payload sanitization keeps legitimate settings/headers/body tool parameters
    // while stripping credential keys (`apiKey`, `authorization`, `token`, `secret`, `password`, etc.).
    const sanitizedToolInput = sanitizeOpenCodeToolPayload({
      url: "https://example.test/hook",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer SECRET_TOOL_AUTH",
        "x-api-key": "SECRET_TOOL_XKEY",
      },
      body: { ok: true, token: "SECRET_TOOL_TOKEN" },
      settings: { retries: 2, apiKey: "SECRET_SETTINGS_KEY" },
    });
    assert.deepStrictEqual(sanitizedToolInput, {
      url: "https://example.test/hook",
      headers: { "content-type": "application/json" },
      body: { ok: true },
      settings: { retries: 2 },
    });

    const sanitizedToolSse = sanitizeOpenCodeRawEvent({
      type: "session.tool.called",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_1",
        input: {
          headers: { accept: "application/json", Authorization: "Bearer DROP" },
          body: { hello: "world" },
          settings: { mode: "fast" },
        },
        executed: false,
      },
    });
    assert.deepStrictEqual(sanitizedToolSse, {
      type: "session.tool.called",
      data: {
        sessionID: "ses_1",
        assistantMessageID: "msg_1",
        id: "call_1",
        input: {
          headers: { accept: "application/json" },
          body: { hello: "world" },
          settings: { mode: "fast" },
        },
        executed: false,
      },
    });

    const extracted = extractOpenCodeToolContent([
      { type: "text", text: "Command succeeded" },
      {
        type: "file",
        uri: "file:///tmp/out.png",
        mime: "image/png",
        name: "out.png",
      },
      {
        type: "file",
        uri: "file:///tmp/out2.txt",
        mime: "text/plain",
        name: "out2.txt",
      },
    ]);
    assert.equal(extracted.outputText, "Command succeeded");
    assert.equal(extracted.attachment?.externalUri, "file:///tmp/out.png");
    assert.equal(extracted.attachments.length, 2);
    assert.equal(extracted.attachments[1]?.externalUri, "file:///tmp/out2.txt");
  });
});
