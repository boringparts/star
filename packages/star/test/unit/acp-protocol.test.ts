import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  catalogModelSchema,
  rawCatalogSchema,
  type CatalogModel,
  type KnownHarness,
} from "@star/protocol";

import {
  assertAgyCompatibleVersion,
  assertMcodeCompatibleVersion,
  classifyAcpRpcAuthOrRecoverableError,
  extractAcpCatalogFromConfigOptions,
  extractAcpObservedTarget,
  extractAcpToolCallParentId,
  extractToolOutputText,
  isAcpReplayUpdate,
  mapAcpSessionUpdate,
  parseAcpInitializeResult,
  parseAgyUsageOutput,
  resolveAcpConfigPlan,
  resolveAcpPromptUsage,
  type AcpConfigOption,
  type AcpToolCallState,
} from "../../src/adapters/acp-protocol.ts";

function assertStrictAcpCatalogModels(
  harness: KnownHarness,
  models: readonly CatalogModel[],
): void {
  for (const model of models) {
    catalogModelSchema.parse(model);
  }
  const observedAt = models[0]?.observedAt ?? new Date().toISOString();
  rawCatalogSchema.parse({
    nodeId: "star",
    observedAt,
    harnesses: [{ harness, status: "ready", observedAt }],
    models,
  });
}

void describe("acp-protocol version and initialize parsing", () => {
  void it("parses supported agy and mcode versions and rejects incompatible versions", () => {
    assert.deepEqual(assertAgyCompatibleVersion("agy 1.5.30\n"), {
      version: "1.5.30",
      major: 1,
      minor: 5,
      patch: 30,
    });
    assert.deepEqual(assertAgyCompatibleVersion("1.5.29"), {
      version: "1.5.29",
      major: 1,
      minor: 5,
      patch: 29,
    });
    assert.throws(
      () => assertAgyCompatibleVersion("not-a-version"),
      /Unable to parse/,
    );
    assert.throws(() => assertAgyCompatibleVersion("0.9.0"), /Unsupported agy/);

    assert.deepEqual(assertMcodeCompatibleVersion("mcode 0.8.8\n"), {
      version: "0.8.8",
      major: 0,
      minor: 8,
      patch: 8,
    });
    assert.deepEqual(assertMcodeCompatibleVersion("0.8.8"), {
      version: "0.8.8",
      major: 0,
      minor: 8,
      patch: 8,
    });
    assert.throws(
      () => assertMcodeCompatibleVersion("0.7.9"),
      /Unsupported mcode/,
    );
  });

  void it("extracts ACP protocol version and session capabilities from initialize", () => {
    const parsed = parseAcpInitializeResult({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: {
          resume: {},
          close: {},
          list: {},
          fork: {},
          load: {},
        },
        _meta: {
          antigravity: { turnUsage: true },
        },
      },
      agentInfo: {
        name: "Antigravity ACP Server",
        version: "1.5.30",
      },
    });

    assert.equal(parsed.protocolVersion, 1);
    assert.equal(parsed.harnessVersion, "1.5.30");
    assert.equal(parsed.agentName, "Antigravity ACP Server");
    assert.equal(parsed.capabilities.supportsResume, true);
    assert.equal(parsed.capabilities.supportsClose, true);
    assert.equal(parsed.capabilities.supportsLoadSession, true);
    assert.equal(parsed.capabilities.supportsList, true);
    assert.equal(parsed.capabilities.supportsFork, true);

    assert.throws(
      () => parseAcpInitializeResult({ protocolVersion: 2 }),
      /Unsupported ACP protocolVersion/,
    );
  });
});

void describe("acp-protocol dynamic configOptions catalog and planning", () => {
  const mcodeConfigOptions: AcpConfigOption[] = [
    {
      type: "select",
      id: "permissionMode",
      name: "Permission mode",
      category: "_permission",
      currentValue: "default",
      options: [
        { value: "default", name: "Ask" },
        { value: "auto", name: "Auto" },
        { value: "bypassPermissions", name: "Full access" },
      ],
    },
    {
      type: "select",
      id: "model",
      name: "Model",
      category: "model",
      currentValue: "custom_provider:star-local/star-local",
      options: [
        {
          value: "minimax/MiniMax-M4",
          name: "M4",
          _meta: {
            "minimax-code/model": {
              providerId: "minimax",
              modelId: "MiniMax-M4",
              providerName: "MiniMax",
              variant: "thinking",
              contextLimit: 400000,
              thinking: {
                mode: "forced_on",
                defaultEffort: "max",
                effortOptions: ["low", "medium", "high", "xhigh", "max"],
              },
            },
          },
        },
        {
          value: "custom_provider:star-local/star-local",
          name: "star-local",
          _meta: {
            "minimax-code/model": {
              providerId: "custom_provider:star-local",
              modelId: "star-local",
              providerName: "star-local",
              variant: "thinking",
              contextLimit: 32768,
              thinking: {
                mode: "switchable",
              },
            },
          },
        },
      ],
    },
  ];

  void it("extracts mcode catalog models dynamically without hardcoding and omits effort when absent", () => {
    const models = extractAcpCatalogFromConfigOptions(
      "mcode",
      mcodeConfigOptions,
    );
    assert.equal(models.length, 2);
    assertStrictAcpCatalogModels("mcode", models);

    const m4 = models.find((m) => m.model === "minimax/MiniMax-M4");
    assert.ok(m4 !== undefined);
    assert.equal(m4.provider, "minimax");
    assert.equal(m4.defaultEffort, "max");
    assert.deepEqual(m4.supportedEfforts, [
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);

    const starLocal = models.find(
      (m) => m.model === "custom_provider:star-local/star-local",
    );
    assert.ok(starLocal !== undefined);
    assert.equal(starLocal.provider, "custom_provider:star-local");
    assert.equal(starLocal.defaultEffort, undefined);
    assert.deepEqual(starLocal.supportedEfforts, []);
  });

  void it("extracts agy per-model catalog from scanned configOptions including orchestrator without efforts", () => {
    const baseConfig: AcpConfigOption[] = [
      {
        id: "model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
          { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
        ],
      },
      {
        id: "thought_level",
        category: "thought_level",
        type: "select",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "medium", name: "Medium" },
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ];

    const perModelConfigs = new Map<string, readonly AcpConfigOption[]>([
      [
        "gemini-4-carbon",
        [
          baseConfig[0]!,
          {
            id: "thought_level",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
      ],
      [
        "gemini-pro-orchestrator",
        [
          {
            id: "model",
            category: "model",
            type: "select",
            currentValue: "gemini-pro-orchestrator",
            options: baseConfig[0]!.options,
          },
        ],
      ],
    ]);

    const models = extractAcpCatalogFromConfigOptions(
      "agy",
      baseConfig,
      perModelConfigs,
    );
    assertStrictAcpCatalogModels("agy", models);
    assert.deepEqual(
      models.map((m) => ({
        model: m.model,
        defaultEffort: m.defaultEffort,
        supportedEfforts: m.supportedEfforts,
      })),
      [
        {
          model: "gemini-4-neon",
          defaultEffort: "high",
          supportedEfforts: ["low", "medium", "high", "xhigh"],
        },
        {
          model: "gemini-4-carbon",
          defaultEffort: "high",
          supportedEfforts: ["low", "medium", "high"],
        },
        {
          model: "gemini-pro-orchestrator",
          defaultEffort: undefined,
          supportedEfforts: [],
        },
      ],
    );
  });

  void it("allows omitting effort on no-effort models and rejects unsupported explicit effort", () => {
    const okPlan = resolveAcpConfigPlan({
      target: {
        harness: "mcode",
        model: "custom_provider:star-local/star-local",
      },
      configOptions: mcodeConfigOptions,
      desiredPermissionMode: "bypassPermissions",
    });
    assert.equal(okPlan.ok, true);
    if (okPlan.ok) {
      assert.equal(
        okPlan.steps.some((s) => s.configId === "thinkingEffort"),
        false,
      );
      assert.deepEqual(
        okPlan.steps.find((s) => s.configId === "permissionMode"),
        { configId: "permissionMode", value: "bypassPermissions" },
      );
    }

    const badEffortOnNoEffortModel = resolveAcpConfigPlan({
      target: {
        harness: "mcode",
        model: "custom_provider:star-local/star-local",
        effort: "high",
      },
      configOptions: mcodeConfigOptions,
      desiredPermissionMode: "bypassPermissions",
    });
    assert.equal(badEffortOnNoEffortModel.ok, false);

    const badUnknownModel = resolveAcpConfigPlan({
      target: {
        harness: "mcode",
        model: "custom_provider:nonexistent/model",
      },
      configOptions: mcodeConfigOptions,
      desiredPermissionMode: "bypassPermissions",
    });
    assert.equal(badUnknownModel.ok, false);
  });

  void it("rejects missing or empty model configOptions even when effort is omitted", () => {
    const missingModelWithEffort = resolveAcpConfigPlan({
      target: {
        harness: "agy",
        model: "gemini-4-neon",
        effort: "low",
      },
      configOptions: [
        {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ],
    });
    assert.equal(missingModelWithEffort.ok, false);

    const missingModelWithoutEffort = resolveAcpConfigPlan({
      target: {
        harness: "agy",
        model: "gemini-4-neon",
      },
      configOptions: [
        {
          id: "mode",
          category: "mode",
          type: "select",
          currentValue: "default",
          options: [{ value: "default", name: "Default" }],
        },
      ],
    });
    assert.equal(missingModelWithoutEffort.ok, false);

    const emptyModelOptions = resolveAcpConfigPlan({
      target: {
        harness: "agy",
        model: "gemini-4-neon",
      },
      configOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          options: [],
        },
      ],
    });
    assert.equal(emptyModelOptions.ok, false);
  });
});

void describe("acp-protocol tool call linking, replay suppression, usage, and target divergence", () => {
  void it("correlates run_code parent -> tools.read child from late updates without losing earlier fields", () => {
    const toolStates = new Map<string, AcpToolCallState>();

    const first = mapAcpSessionUpdate(
      {
        sessionId: "mvs_1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_run_1",
          title: "run_code",
          name: "run_code",
          kind: "other",
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:00.000Z",
        toolStates,
      },
    );
    assert.equal(first.events.length, 1);
    assert.equal(first.events[0]?.kind, "tool_call");
    if (first.events[0]?.kind === "tool_call") {
      assert.equal(first.events[0].toolName, "run_code");
      assert.equal(first.events[0].status, "started");
    }

    const emptyUpdate = mapAcpSessionUpdate(
      {
        sessionId: "mvs_1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_run_1",
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:00.100Z",
        toolStates,
      },
    );
    assert.equal(emptyUpdate.events.length, 1);
    if (emptyUpdate.events[0]?.kind === "tool_call") {
      assert.equal(emptyUpdate.events[0].toolName, "run_code");
    }

    const lateInput = mapAcpSessionUpdate(
      {
        sessionId: "mvs_1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_run_1",
          status: "in_progress",
          rawInput: {
            code: 'return await tools.read({ path: "sample.txt" });',
          },
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:00.200Z",
        toolStates,
      },
    );
    assert.equal(lateInput.events.length, 1);
    if (lateInput.events[0]?.kind === "tool_call") {
      assert.equal(lateInput.events[0].status, "in_progress");
      assert.deepEqual(lateInput.events[0].inputPayload, {
        code: 'return await tools.read({ path: "sample.txt" });',
      });
    }

    const childStart = mapAcpSessionUpdate(
      {
        sessionId: "mvs_1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "child_1",
          title: "read",
          name: "read",
          kind: "read",
          status: "in_progress",
          rawInput: { path: "sample.txt" },
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:00.300Z",
        toolStates,
      },
    );
    assert.equal(childStart.events.length, 1);

    const childCompleteUpdate = {
      sessionId: "mvs_1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "child_1",
        status: "completed",
        rawInput: { path: "sample.txt" },
        rawOutput: {
          content: [{ type: "text", text: "ALPHA" }],
          details: {
            ptc_child: {
              version: 1,
              record: {
                child_tool_call_id: "child_1",
                parent_tool_call_id: "tc_run_1",
                tool_name: "read",
                input: { path: "sample.txt" },
                status: "completed",
              },
            },
          },
        },
      },
    };
    assert.equal(
      extractAcpToolCallParentId(childCompleteUpdate.update),
      "tc_run_1",
    );
    const childDone = mapAcpSessionUpdate(childCompleteUpdate, {
      harnessVersion: "0.8.8",
      observedAt: "2026-12-13T00:00:00.400Z",
      toolStates,
    });
    assert.equal(childDone.events.length, 1);
    if (childDone.events[0]?.kind === "tool_call") {
      assert.equal(childDone.events[0].parentToolCallId, "tc_run_1");
      assert.equal(childDone.events[0].status, "completed");
      assert.equal(childDone.events[0].outputText, "ALPHA");
    }
  });

  void it("maps thought chunks only when text arrives and suppresses replay notifications", () => {
    const toolStates = new Map<string, AcpToolCallState>();

    assert.equal(
      isAcpReplayUpdate({
        sessionUpdate: "agent_message_chunk",
        isReplay: true,
        content: { type: "text", text: "old" },
      }),
      true,
    );
    assert.equal(
      isAcpReplayUpdate({
        sessionUpdate: "user_message_chunk",
        _meta: { replay: true },
        content: { type: "text", text: "old user" },
      }),
      true,
    );

    const thought = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          messageId: "m_thought",
          content: { type: "text", text: "Step A" },
          _meta: { vendorFlag: 1 },
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:00.000Z",
        toolStates,
      },
    );
    assert.equal(thought.events.length, 1);
    assert.equal(thought.events[0]?.kind, "transcript_item");
    if (thought.events[0]?.kind === "transcript_item") {
      assert.equal(thought.events[0].itemKind, "thought");
      assert.equal(thought.events[0].contentText, "Step A");
    }

    const plan = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "plan",
          entries: [
            {
              content: "Inspect file",
              status: "in_progress",
              priority: "high",
            },
          ],
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:00.000Z",
        toolStates,
      },
    );
    assert.equal(plan.events[0]?.kind, "transcript_item");
    if (plan.events[0]?.kind === "transcript_item") {
      assert.equal(plan.events[0].itemKind, "plan");
    }

    const ctxUpdate = mapAcpSessionUpdate(
      {
        sessionId: "s1",
        update: {
          sessionUpdate: "usage_update",
          used: 46,
          size: 32768,
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:00.000Z",
        toolStates,
      },
    );
    assert.equal(ctxUpdate.contextUpdate?.usedTokens, 46);
    assert.equal(ctxUpdate.contextUpdate?.contextWindow, 32768);
    assert.equal(ctxUpdate.events.length, 0);
  });

  void it("extracts prompt usage separately from context window and preserves missing fields & usageIncomplete", () => {
    const res = resolveAcpPromptUsage({
      promptResult: {
        stopReason: "end_turn",
        usage: {
          totalTokens: 80,
          inputTokens: 56,
          outputTokens: 24,
        },
        _meta: {
          "minimax-code/turn": {
            turnId: "t1",
            usageIncomplete: true,
          },
        },
      },
      contextUpdate: {
        usedTokens: 46,
        contextWindow: 32768,
      },
    });

    assert.ok(res !== undefined);
    assert.equal(res.usageIncomplete, true);
    assert.equal(res.tokens.inputTokens, 56);
    assert.equal(res.tokens.outputTokens, 24);
    assert.equal(res.tokens.totalTokens, 80);
    assert.equal("reasoningOutputTokens" in res.tokens, false);
    assert.equal("cachedInputTokens" in res.tokens, false);
    assert.equal(res.contextWindow?.usedTokens, 46);
    assert.equal(res.contextWindow?.maxTokens, 32768);
  });

  void it("resolves observed target from server payloads only and detects substitution divergence", () => {
    const noEcho = extractAcpObservedTarget({
      requestedTarget: {
        harness: "agy",
        model: "gemini-4-neon",
        effort: "high",
      },
      catalogConfigOptions: [],
      promptResult: { stopReason: "end_turn" },
    });
    assert.equal(noEcho.observedTarget.model, undefined);
    assert.equal(noEcho.observedTarget.effort, undefined);
    assert.equal(noEcho.diverged, false);

    const mcodeMatch = extractAcpObservedTarget({
      requestedTarget: {
        harness: "mcode",
        model: "custom_provider:star-local/star-local",
      },
      catalogConfigOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "custom_provider:star-local/star-local",
          options: [
            {
              value: "custom_provider:star-local/star-local",
              name: "star-local",
              _meta: {
                "minimax-code/model": {
                  providerId: "custom_provider:star-local",
                  modelId: "star-local",
                  variant: "thinking",
                },
              },
            },
          ],
        },
      ],
      promptResult: {
        stopReason: "end_turn",
        _meta: {
          "minimax-code/turn": {
            model: {
              providerId: "custom_provider:star-local",
              modelId: "star-local",
              variant: "thinking",
            },
          },
        },
      },
    });
    assert.equal(
      mcodeMatch.observedTarget.provider,
      "custom_provider:star-local",
    );
    assert.equal(
      mcodeMatch.observedTarget.model,
      "custom_provider:star-local/star-local",
    );
    assert.equal(mcodeMatch.observedTarget.effort, undefined);
    assert.equal(mcodeMatch.diverged, false);

    const rerouted = extractAcpObservedTarget({
      requestedTarget: {
        harness: "agy",
        model: "gemini-4-neon",
        effort: "xhigh",
      },
      catalogConfigOptions: [],
      configuredConfigOptions: [
        {
          id: "model",
          category: "model",
          type: "select",
          currentValue: "gemini-4-carbon",
          options: [],
        },
        {
          id: "thought_level",
          category: "thought_level",
          type: "select",
          currentValue: "medium",
          options: [],
        },
      ],
      promptResult: { stopReason: "end_turn" },
    });
    assert.equal(rerouted.observedTarget.model, "gemini-4-carbon");
    assert.equal(rerouted.observedTarget.effort, "medium");
    assert.equal(rerouted.diverged, true);
  });

  void it("parses agy usage --json for gemini and 3p windows and drops epoch reset_time", () => {
    const rawJson = JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-weekly",
                  window: "weekly",
                  remaining_fraction: 0.88,
                  reset_time: "2026-12-20T00:17:34Z",
                },
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.94,
                  reset_time: "2026-12-13T12:47:45Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-weekly",
                  window: "weekly",
                  remaining_fraction: 1,
                  reset_time: "1970-01-01T00:00:00Z",
                },
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 1,
                },
              ],
            },
          ],
        },
      },
    });

    const snapshot = parseAgyUsageOutput(rawJson, "2026-12-13T08:00:00.000Z");
    assert.ok(snapshot !== undefined);
    assert.equal(snapshot.harness, "agy");
    assert.equal(snapshot.windows.length, 4);

    const gWeekly = snapshot.windows.find(
      (w) => w.windowKey === "gemini:weekly",
    );
    assert.equal(gWeekly?.scope, "pool");
    assert.equal(gWeekly?.pool, "gemini");
    assert.equal(gWeekly?.remainingPercent, 88);
    assert.equal(gWeekly?.usedPercent, 12);
    assert.equal(gWeekly?.resetsAt, "2026-12-20T00:17:34Z");
    assert.equal(gWeekly?.windowDurationMins, 10080);

    const g5h = snapshot.windows.find((w) => w.windowKey === "gemini:5h");
    assert.equal(g5h?.scope, "pool");
    assert.equal(g5h?.pool, "gemini");
    assert.equal(g5h?.remainingPercent, 94);
    assert.equal(g5h?.windowDurationMins, 300);

    const pWeekly = snapshot.windows.find((w) => w.windowKey === "3p:weekly");
    assert.equal(pWeekly?.scope, "pool");
    assert.equal(pWeekly?.pool, "3p");
    assert.equal(pWeekly?.remainingPercent, 100);
    assert.equal(pWeekly?.resetsAt, undefined);

    const unknownPoolSnap = parseAgyUsageOutput(
      JSON.stringify({
        groups: [
          {
            name: "Experimental Unmapped",
            buckets: [
              { id: "mystery-5h", window: "5h", remaining_fraction: 0.5 },
            ],
          },
        ],
      }),
      "2026-12-13T08:05:00.000Z",
    );
    assert.equal(unknownPoolSnap?.windows[0]?.scope, "unknown");
    assert.equal(unknownPoolSnap?.windows[0]?.pool, undefined);
  });

  void it("preserves unknown sessionUpdate as native_other, handles top-level content/diff/locations, and keeps ptc.child_calls backfill link-only", () => {
    const toolStates = new Map<string, AcpToolCallState>();

    // Unknown sessionUpdate maps to native_other with nativeType and nativePayload.
    const unknownUpdate = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "future_telemetry_event",
          id: "ft_1",
          detail: { step: 2 },
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:00.000Z",
        toolStates,
      },
    );
    assert.equal(unknownUpdate.events.length, 1);
    assert.equal(unknownUpdate.events[0]?.kind, "transcript_item");
    if (unknownUpdate.events[0]?.kind === "transcript_item") {
      assert.equal(unknownUpdate.events[0].itemKind, "native_other");
      assert.equal(
        unknownUpdate.events[0].nativeType,
        "future_telemetry_event",
      );
      assert.deepEqual(unknownUpdate.events[0].nativePayload, {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "future_telemetry_event",
          id: "ft_1",
          detail: { step: 2 },
        },
      });
    }

    // Standard ACP top-level update.content with content & diff blocks + locations.
    const topContentUpdate = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_diff",
          title: "edit",
          status: "completed",
          content: [
            {
              type: "content",
              content: { type: "text", text: "Applied edit cleanly" },
            },
            {
              type: "diff",
              path: "src/app.ts",
              oldText: "oldVal",
              newText: "newVal",
            },
          ],
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:01.000Z",
        toolStates,
      },
    );
    assert.equal(topContentUpdate.events[0]?.kind, "tool_call");
    if (topContentUpdate.events[0]?.kind === "tool_call") {
      assert.ok(
        topContentUpdate.events[0].outputText?.includes("Applied edit cleanly"),
      );
      assert.ok(topContentUpdate.events[0].outputText?.includes("src/app.ts"));
      assert.ok(topContentUpdate.events[0].outputText?.includes("newVal"));
    }

    const locOnlyUpdate = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_loc",
          title: "search",
          status: "completed",
          locations: [{ path: "src/main.ts", line: 42 }],
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:02.000Z",
        toolStates,
      },
    );
    if (locOnlyUpdate.events[0]?.kind === "tool_call") {
      assert.equal(locOnlyUpdate.events[0].outputText, "src/main.ts:42");
    }

    // Completed child without parent, then parent completes with ptc.child_calls -> backfill must NOT emit synthetic output!
    mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_orphan_child",
          title: "read",
          status: "completed",
          rawInput: { path: "a.txt" },
          rawOutput: { content: [{ type: "text", text: "CHILD_DATA" }] },
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:03.000Z",
        toolStates,
      },
    );
    const parentBackfill = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_ptc_parent",
          title: "run_code",
          status: "completed",
          rawOutput: {
            content: [{ type: "text", text: "PARENT_DATA" }],
            details: {
              ptc: {
                child_calls: [
                  {
                    child_tool_call_id: "tc_orphan_child",
                    parent_tool_call_id: "tc_ptc_parent",
                  },
                ],
              },
            },
          },
        },
      },
      {
        harnessVersion: "0.8.8",
        observedAt: "2026-12-13T00:00:04.000Z",
        toolStates,
      },
    );
    assert.equal(parentBackfill.events.length, 2);
    const backfillEvent = parentBackfill.events[1];
    assert.equal(backfillEvent?.kind, "tool_call");
    if (backfillEvent?.kind === "tool_call") {
      assert.equal(backfillEvent.toolCallId, "tc_orphan_child");
      assert.equal(backfillEvent.parentToolCallId, "tc_ptc_parent");
      assert.equal(backfillEvent.parentLinkOnly, true);
      assert.equal(backfillEvent.inputPayload, undefined);
      assert.equal(backfillEvent.outputPayload, undefined);
      assert.equal(backfillEvent.outputText, undefined);
    }

    // Direct extractToolOutputText check across rawOutput, top-level content/diff, and locations.
    assert.equal(
      extractToolOutputText(undefined, [
        { type: "content", content: { type: "text", text: "ok-block" } },
      ]),
      "ok-block",
    );
    assert.equal(
      extractToolOutputText(undefined, [
        { type: "diff", path: "a.ts", oldText: "1", newText: "2" },
      ]),
      "--- a.ts\n+++ a.ts\n- 1\n+ 2",
    );
    assert.equal(
      extractToolOutputText(undefined, undefined, [{ path: "b.ts", line: 7 }]),
      "b.ts:7",
    );

    // Placeholder rawInput `{}` sets inputCompleteness="unknown", then real update sets allowInputUpdate=true & inputCompleteness="complete".
    const placeholderInit = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_ph_unit",
          title: "read",
          status: "pending",
          rawInput: {},
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:05.000Z",
        toolStates,
      },
    );
    if (placeholderInit.events[0]?.kind === "tool_call") {
      assert.equal(placeholderInit.events[0].inputCompleteness, "unknown");
      assert.equal(placeholderInit.events[0].allowInputUpdate, undefined);
    }
    const placeholderFilled = mapAcpSessionUpdate(
      {
        sessionId: "s_unk",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_ph_unit",
          status: "in_progress",
          rawInput: { path: "real.txt" },
        },
      },
      {
        harnessVersion: "1.5.30",
        observedAt: "2026-12-13T00:00:06.000Z",
        toolStates,
      },
    );
    if (placeholderFilled.events[0]?.kind === "tool_call") {
      assert.equal(placeholderFilled.events[0].inputCompleteness, "complete");
      assert.equal(placeholderFilled.events[0].allowInputUpdate, true);
    }
  });

  void it("classifies -32000 auth errors and -32002 missing native session errors", () => {
    assert.equal(
      classifyAcpRpcAuthOrRecoverableError({
        rpcCode: -32000,
        message: "Authentication required",
      }),
      "auth_failed",
    );
    assert.equal(
      classifyAcpRpcAuthOrRecoverableError({
        rpcCode: -32002,
        message: "Resource not found",
      }),
      "not_found",
    );
    assert.equal(
      classifyAcpRpcAuthOrRecoverableError({
        rpcCode: 429,
        message: "rate limit exceeded",
      }),
      "rate_limited",
    );
  });
});
