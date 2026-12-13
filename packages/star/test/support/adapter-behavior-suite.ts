import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import type { DaemonClient } from "../../src/rpc/ensure-daemon.ts";

export type AdapterBehaviorTarget = {
  readonly harness: string;
  readonly model: string;
  readonly effort: string;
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
 * Reusable minimal adapter behavior contract suite shared between S1 (`fake-harness`)
 * and S2 real harnesses (`codex`, `opencode`, `mcode`). Exercises health/catalog probe,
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

  // 4. Second invocation with explicit effort reuses worker pool (hits >= 1) and can interrupt.
  const invoke2Res = await client.v1.sessions.invoke.$post({
    json: {
      harness: target.harness,
      model: target.model,
      effort: target.effort,
      workspace: "inherit",
      cwd,
      prompt: target.hangPrompt,
    },
  });
  assert.equal(invoke2Res.status, 201);
  const accepted2 = await invoke2Res.json();
  assert.equal(accepted2.session.effortSelection, "explicit");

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

  // 5. Close both sessions and verify zero managed worker processes leak.
  for (const sessionId of [
    accepted1.session.sessionId,
    accepted2.session.sessionId,
  ]) {
    const closeRes = await client.v1.sessions[":sessionId"].close.$post({
      param: { sessionId },
      json: { force: false },
    });
    assert.equal(closeRes.status, 200);
  }

  const diagAfterCloseRes = await client.diagnostics.$get();
  assert.equal(diagAfterCloseRes.status, 200);
  const diagAfterClose = await diagAfterCloseRes.json();
  assert.deepStrictEqual(diagAfterClose.workerPool.managedProcesses, []);
}
