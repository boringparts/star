import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  assertAgyCompatibleVersion,
  assertMcodeCompatibleVersion,
  classifyAcpRpcAuthOrRecoverableError,
  extractAcpCatalogFromConfigOptions,
  extractAcpObservedTarget,
  extractAcpToolCallParentId,
  isAcpReplayUpdate,
  mapAcpSessionUpdate,
  parseAcpInitializeResult,
  parseAgyUsageOutput,
  resolveAcpConfigPlan,
  resolveAcpPromptUsage,
  type AcpConfigOption,
  type AcpToolCallState,
} from "../../src/adapters/acp-protocol.ts";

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
    assert.equal(gWeekly?.remainingPercent, 88);
    assert.equal(gWeekly?.usedPercent, 12);
    assert.equal(gWeekly?.resetsAt, "2026-12-20T00:17:34Z");
    assert.equal(gWeekly?.windowDurationMins, 10080);

    const g5h = snapshot.windows.find((w) => w.windowKey === "gemini:5h");
    assert.equal(g5h?.remainingPercent, 94);
    assert.equal(g5h?.windowDurationMins, 300);

    const pWeekly = snapshot.windows.find((w) => w.windowKey === "3p:weekly");
    assert.equal(pWeekly?.remainingPercent, 100);
    assert.equal(pWeekly?.resetsAt, undefined);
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
