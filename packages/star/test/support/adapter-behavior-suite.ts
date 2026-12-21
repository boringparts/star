import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type {
  HarnessAdapter,
  HarnessStreamEvent,
  HarnessTurnOutcome,
  HarnessWorkerHandle,
} from "../../src/adapters/types.ts";
import type { DaemonClient } from "../../src/rpc/ensure-daemon.ts";

export type AdapterBehaviorTarget = {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly unsupportedEffort: string;
  readonly workspaceWriteFile?: {
    readonly relativePath: string;
    readonly expectedContent: string;
    readonly prompt: string;
  };
  readonly hangPrompt: string;
  readonly simplePrompt: string;
};

/**
 * Reusable minimal adapter behavior contract suite shared across fake ACP fixtures
 * and real harnesses (`codex`, `opencode`, `mcode`). Exercises health/catalog probe,
 * explicit target + default effort dispatch, workspace write + transcript + usage,
 * turn interruption, pool reuse, and clean process teardown.
 */
export async function runMinimalAdapterBehaviorSuite(options: {
  readonly client: DaemonClient;
  readonly cwd: string;
  readonly target: AdapterBehaviorTarget;
}): Promise<void> {
  const { client, cwd, target } = options;

  // 1. Catalog probe distinguishes ready harness & exposes selected model.
  const modelsRes = await client.v1.models.$get({
    query: { cwd, refresh: "true" },
  });
  assert.equal(modelsRes.status, 200);
  const catalog = await modelsRes.json();
  const health = catalog.harnesses.find((h) => h.harness === target.harness);
  assert.equal(health?.status, "ready");
  const modelEntry = catalog.models.find(
    (m) => m.harness === target.harness && m.model === target.model,
  );
  assert.ok(
    modelEntry !== undefined,
    `Expected model ${target.model} in catalog`,
  );

  // 2. Unsupported effort is rejected before creating a turn (no downgrade).
  const badEffortRes = await client.v1.sessions.invoke.$post({
    json: {
      harness: target.harness,
      model: target.model,
      effort: target.unsupportedEffort,
      workspace: "inherit",
      cwd,
      prompt: target.simplePrompt,
    },
  });
  assert.equal(badEffortRes.status, 422);

  // 3. Dispatch turn with omitted effort (harness_default) & verify workspace write + usage + transcript.
  const invokePrompt = target.workspaceWriteFile?.prompt ?? target.simplePrompt;
  const invoke1Res = await client.v1.sessions.invoke.$post({
    json: {
      harness: target.harness,
      model: target.model,
      workspace: "inherit",
      cwd,
      prompt: invokePrompt,
    },
  });
  assert.equal(invoke1Res.status, 201);
  const accepted1 = await invoke1Res.json();
  assert.equal(accepted1.session.effortSelection, "harness_default");

  const wait1Res = await client.v1.turns.wait.$post({
    json: { targets: [accepted1.turn.turnId], mode: "all", timeoutMs: 15_000 },
  });
  assert.equal(wait1Res.status, 200);
  const waited1 = await wait1Res.json();
  assert.equal(waited1.satisfied, true);
  assert.equal(waited1.turns[0]?.status, "completed");

  if (target.workspaceWriteFile !== undefined) {
    const outPath = path.join(cwd, target.workspaceWriteFile.relativePath);
    assert.ok(existsSync(outPath), `Expected harness to write ${outPath}`);
    assert.equal(
      readFileSync(outPath, "utf8"),
      target.workspaceWriteFile.expectedContent,
    );
  }

  const tx1Res = await client.v1.sessions[":sessionId"].transcript.$get({
    param: { sessionId: accepted1.session.sessionId },
    query: {},
  });
  assert.equal(tx1Res.status, 200);
  const tx1 = await tx1Res.json();
  assert.ok(tx1.items.some((e) => e.kind === "user_prompt"));
  assert.ok(tx1.items.some((e) => e.kind === "assistant_message"));

  // 4. Follow-up send on session 1 reuses its exclusive worker (hits >= 1).
  const send1FollowRes = await client.v1.sessions[":sessionId"].turns.$post({
    param: { sessionId: accepted1.session.sessionId },
    json: { prompt: target.simplePrompt },
  });
  assert.equal(send1FollowRes.status, 201);
  const sent1Follow = await send1FollowRes.json();
  const wait1FollowRes = await client.v1.turns.wait.$post({
    json: {
      targets: [sent1Follow.turn.turnId],
      mode: "all",
      timeoutMs: 15_000,
    },
  });
  assert.equal(wait1FollowRes.status, 200);
  const waited1Follow = await wait1FollowRes.json();
  assert.equal(waited1Follow.satisfied, true);
  assert.equal(waited1Follow.turns[0]?.status, "completed");

  // 5. Second invocation gets its own exclusive worker and can be interrupted without affecting session 1.
  const invoke2Res = await client.v1.sessions.invoke.$post({
    json: {
      harness: target.harness,
      model: target.model,
      ...(target.effort !== undefined ? { effort: target.effort } : {}),
      workspace: "inherit",
      cwd,
      prompt: target.hangPrompt,
    },
  });
  assert.equal(invoke2Res.status, 201);
  const accepted2 = await invoke2Res.json();
  assert.equal(
    accepted2.session.effortSelection,
    target.effort !== undefined ? "explicit" : "harness_default",
  );

  const intRes = await client.v1.turns[":turnId"].interrupt.$post({
    param: { turnId: accepted2.turn.turnId },
  });
  assert.equal(intRes.status, 200);

  const wait2Res = await client.v1.turns.wait.$post({
    json: { targets: [accepted2.turn.turnId], mode: "all", timeoutMs: 15_000 },
  });
  assert.equal(wait2Res.status, 200);
  const waited2 = await wait2Res.json();
  assert.equal(waited2.satisfied, true);
  assert.equal(waited2.turns[0]?.status, "interrupted");

  const diagBeforeCloseRes = await client.diagnostics.$get();
  assert.equal(diagBeforeCloseRes.status, 200);
  const diagBeforeClose = await diagBeforeCloseRes.json();
  assert.ok(
    diagBeforeClose.workerPool.hits >= 1,
    `Expected workerPool.hits >= 1, got ${String(diagBeforeClose.workerPool.hits)}`,
  );
  assert.equal(
    diagBeforeClose.workerPool.managedProcesses.filter(
      (proc) => proc.harness === target.harness,
    ).length,
    2,
  );

  // 5. Close both sessions and verify zero managed worker processes leak.
  for (const sessionId of [
    accepted1.session.sessionId,
    accepted2.session.sessionId,
  ]) {
    const closeRes = await client.v1.sessions[":sessionId"].close.$post({
      param: { sessionId },
      json: {},
    });
    assert.equal(closeRes.status, 200);
  }

  const diagAfterCloseRes = await client.diagnostics.$get();
  assert.equal(diagAfterCloseRes.status, 200);
  const diagAfterClose = await diagAfterCloseRes.json();
  assert.deepStrictEqual(diagAfterClose.workerPool.managedProcesses, []);
}

export type SharedAdapterContractOptions = {
  readonly harness: string;
  readonly model: string;
  readonly cwd: string;
  readonly createAdapterInstance: () => Promise<{
    readonly adapter: HarnessAdapter;
    readonly shutdown: () => Promise<void>;
  }>;
  readonly shellWriteCheck: {
    readonly prompt: string;
    readonly relativePath: string;
    readonly expectedContent: string;
  };
  readonly willRetryPrompt: string;
  readonly interruptPrompt: string;
  readonly resumePrompt: string;
  readonly skipColdResume?: boolean | undefined;
  readonly allowPartialUsage?: boolean | undefined;
  readonly skipRetryNotificationCheck?: boolean | undefined;
  readonly onInterruptWorkerAttached?: (worker: HarnessWorkerHandle) => void;
  readonly didObserveInterruptTerminalCompletion?: (
    events: readonly HarnessStreamEvent[],
  ) => boolean;
  readonly assertInterruptWorked?: (
    outcome: HarnessTurnOutcome,
    events: readonly HarnessStreamEvent[],
  ) => void;
  readonly assertResumeWorked?: (
    outcome: HarnessTurnOutcome,
    events: readonly HarnessStreamEvent[],
  ) => void;
};

/**
 * Shared adapter contract suite driving `HarnessAdapter` directly.
 * Verifies session creation, real shell/tool execution, `turn/interrupt` receipt
 * non-terminality (settling only via `turn/completed`), `willRetry` non-redispatch,
 * cold `thread/resume` in a new worker pool, and 5-dimensional native token usage.
 */
export async function runSharedAdapterContractSuite(
  options: SharedAdapterContractOptions,
): Promise<void> {
  const {
    harness,
    model,
    cwd,
    createAdapterInstance,
    shellWriteCheck,
    willRetryPrompt,
    interruptPrompt,
    resumePrompt,
    allowPartialUsage = false,
    skipRetryNotificationCheck = false,
    onInterruptWorkerAttached,
    didObserveInterruptTerminalCompletion,
    assertInterruptWorked,
    assertResumeWorked,
  } = options;

  let nativeSessionId: string | undefined;
  const sessionId = `sess_shared_${harness}`;

  // Phase 1: Adapter instance #1 (session create, shell tool, willRetry, interrupt)
  const instance1 = await createAdapterInstance();
  try {
    // 1. Session creation + real tool execution writing file on disk + 5-dim usage.
    const events1: HarnessStreamEvent[] = [];
    const outcome1 = await instance1.adapter.runTurn(
      {
        sessionId,
        turnId: "turn_contract_1",
        target: { harness, model },
        prompt: shellWriteCheck.prompt,
        cwd,
        tracingEnabled: true,
      },
      (ev) => {
        events1.push(ev);
      },
    );
    assert.equal(outcome1.status, "completed");
    nativeSessionId = outcome1.observedTarget?.nativeSessionId;
    assert.ok(
      nativeSessionId !== undefined && nativeSessionId.length > 0,
      "Expected adapter to observe nativeSessionId on initial turn",
    );

    const writtenPath = path.join(cwd, shellWriteCheck.relativePath);
    assert.ok(
      existsSync(writtenPath),
      `Expected shell tool to create ${writtenPath}`,
    );
    assert.equal(
      readFileSync(writtenPath, "utf8"),
      shellWriteCheck.expectedContent,
    );

    const completedTool = events1.find(
      (ev): ev is Extract<HarnessStreamEvent, { readonly kind: "tool_call" }> =>
        ev.kind === "tool_call" && ev.status === "completed",
    );
    assert.ok(
      completedTool !== undefined,
      "Expected completed tool_call event",
    );

    const usage1 = events1.find(
      (ev): ev is Extract<HarnessStreamEvent, { readonly kind: "usage" }> =>
        ev.kind === "usage",
    );
    assert.ok(
      usage1?.tokens !== undefined,
      "Expected 5-dim native usage on turn 1",
    );
    assert.equal(typeof usage1.tokens.inputTokens, "number");
    assert.equal(typeof usage1.tokens.outputTokens, "number");
    assert.equal(typeof usage1.tokens.totalTokens, "number");
    if (!allowPartialUsage) {
      assert.equal(typeof usage1.tokens.cachedInputTokens, "number");
      assert.equal(typeof usage1.tokens.cacheWriteInputTokens, "number");
      assert.equal(typeof usage1.tokens.reasoningOutputTokens, "number");
    }

    // 2. willRetry notification is recorded without adapter-level re-dispatch.
    const eventsRetry: HarnessStreamEvent[] = [];
    let workerAttachCount = 0;
    let turnDispatchCount = 0;
    const outcomeRetry = await instance1.adapter.runTurn(
      {
        sessionId,
        turnId: "turn_contract_retry",
        nativeSessionId,
        target: { harness, model },
        prompt: willRetryPrompt,
        cwd,
        tracingEnabled: true,
      },
      (ev) => {
        eventsRetry.push(ev);
      },
      () => {
        workerAttachCount += 1;
      },
      () => {
        turnDispatchCount += 1;
      },
    );
    assert.equal(outcomeRetry.status, "completed");
    assert.equal(workerAttachCount, 1);
    assert.equal(turnDispatchCount, 1);
    if (!skipRetryNotificationCheck) {
      assert.ok(
        eventsRetry.some(
          (ev) =>
            ev.kind === "transcript_item" &&
            (ev.nativeType === "error" ||
              ev.nativeType === "session.retry.scheduled") &&
            ev.extraFields?.willRetry === true,
        ),
        "Expected transient error with willRetry=true to be preserved in transcript",
      );
    }

    // 3. Interrupt receipt is non-terminal; settles only when terminal completion arrives.
    let workerForInterrupt: HarnessWorkerHandle | undefined;
    let dispatchedResolve: (() => void) | undefined;
    const dispatchedPromise = new Promise<void>((resolve) => {
      dispatchedResolve = resolve;
    });
    let readyToInterruptResolve: (() => void) | undefined;
    const readyToInterruptPromise = new Promise<void>((resolve) => {
      readyToInterruptResolve = resolve;
    });
    const interruptEvents: HarnessStreamEvent[] = [];
    let turn3Settled = false;
    const turn3Promise = instance1.adapter
      .runTurn(
        {
          sessionId,
          turnId: "turn_contract_interrupt",
          nativeSessionId,
          target: { harness, model },
          prompt: interruptPrompt,
          cwd,
          tracingEnabled: true,
        },
        (ev) => {
          interruptEvents.push(ev);
          if (ev.kind === "tool_call" && ev.status === "started") {
            readyToInterruptResolve?.();
          }
        },
        (worker) => {
          workerForInterrupt = worker;
          onInterruptWorkerAttached?.(worker);
        },
        () => {
          dispatchedResolve?.();
        },
      )
      .then((res) => {
        turn3Settled = true;
        return res;
      });

    await Promise.all([dispatchedPromise, readyToInterruptPromise]);
    assert.ok(workerForInterrupt !== undefined);
    assert.equal(
      turn3Settled,
      false,
      "Expected interrupted turn to remain unsettled before interruptTurn is invoked",
    );
    await instance1.adapter.interruptTurn("turn_contract_interrupt");
    const settledAtInterruptReceipt = turn3Settled;
    const observedTerminalAtInterruptReturn =
      didObserveInterruptTerminalCompletion?.(interruptEvents) ?? false;
    const sawInterruptReceipt = interruptEvents.some(
      (ev) => ev.kind === "trace" && ev.phase === "turn_interrupt_receipt",
    );
    const outcome3 = await turn3Promise;
    assert.equal(
      sawInterruptReceipt,
      true,
      "interruptTurn must dispatch interrupt request and observe receipt",
    );
    if (settledAtInterruptReceipt) {
      assert.equal(
        observedTerminalAtInterruptReturn,
        true,
        "interruptTurn receipt must not prematurely settle runTurn before terminal completion",
      );
    }
    assert.equal(outcome3.status, "interrupted");
    assert.ok(
      interruptEvents.some(
        (ev) =>
          ev.kind === "transcript_item" &&
          (ev.itemKind === "thought_summary" || ev.itemKind === "thought"),
      ),
      "Expected pre-interrupt reasoning item to be preserved",
    );
    assert.ok(
      interruptEvents.some(
        (ev) =>
          ev.kind === "transcript_item" && ev.itemKind === "assistant_message",
      ),
      "Expected pre-interrupt assistant_message to be preserved",
    );
    assertInterruptWorked?.(outcome3, interruptEvents);
  } finally {
    await instance1.shutdown();
  }

  // Phase 2: Cold resume in a brand-new adapter + worker pool instance.
  if (options.skipColdResume === true) {
    return;
  }
  const instance2 = await createAdapterInstance();
  try {
    assert.ok(nativeSessionId !== undefined);
    const resumeEvents: HarnessStreamEvent[] = [];
    const outcomeResume = await instance2.adapter.runTurn(
      {
        sessionId,
        turnId: "turn_contract_resume",
        nativeSessionId,
        target: { harness, model },
        prompt: resumePrompt,
        cwd,
        tracingEnabled: true,
      },
      (ev) => {
        resumeEvents.push(ev);
      },
    );
    assert.equal(outcomeResume.status, "completed");
    assert.equal(
      outcomeResume.observedTarget?.nativeSessionId,
      nativeSessionId,
    );

    const resumeUsage = resumeEvents.find(
      (ev): ev is Extract<HarnessStreamEvent, { readonly kind: "usage" }> =>
        ev.kind === "usage",
    );
    assert.ok(resumeUsage?.tokens !== undefined);
    assert.equal(typeof resumeUsage.tokens.inputTokens, "number");
    if (!allowPartialUsage) {
      assert.equal(typeof resumeUsage.tokens.cacheWriteInputTokens, "number");
    }
    assertResumeWorked?.(outcomeResume, resumeEvents);
  } finally {
    await instance2.shutdown();
  }
}
