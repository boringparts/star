import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import {
  codexThreadReadResultSchema,
  extractCodexOmittedBytes,
  extractCodexTurnRecoveryOutcome,
  mapCodexCompletedItem,
  parseCodexRateLimitsToSnapshot,
  sumTokenUsages,
} from "../../src/adapters/codex-protocol.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";

void describe("Codex protocol & adapter spawn arg unit contracts", () => {
  void it("builds clean production spawn args without --full-auto or fake overrides by default", () => {
    const adapter = new CodexAdapter({
      daemonEnv: { PATH: process.env.PATH },
      pool: new StdioWorkerPool(),
    });
    const args = adapter.buildSpawnArgs();
    assert.deepStrictEqual(args, ["app-server", "--listen", "stdio://"]);
    assert.equal(args.includes("--full-auto"), false);
  });

  void it("preserves plan, fileChange patch, unknown fields, future items, and harness truncation metadata", () => {
    const observedAt = "2026-12-13T00:00:00.000Z";

    const planMapped = mapCodexCompletedItem(
      {
        id: "itm_plan_1",
        type: "plan",
        text: "1. Edit adapter\n2. Run tests",
        customPlanPriority: "high",
      },
      { harnessVersion: "0.177.0", observedAt },
    );
    assert.equal(planMapped.events.length, 1);
    assert.equal(planMapped.events[0]?.kind, "transcript_item");
    if (planMapped.events[0]?.kind === "transcript_item") {
      assert.equal(planMapped.events[0].itemKind, "plan");
      assert.equal(planMapped.events[0].harnessVersion, "0.177.0");
      assert.equal(
        planMapped.events[0].extraFields?.customPlanPriority,
        "high",
      );
    }

    const patchMapped = mapCodexCompletedItem(
      {
        id: "itm_patch_1",
        type: "fileChange",
        status: "completed",
        changes: [{ path: "a.ts", kind: { type: "update" }, diff: "+x" }],
        customPatchFlag: true,
      },
      { harnessVersion: "0.177.0", observedAt },
    );
    assert.equal(patchMapped.events.length, 1);
    if (patchMapped.events[0]?.kind === "transcript_item") {
      assert.equal(patchMapped.events[0].itemKind, "patch");
      assert.equal(patchMapped.events[0].extraFields?.customPatchFlag, true);
    }

    const truncatedMapped = mapCodexCompletedItem(
      {
        id: "itm_cmd_1",
        type: "commandExecution",
        command: "cat big.txt",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "head\n... 251434 bytes omitted ...\ntail\n",
      },
      { harnessVersion: "0.177.0", observedAt },
    );
    assert.equal(truncatedMapped.events.length, 1);
    if (truncatedMapped.events[0]?.kind === "tool_call") {
      assert.equal(
        truncatedMapped.events[0].completeness,
        "truncated_by_harness",
      );
      assert.equal(truncatedMapped.events[0].omittedBytes, 251434);
    }
    assert.equal(
      extractCodexOmittedBytes("... 251434 bytes omitted ..."),
      251434,
    );

    const unknownMapped = mapCodexCompletedItem(
      {
        id: "itm_future_1",
        type: "futureCanvasWidget",
        canvasId: "c1",
        payload: { nested: 42 },
      },
      { harnessVersion: "0.177.0", observedAt },
    );
    assert.equal(unknownMapped.events.length, 1);
    if (unknownMapped.events[0]?.kind === "transcript_item") {
      assert.equal(unknownMapped.events[0].itemKind, "native_other");
      assert.equal(unknownMapped.events[0].nativeType, "futureCanvasWidget");
      assert.equal(unknownMapped.events[0].extraFields?.canvasId, "c1");
    }
  });

  void it("marks commandExecution without aggregatedOutput as completeness unknown and emits nativeType, nativeItemId, and outputText", () => {
    const observedAt = "2026-12-13T00:00:00.000Z";

    for (const status of ["failed", "declined", "completed"] as const) {
      const missingOut = mapCodexCompletedItem(
        {
          id: `itm_cmd_missing_${status}`,
          type: "commandExecution",
          command: "restricted-cmd",
          status,
          exitCode: status === "completed" ? 0 : 1,
          aggregatedOutput: null,
        },
        { harnessVersion: "0.177.0", observedAt },
      );
      assert.equal(missingOut.events.length, 1);
      const ev = missingOut.events[0];
      assert.equal(ev?.kind, "tool_call");
      if (ev?.kind === "tool_call") {
        assert.equal(ev.completeness, "unknown");
        assert.equal(ev.nativeType, "commandExecution");
        assert.equal(ev.nativeItemId, `itm_cmd_missing_${status}`);
        assert.equal(ev.outputText, undefined);
      }
    }

    const withOut = mapCodexCompletedItem(
      {
        id: "itm_cmd_with_out",
        type: "commandExecution",
        command: "printf 'hi\\n'",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "hi\n",
      },
      { harnessVersion: "0.177.0", observedAt },
    );
    assert.equal(withOut.events.length, 1);
    const outEv = withOut.events[0];
    assert.equal(outEv?.kind, "tool_call");
    if (outEv?.kind === "tool_call") {
      assert.equal(outEv.completeness, "complete");
      assert.equal(outEv.nativeType, "commandExecution");
      assert.equal(outEv.nativeItemId, "itm_cmd_with_out");
      assert.equal(outEv.outputText, "hi\n");
    }
  });

  void it("preserves empty reasoning items with completeness empty, native identifiers, nativePayload, and extraFields", () => {
    const observedAt = "2026-12-13T00:00:00.000Z";
    const rawItem = {
      id: "rs_empty_1",
      type: "reasoning",
      summary: [],
      content: [],
      encrypted_content: "enc_blob_abc",
      startedAtMs: 1234,
      completedAtMs: 1250,
    };

    const mapped = mapCodexCompletedItem(rawItem, {
      harnessVersion: "0.177.0",
      observedAt,
      hasSummaryDelta: false,
      hasThoughtDelta: false,
    });
    assert.equal(mapped.events.length, 1);
    const ev = mapped.events[0];
    assert.equal(ev?.kind, "transcript_item");
    if (ev?.kind === "transcript_item") {
      assert.equal(ev.itemKind, "thought");
      assert.equal(ev.role, "final");
      assert.equal(ev.completeness, "empty");
      assert.equal(ev.contentText, "");
      assert.equal(ev.nativeType, "reasoning");
      assert.equal(ev.nativeItemId, "rs_empty_1");
      assert.deepStrictEqual(ev.nativePayload, rawItem);
      assert.equal(ev.extraFields?.encrypted_content, "enc_blob_abc");
      assert.equal(ev.extraFields?.startedAtMs, 1234);
      assert.equal(ev.extraFields?.completedAtMs, 1250);
    }
  });

  void it("sums multi-request 5-dim token usage and preserves dynamic rate limit durations", () => {
    const summed = sumTokenUsages([
      {
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 10,
        outputTokens: 15,
        reasoningOutputTokens: 5,
        totalTokens: 125,
      },
      {
        inputTokens: 50,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 4,
        outputTokens: 10,
        reasoningOutputTokens: 2,
        totalTokens: 64,
      },
    ]);
    assert.deepStrictEqual(summed, {
      inputTokens: 150,
      cachedInputTokens: 20,
      cacheWriteInputTokens: 14,
      outputTokens: 25,
      reasoningOutputTokens: 7,
      totalTokens: 189,
    });

    const snap = parseCodexRateLimitsToSnapshot(
      {
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: {
            usedPercent: 60,
            windowDurationMins: 1440,
            resetsAt: 1_797_300_000,
          },
          secondary: null,
        },
      },
      "2026-12-13T00:00:00.000Z",
    );
    assert.ok(snap !== undefined);
    assert.equal(snap.windows.length, 1);
    assert.equal(snap.windows[0]?.windowDurationMins, 1440);
    assert.equal(snap.windows[0]?.windowKey, "1440m");
    assert.equal(snap.windows[0]?.usedPercent, 60);
    assert.equal(snap.windows[0]?.remainingPercent, 40);
  });

  void it("rejects unclosed Codex thread/read rollouts where completedAt is null or missing", () => {
    const baseThread = {
      id: "thr_unclosed",
      cliVersion: "0.177.0",
      modelProvider: "fake",
      model: null,
      reasoningEffort: null,
    };

    // Real codex 0.177.0 synthesizes status="interrupted", completedAt=null for in-flight or SIGKILLed rollouts.
    assert.equal(
      extractCodexTurnRecoveryOutcome(
        {
          thread: {
            ...baseThread,
            turns: [
              {
                id: "trn_sigkill",
                status: "interrupted",
                completedAt: null,
                durationMs: null,
                error: null,
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "hi" }],
                  },
                ],
              },
            ],
          },
        },
        {
          nativeSessionId: "thr_unclosed",
          nativeTurnId: "trn_sigkill",
          turnSeq: 1,
          promptText: "hi",
        },
      ),
      undefined,
    );

    // Omitted completedAt must also be treated as unsettled.
    assert.equal(
      extractCodexTurnRecoveryOutcome(
        {
          thread: {
            ...baseThread,
            turns: [
              {
                id: "trn_no_ts",
                status: "completed",
                items: [
                  {
                    id: "a1",
                    type: "agentMessage",
                    phase: "final_answer",
                    text: "partial",
                  },
                ],
              },
            ],
          },
        },
        {
          nativeSessionId: "thr_unclosed",
          nativeTurnId: "trn_no_ts",
          turnSeq: 1,
        },
      ),
      undefined,
    );

    const parsed = codexThreadReadResultSchema.parse({
      thread: {
        ...baseThread,
        turns: [
          {
            id: "trn_done",
            status: "interrupted",
            completedAt: 1_797_218_056,
            durationMs: 9,
            error: null,
            items: [],
          },
        ],
      },
    });
    assert.equal(parsed.thread.turns[0]?.completedAt, 1_797_218_056);

    const settled = extractCodexTurnRecoveryOutcome(parsed, {
      nativeSessionId: "thr_unclosed",
      nativeTurnId: "trn_done",
      turnSeq: 1,
    });
    assert.equal(settled?.status, "interrupted");
  });
});
