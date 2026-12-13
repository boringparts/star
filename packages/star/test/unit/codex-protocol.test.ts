import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import {
  extractCodexOmittedBytes,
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
});
