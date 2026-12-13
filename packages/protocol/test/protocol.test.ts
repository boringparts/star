import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  agentSessionSchema,
  canDispatchTurn,
  closeRequestSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  daemonDiagnosticsSchema,
  deriveAgentSessionSummary,
  executionTargetSchema,
  gcRequestSchema,
  gcResponseSchema,
  invokeRequestSchema,
  milestoneEventSchema,
  planTranscriptFinalFold,
  quotaSnapshotSchema,
  rawCatalogSchema,
  sendTurnRequestSchema,
  sendTurnResponseSchema,
  transcriptRecordSchema,
  turnSchema,
  usageLedgerEntrySchema,
  type AgentSessionLifecycle,
  type AgentSessionSummaryStatus,
  type TurnStatus,
} from "@star/protocol";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

void describe("@star/protocol domain contracts", () => {
  void it("derives agentSession summary status across the complete truth table", () => {
    const cases: readonly {
      readonly lifecycle: AgentSessionLifecycle;
      readonly latestTurnStatus: TurnStatus | undefined;
      readonly expectedSummary: AgentSessionSummaryStatus;
      readonly canDispatch: boolean;
    }[] = [
      {
        lifecycle: "open",
        latestTurnStatus: undefined,
        expectedSummary: "created",
        canDispatch: true,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "running",
        expectedSummary: "running",
        canDispatch: false,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "stopping",
        expectedSummary: "stopping",
        canDispatch: false,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "unknown",
        expectedSummary: "unknown",
        canDispatch: false,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "completed",
        expectedSummary: "idle",
        canDispatch: true,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "interrupted",
        expectedSummary: "interrupted",
        canDispatch: true,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "failed",
        expectedSummary: "failed",
        canDispatch: true,
      },
      {
        lifecycle: "open",
        latestTurnStatus: "lost",
        expectedSummary: "lost",
        canDispatch: true,
      },
      {
        lifecycle: "closed",
        latestTurnStatus: "failed",
        expectedSummary: "closed",
        canDispatch: false,
      },
      {
        lifecycle: "closed",
        latestTurnStatus: undefined,
        expectedSummary: "closed",
        canDispatch: false,
      },
      {
        lifecycle: "aborted",
        latestTurnStatus: "interrupted",
        expectedSummary: "aborted",
        canDispatch: false,
      },
    ];

    for (const c of cases) {
      assert.equal(
        deriveAgentSessionSummary(c.lifecycle, c.latestTurnStatus),
        c.expectedSummary,
      );
      assert.equal(
        canDispatchTurn({
          lifecycle: c.lifecycle,
          latestTurnStatus: c.latestTurnStatus,
          nativeContextRecoverable: true,
        }),
        c.canDispatch,
      );
    }

    // If first turn failed and native context is not recoverable, dispatch is forbidden.
    assert.equal(
      canDispatchTurn({
        lifecycle: "open",
        latestTurnStatus: "failed",
        nativeContextRecoverable: false,
      }),
      false,
    );
  });

  void it("preserves unknown fields in transcript records and separates requested vs observed targets", () => {
    const target = executionTargetSchema.parse({
      harness: "opencode",
      model: "opencode-go/minimax-m4",
      effort: "high",
    });
    assert.equal(target.model, "opencode-go/minimax-m4");

    const record = transcriptRecordSchema.parse({
      entryId: "ent_1",
      sessionId: "ses_1",
      sequence: 1,
      turnId: "trn_1",
      observedAt: "2026-12-13T03:00:00Z",
      source: "harness",
      harness: "codex",
      harnessVersion: "0.177.0",
      kind: "native_other",
      nativeType: "vendor.custom_event",
      nativeItemId: "item_9",
      role: "standalone",
      contentBlobHash: sha256("hello"),
      byteLength: 5,
      completeness: "truncated_by_harness",
      omittedBytes: 251434,
      contentText: "hello",
      nativePayload: { raw: true },
      vendorExtensionField: { nested: 42 },
    });

    assert.equal(
      (record as Record<string, unknown>).vendorExtensionField !== undefined,
      true,
    );
    assert.equal(record.omittedBytes, 251434);
  });

  void it("validates session, turn, milestone, usage ledger, quota, catalog, diagnostics, and invoke contracts", () => {
    const now = "2026-12-13T03:00:00Z";
    const session = agentSessionSchema.parse({
      sessionId: "ses_1",
      nodeId: "node-a",
      lifecycle: "open",
      summaryStatus: "idle",
      executionTarget: { harness: "codex", model: "gpt-5-codex" },
      effortSelection: "harness_default",
      observedTarget: {
        harnessVersion: "0.177.0",
        model: "gpt-5-codex",
        effort: "medium",
        nativeSessionId: "thr_123",
      },
      workspace: {
        mode: "inherit",
        requestedCwd: "/tmp/repo",
        effectiveCwd: "/tmp/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "local_only",
      nativeContextRecoverable: true,
      turnCount: 1,
      latestTurnId: "trn_1",
      latestTurnStatus: "completed",
      createdAt: now,
      updatedAt: now,
    });
    assert.equal(session.effortSelection, "harness_default");

    const turn = turnSchema.parse({
      turnId: "trn_1",
      sessionId: "ses_1",
      turnSeq: 1,
      status: "lost",
      requestedTarget: { harness: "codex", model: "gpt-5-codex" },
      effortSelection: "harness_default",
      hasTranscriptGap: true,
      startedAt: now,
      endedAt: now,
    });
    assert.equal(turn.status, "lost");

    const milestone = milestoneEventSchema.parse({
      milestoneId: "mil_1",
      sessionId: "ses_1",
      sequence: 1,
      turnId: "trn_1",
      kind: "tool.ended",
      observedAt: now,
      summary: "Tool exec_command completed (120 bytes)",
      byteLength: 120,
      durationMs: 15,
      completeness: "complete",
      toolCallId: "tc_1",
      toolName: "exec_command",
    });
    assert.equal(milestone.kind, "tool.ended");

    const ledger = usageLedgerEntrySchema.parse({
      ledgerId: "ldg_1",
      nodeId: "node-a",
      sessionId: "ses_1",
      turnId: "trn_1",
      harness: "codex",
      observedAt: now,
      tokens: {
        inputTokens: 100,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 10,
        outputTokens: 50,
        reasoningOutputTokens: 12,
        totalTokens: 150,
      },
      cost: {
        rawAmount: 0,
        currency: "USD",
        source: "harness_reported_unknown",
      },
    });
    assert.equal(ledger.cost?.source, "harness_reported_unknown");

    const quota = quotaSnapshotSchema.parse({
      snapshotId: "qsn_1",
      nodeId: "node-a",
      harness: "opencode",
      observedAt: now,
      windows: [
        {
          scope: "provider",
          provider: "opencode-go",
          windowKey: "rolling",
          usedPercent: 14,
        },
      ],
    });
    assert.equal(quota.windows[0]?.provider, "opencode-go");

    const catalog = rawCatalogSchema.parse({
      nodeId: "node-a",
      observedAt: now,
      harnesses: [
        { harness: "codex", status: "not_found", observedAt: now },
        { harness: "agy", status: "auth_failed", observedAt: now },
        { harness: "opencode", status: "spawn_failed", observedAt: now },
      ],
      models: [],
    });
    assert.equal(catalog.harnesses.length, 3);

    const diag = daemonDiagnosticsSchema.parse({
      nodeId: "node-a",
      pid: 1234,
      startedAt: now,
      observedAt: now,
      tracingEnabled: false,
      workerPool: {
        hits: 1,
        misses: 1,
        evictions: 0,
        managedProcesses: [],
      },
      phaseTimingsMs: { dbInitMs: 2.1 },
      storage: {
        dbBytes: 4096,
        blobBytes: 1024,
        availableDiskBytes: 1000000,
        capacityBlocked: false,
      },
      outbox: {
        pendingCount: 0,
        pendingBytes: 0,
        ackedCount: 0,
      },
      harnesses: catalog.harnesses,
      transcriptGapsCount: 0,
    });
    assert.equal(diag.workerPool.hits, 1);

    const invoke = invokeRequestSchema.parse({
      harness: "fake",
      model: "provider-a/model",
      workspace: "inherit",
      cwd: "/tmp/repo",
      prompt: "hello",
      requestId: "req-1",
    });
    assert.equal(invoke.requestId, "req-1");
  });

  void it("plans transcript delta-to-final folding across equivalent, locked, mismatch, and missing-itemId cases", () => {
    const hCombined = sha256("Hello world!");
    const hOther = sha256("Hello universe!");

    const unlockedMatch = planTranscriptFinalFold({
      nativeItemId: "msg_1",
      finalBlobHash: hCombined,
      combinedDeltasBlobHash: hCombined,
      deltas: [
        {
          entryId: "e1",
          sequence: 2,
          observedAt: "2026-12-13T03:00:01.000Z",
          contentBlobHash: sha256("Hello "),
          lockedInOutboxOrHub: false,
          byteLength: 6,
        },
        {
          entryId: "e2",
          sequence: 3,
          observedAt: "2026-12-13T03:00:02.000Z",
          contentBlobHash: sha256("world!"),
          lockedInOutboxOrHub: false,
          byteLength: 6,
        },
      ],
    });
    assert.deepStrictEqual(unlockedMatch, {
      action: "collapse_into_final",
      removeDeltaEntryIds: ["e1", "e2"],
      metadata: {
        deltaCount: 2,
        firstObservedAt: "2026-12-13T03:00:01.000Z",
        lastObservedAt: "2026-12-13T03:00:02.000Z",
        collapsedDeltaEntryIds: ["e1", "e2"],
      },
    });

    const lockedMatch = planTranscriptFinalFold({
      nativeItemId: "msg_1",
      finalBlobHash: hCombined,
      combinedDeltasBlobHash: hCombined,
      deltas: [
        {
          entryId: "e1",
          sequence: 2,
          observedAt: "2026-12-13T03:00:01.000Z",
          contentBlobHash: sha256("Hello "),
          lockedInOutboxOrHub: true,
          byteLength: 6,
        },
        {
          entryId: "e2",
          sequence: 3,
          observedAt: "2026-12-13T03:00:02.000Z",
          contentBlobHash: sha256("world!"),
          lockedInOutboxOrHub: false,
          byteLength: 6,
        },
      ],
    });
    assert.deepStrictEqual(lockedMatch, {
      action: "append_referencing_deltas",
      replacesEquivalentEntryIds: ["e1", "e2"],
      metadata: {
        deltaCount: 2,
        firstObservedAt: "2026-12-13T03:00:01.000Z",
        lastObservedAt: "2026-12-13T03:00:02.000Z",
      },
    });

    const mismatch = planTranscriptFinalFold({
      nativeItemId: "msg_1",
      finalBlobHash: hOther,
      combinedDeltasBlobHash: hCombined,
      deltas: [
        {
          entryId: "e1",
          sequence: 2,
          observedAt: "2026-12-13T03:00:01.000Z",
          contentBlobHash: sha256("Hello "),
          lockedInOutboxOrHub: false,
          byteLength: 6,
        },
      ],
    });
    assert.deepStrictEqual(mismatch, { action: "append_distinct" });

    const missingId = planTranscriptFinalFold({
      nativeItemId: undefined,
      finalBlobHash: hCombined,
      combinedDeltasBlobHash: hCombined,
      deltas: [
        {
          entryId: "e1",
          sequence: 2,
          observedAt: "2026-12-13T03:00:01.000Z",
          contentBlobHash: hCombined,
          lockedInOutboxOrHub: false,
          byteLength: 12,
        },
      ],
    });
    assert.deepStrictEqual(missingId, { action: "append_distinct" });
  });

  void it("validates create, strict send (forbidding target switch), close force/keepWorktree, and gc schemas", () => {
    const now = "2026-12-13T03:00:00Z";
    const createReq = createSessionRequestSchema.parse({
      harness: "codex",
      model: "gpt-5-codex",
      workspace: "worktree",
      cwd: "/tmp/repo",
      requestId: "req-create-1",
    });
    assert.equal(createReq.workspace, "worktree");

    assert.equal(
      createSessionRequestSchema.safeParse({
        harness: "codex",
        model: "gpt-5-codex",
        workspace: "worktree",
        cwd: "/tmp/repo",
        prompt: "not-allowed-on-create",
      }).success,
      false,
    );

    const createdRes = createSessionResponseSchema.parse({
      session: {
        sessionId: "ses_c1",
        nodeId: "node-a",
        lifecycle: "open",
        summaryStatus: "created",
        executionTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "worktree",
          requestedCwd: "/tmp/repo",
          effectiveCwd: "/tmp/wt/ses_c1",
          worktreePath: "/tmp/wt/ses_c1",
          baseCommit: "abc123",
          keepWorktree: false,
          worktreeRetained: true,
        },
        archiveMode: "local_only",
        nativeContextRecoverable: false,
        turnCount: 0,
        createdAt: now,
        updatedAt: now,
      },
      idempotentReplay: false,
    });
    assert.equal(createdRes.session.summaryStatus, "created");

    const sendOk = sendTurnRequestSchema.parse({
      prompt: "continue work",
      requestId: "req-send-1",
    });
    assert.equal(sendOk.prompt, "continue work");
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "switch model",
        model: "other-model",
      }).success,
      false,
    );
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "switch harness",
        harness: "opencode",
      }).success,
      false,
    );

    assert.equal(typeof sendTurnResponseSchema.parse, "function");

    const closeParsed = closeRequestSchema.parse({
      force: true,
      keepWorktree: true,
    });
    assert.equal(closeParsed.force, true);
    assert.equal(closeParsed.keepWorktree, true);

    const gcReq = gcRequestSchema.parse({ idleWorkerMaxAgeMs: 5000 });
    assert.equal(gcReq.idleWorkerMaxAgeMs, 5000);

    const gcRes = gcResponseSchema.parse({
      nodeId: "node-a",
      observedAt: now,
      evictedWorkerCount: 1,
      evictedWorkerPids: [4321],
      removedWorktreePaths: ["/tmp/wt/ses_old"],
      retainedWorktreePaths: ["/tmp/wt/ses_dirty"],
      preservedGitRefs: ["refs/star/sessions/ses_old"],
    });
    assert.equal(gcRes.evictedWorkerCount, 1);
  });
});
