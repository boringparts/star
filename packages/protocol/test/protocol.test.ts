import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import * as protocolExports from "@star/protocol";
import {
  agentSessionSchema,
  assembleExportRecord,
  archiveFactSchema,
  archiveFactTypeSchema,
  archiveFactTypeValues,
  buildSafeAttachmentExportPath,
  buildToolCallDetail,
  canonicalJsonEqual,
  canonicalSha256,
  canonicalizeValue,
  canDispatchTurn,
  callerArchiveIntentSchema,
  closeReceiptSchema,
  closeRequestSchema,
  computeArchiveFactContentSha256,
  configApplyRequestSchema,
  configApplyResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  daemonDiagnosticsSchema,
  DEFAULT_PAGE_LIMIT,
  daemonErrorBodySchema,
  daemonHealthResponseSchema,
  daemonOwnerRecordSchema,
  daemonStatusResultSchema,
  daemonStopBlockerReasonSchema,
  daemonStopBlockerSchema,
  daemonStopHttpResponseSchema,
  daemonStopResultSchema,
  DEFAULT_MILESTONES_TAIL,
  doctorCallerEnvInputSchema,
  doctorCallerEnvSummarySchema,
  doctorOverallStatusSchema,
  ignoredLegacyUnknownTurnSchema,
  deriveAgentSessionSummary,
  dispatchOriginSchema,
  executionTargetSchema,
  factIdSchema,
  formatManagedSubagentCliFailure,
  gcRequestSchema,
  gcResponseSchema,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  hubDiagnosticsSchema,
  hubDispatchedItemSchema,
  hubDispatchedPageResponseSchema,
  hubErrorBodySchema,
  hubExecutionEventItemSchema,
  hubExecutionEventsPageResponseSchema,
  hubExecutionEventsQuerySchema,
  hubExportExecutionQuerySchema,
  hubHealthzResponseSchema,
  isArchiveExportRecordGap,
  isArchiveExportRecordIncomplete,
  hubIngestBatchAckSchema,
  hubIngestBatchRequestSchema,
  hubMilestonesListResponseSchema,
  hubMilestonesQuerySchema,
  hubModelsQuerySchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesQuerySchema,
  hubNodesResponseSchema,
  hubRecordCountsSchema,
  hubSessionDetailResponseSchema,
  hubSessionsQuerySchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  hubTurnSessionContextSchema,
  isExportRecordGap,
  isExportRecordIncomplete,
  isManagedSubagentEnv,
  isSafeRelativeExportPath,
  invokeRequestSchema,
  ledgerPageResponseSchema,
  LOCAL_IPC_PROTOCOL_VERSION,
  MAX_MILESTONE_AFTER_SEQ,
  MAX_MILESTONES_TAIL,
  MAX_PAGE_LIMIT,
  mergeNodeHarnesses,
  mergeObservedTargetsForExport,
  milestoneControlEventSchema,
  milestoneEventSchema,
  modelsQuerySchema,
  normalizeExportAttachmentRef,
  portableExportRecordSchema,
  milestonesQuerySchema,
  nodeIdParamSchema,
  nodeIdSchema,
  deriveReplyDeliveryStatus,
  nodeSetupResultSchema,
  observationGapSchema,
  paginationQuerySchema,
  planTranscriptFinalFold,
  quotaSnapshotSchema,
  rawCatalogSchema,
  reclaimedWorktreeEntrySchema,
  replyDeliveryStatusSchema,
  resolveWriteOriginResponseSchema,
  sendTurnRequestSchema,
  sendTurnResponseSchema,
  sha256HexSchema,
  sessionIdSchema,
  toolCallDetailResponseSchema,
  toolDetailQuerySchema,
  toolsPageResponseSchema,
  toTurnSummary,
  transcriptEntryIndexSchema,
  transcriptPageQuerySchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnIdSchema,
  turnObservationPayloadSchema,
  turnSchema,
  turnsPageResponseSchema,
  verifyHubArchiveProtocolHeader,
  turnSummarySchema,
  urlSafeIdSchema,
  usageLedgerEntrySchema,
  workspaceSchema,
  worktreeReclamationEvidenceSchema,
  worktreeReclamationFactPayloadSchema,
  worktreeReclamationFactSchema,
  type AgentSessionLifecycle,
  type AgentSessionSummaryStatus,
  type TurnStatus,
} from "@star/protocol";
import { protocolBuildManifest } from "@star/protocol/manifest";
import { z } from "zod";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function hash8(raw: string): string {
  return sha256(raw).slice(0, 8);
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
      replyDeliveryStatus: "unknown",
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
      harness: "codex",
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
      callerArchiveIntent: {
        hubUrlPresent: false,
        ingestTokenPresent: false,
      },
    });
    assert.equal(createReq.workspace, "worktree");
    assert.equal(
      createSessionRequestSchema.safeParse({
        harness: "codex",
        model: "gpt-5-codex",
        workspace: "worktree",
        cwd: "/tmp/repo",
        localOnly: true,
      }).success,
      false,
    );

    assert.equal(
      createSessionRequestSchema.safeParse({
        harness: "codex",
        model: "gpt-5-codex",
        workspace: "worktree",
        cwd: "/tmp/repo",
        archiveMode: "local_only",
      }).success,
      false,
    );

    const invokeReq = invokeRequestSchema.parse({
      harness: "codex",
      model: "gpt-5-codex",
      workspace: "inherit",
      cwd: "/tmp/repo",
      prompt: "run once",
      callerArchiveIntent: {
        hubUrlPresent: true,
        hubUrl: "http://127.0.0.1:4310",
        ingestTokenPresent: true,
        ingestTokenFingerprint: "0123456789abcdef",
      },
    });
    assert.equal(invokeReq.prompt, "run once");
    assert.equal(
      invokeRequestSchema.safeParse({
        harness: "codex",
        model: "gpt-5-codex",
        workspace: "inherit",
        cwd: "/tmp/repo",
        prompt: "run once",
        localOnly: true,
      }).success,
      false,
    );
    assert.equal(
      callerArchiveIntentSchema.safeParse({
        hubUrlPresent: true,
        hubUrl: "http://127.0.0.1:4310",
        ingestTokenPresent: true,
        ingestTokenError: "Invalid STAR_HUB_INGEST_TOKEN.",
      }).success,
      true,
    );
    assert.equal(
      callerArchiveIntentSchema.safeParse({
        hubUrlPresent: false,
        ingestTokenPresent: false,
        readTokenPresent: false,
      }).success,
      false,
    );
    assert.equal("hasReadToken" in doctorCallerEnvInputSchema.shape, false);
    assert.equal("hasReadToken" in doctorCallerEnvSummarySchema.shape, false);
    assert.equal(
      invokeRequestSchema.safeParse({
        harness: "codex",
        model: "gpt-5-codex",
        workspace: "inherit",
        cwd: "/tmp/repo",
        prompt: "bad override",
        archiveHubUrl: "http://127.0.0.1:4310",
      }).success,
      false,
    );
    assert.equal(
      callerArchiveIntentSchema.safeParse({
        hubUrlPresent: true,
        hubUrl: "http://127.0.0.1:4310",
        ingestTokenPresent: true,
        ingestToken: "plaintext-secret",
      }).success,
      false,
    );
    assert.equal(
      callerArchiveIntentSchema.safeParse({
        hubUrlPresent: false,
        ingestTokenPresent: true,
        ingestTokenFingerprint: "not-hex",
      }).success,
      false,
    );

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
      reused: false,
    });
    assert.equal(createdRes.session.summaryStatus, "created");
    assert.equal(createdRes.reused, false);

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
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "flip local only",
        localOnly: true,
      }).success,
      false,
    );
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "override hub",
        archiveMode: "local_only",
      }).success,
      false,
    );
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "override hub url",
        archiveHubUrl: "http://127.0.0.1:4310",
      }).success,
      false,
    );

    const sentRes = sendTurnResponseSchema.parse({
      session: createdRes.session,
      turn: {
        turnId: "trn_s1",
        sessionId: "ses_c1",
        turnSeq: 1,
        status: "running",
        replyDeliveryStatus: "pending",
        requestedTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        hasTranscriptGap: false,
        startedAt: now,
      },
      idempotentReplay: true,
      reused: true,
    });
    assert.equal(sentRes.reused, true);

    const closeParsed = closeRequestSchema.parse({
      force: true,
      keepWorktree: true,
    });
    assert.equal(closeParsed.force, true);
    assert.equal(closeParsed.keepWorktree, true);

    assert.equal("workspaceDirtyStateSchema" in protocolExports, false);

    const parsedWs = workspaceSchema.parse({
      mode: "worktree",
      requestedCwd: "/tmp/repo",
      effectiveCwd: "/tmp/wt/ses_c1",
      worktreePath: "/tmp/wt/ses_c1",
      baseCommit: "abc123",
      headCommit: "def456",
      dirty: {
        staged: true,
        unstaged: false,
        untrackedProtected: false,
        ignoredOnly: false,
      },
      preservedGitRef: "refs/star/sessions/ses_c1",
      keepWorktree: false,
      worktreeRetained: false,
      reclamation: {
        reclaimedAt: now,
        commitHash: "def456",
        preservedGitRef: "refs/star/sessions/ses_c1",
      },
    });
    assert.equal("headCommit" in parsedWs, false);
    assert.equal("dirty" in parsedWs, false);
    assert.equal("preservedGitRef" in parsedWs, false);
    assert.deepStrictEqual(parsedWs.reclamation, {
      reclaimedAt: now,
      commitHash: "def456",
      preservedGitRef: "refs/star/sessions/ses_c1",
    });
    assert.equal(parsedWs.creatorSessionId, undefined);
    assert.equal(parsedWs.activeUserSessionIds, undefined);

    const parsedSharedWs = workspaceSchema.parse({
      mode: "inherit",
      requestedCwd: "/tmp/wt/ses_c1/packages/sub",
      effectiveCwd: "/tmp/wt/ses_c1/packages/sub",
      keepWorktree: false,
      worktreeRetained: false,
      creatorSessionId: "ses_c1",
      activeUserSessionIds: ["ses_c1", "ses_c2"],
    });
    assert.equal(parsedSharedWs.creatorSessionId, "ses_c1");
    assert.deepStrictEqual(parsedSharedWs.activeUserSessionIds, [
      "ses_c1",
      "ses_c2",
    ]);
    assert.equal(Object.isFrozen(parsedSharedWs.activeUserSessionIds), true);
    assert.equal(
      workspaceSchema.safeParse({
        mode: "inherit",
        requestedCwd: "/tmp/repo",
        effectiveCwd: "/tmp/repo",
        keepWorktree: false,
        worktreeRetained: false,
        creatorSessionId: "../bad",
      }).success,
      false,
    );

    assert.equal(
      worktreeReclamationEvidenceSchema.safeParse({
        reclaimedAt: "not-iso",
        commitHash: "abc123",
        preservedGitRef: "refs/heads/main",
      }).success,
      false,
    );
    assert.equal(
      worktreeReclamationEvidenceSchema.safeParse({
        reclaimedAt: now,
        commitHash: "",
        preservedGitRef: "refs/heads/main",
      }).success,
      false,
    );

    const closeReceipt = closeReceiptSchema.parse({
      session: {
        ...createdRes.session,
        lifecycle: "closed",
        summaryStatus: "closed",
        workspace: parsedWs,
        closedAt: now,
      },
      worktreeRetained: false,
      preservedGitRef: "refs/star/sessions/ses_c1",
      reclamation: {
        reclaimedAt: now,
        commitHash: "def456",
        preservedGitRef: "refs/star/sessions/ses_c1",
      },
    });
    assert.equal(closeReceipt.reclamation?.commitHash, "def456");

    const gcReq = gcRequestSchema.parse({ idleWorkerMaxAgeMs: 5000 });
    assert.equal(gcReq.idleWorkerMaxAgeMs, 5000);

    const reclaimedEntry = reclaimedWorktreeEntrySchema.parse({
      sessionId: "ses_old",
      worktreePath: "/tmp/wt/ses_old",
      reclaimedAt: now,
      commitHash: "abc999",
      preservedGitRef: "refs/star/sessions/ses_old",
    });
    assert.equal(reclaimedEntry.commitHash, "abc999");

    // Non-URL-safe orphan worktree directory names reclaimed by gc must still parse.
    const orphanReclaimed = reclaimedWorktreeEntrySchema.parse({
      sessionId: "orphan worktree/dir:1",
      worktreePath: "/tmp/wt/orphan worktree/dir:1",
      reclaimedAt: now,
      commitHash: "abc998",
      preservedGitRef: "refs/star/sessions/orphan",
    });
    assert.equal(orphanReclaimed.sessionId, "orphan worktree/dir:1");
    assert.equal(
      reclaimedWorktreeEntrySchema.safeParse({
        sessionId: "",
        worktreePath: "/tmp/wt/empty",
        reclaimedAt: now,
        commitHash: "abc998",
        preservedGitRef: "refs/star/sessions/empty",
      }).success,
      false,
    );

    assert.equal(
      gcResponseSchema.safeParse({
        nodeId: "node-a",
        observedAt: now,
        evictedWorkerCount: 1,
        evictedWorkerPids: [4321],
        removedWorktreePaths: ["/tmp/wt/ses_old"],
        retainedWorktreePaths: ["/tmp/wt/ses_dirty"],
        preservedGitRefs: ["refs/star/sessions/ses_old"],
      }).success,
      false,
    );

    const gcRes = gcResponseSchema.parse({
      nodeId: "node-a",
      observedAt: now,
      evictedWorkerCount: 1,
      evictedWorkerPids: [4321],
      removedWorktreePaths: ["/tmp/wt/ses_old"],
      retainedWorktreePaths: ["/tmp/wt/ses_dirty"],
      preservedGitRefs: ["refs/star/sessions/ses_old"],
      reclaimedWorktrees: [reclaimedEntry],
    });
    assert.equal(gcRes.evictedWorkerCount, 1);
    assert.equal(gcRes.reclaimedWorktrees.length, 1);
    assert.equal(gcRes.reclaimedWorktrees[0]?.commitHash, "abc999");
  });

  void it("validates Hub ingest, ack/unconfirmed/conflict, readback, diagnostics, and credential-free RawCatalog contracts", () => {
    const now = "2026-12-13T03:00:00Z";
    assert.deepStrictEqual(hubHealthzResponseSchema.parse({ status: "ok" }), {
      status: "ok",
    });

    assert.equal(
      hubErrorBodySchema.parse({
        code: "UNAUTHORIZED",
        message: "Missing bearer token.",
      }).code,
      "UNAUTHORIZED",
    );

    assert.equal(
      nodeIdParamSchema.parse({ nodeId: "node-alpha" }).nodeId,
      "node-alpha",
    );
    assert.equal(
      "hubTranscriptSliceQuerySchema" in protocolExports,
      false,
      "hubTranscriptSliceQuerySchema must be removed from @star/protocol",
    );

    // RawCatalog must accept multi-provider same-name models while rejecting credentials/connection config.
    const multiProviderCatalog = rawCatalogSchema.parse({
      nodeId: "node-alpha",
      observedAt: now,
      harnesses: [
        {
          harness: "opencode",
          status: "ready",
          version: "2.4.5",
          observedAt: now,
        },
      ],
      models: [
        {
          harness: "opencode",
          model: "star-one/same/id",
          provider: "star-one",
          displayName: "same/id",
          supportedEfforts: ["low", "high"],
          defaultEffort: "low",
          enabled: true,
          observedAt: now,
        },
        {
          harness: "opencode",
          model: "star-two/same/id",
          provider: "star-two",
          displayName: "same/id",
          supportedEfforts: [],
          enabled: true,
          observedAt: now,
        },
      ],
    });
    assert.equal(multiProviderCatalog.models.length, 2);

    assert.equal(
      rawCatalogSchema.safeParse({
        nodeId: "node-alpha",
        observedAt: now,
        harnesses: [],
        models: [
          {
            harness: "opencode",
            model: "star-one/same/id",
            provider: "star-one",
            supportedEfforts: [],
            enabled: true,
            observedAt: now,
            settings: { apiKey: "secret-leak" },
          },
        ],
      }).success,
      false,
    );
    assert.equal(
      rawCatalogSchema.safeParse({
        nodeId: "node-alpha",
        observedAt: now,
        harnesses: [],
        models: [],
        headers: { Authorization: "Bearer leak" },
      }).success,
      false,
    );

    const blobContent = Buffer.from("assistant text", "utf8");
    const blobHash = sha256("assistant text");
    const session = {
      sessionId: "ses_hub_1",
      nodeId: "node-alpha",
      lifecycle: "open" as const,
      summaryStatus: "idle" as const,
      executionTarget: {
        harness: "opencode",
        model: "star-one/same/id",
        effort: "high",
      },
      effortSelection: "explicit" as const,
      observedTarget: {
        harnessVersion: "2.4.5",
        provider: "star-one",
        model: "star-one/same/id",
        effort: "high",
        nativeSessionId: "oc_ses_1",
      },
      workspace: {
        mode: "worktree" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/wt/ses_hub_1",
        worktreePath: "/wt/ses_hub_1",
        baseCommit: "1111111",
        keepWorktree: false,
        worktreeRetained: true,
      },
      archiveMode: "hub" as const,
      archiveHubUrl: "http://127.0.0.1:4310",
      nativeContextRecoverable: true,
      turnCount: 1,
      latestTurnId: "trn_hub_1",
      latestTurnStatus: "completed" as const,
      createdAt: now,
      updatedAt: now,
    };
    const turn = {
      turnId: "trn_hub_1",
      sessionId: "ses_hub_1",
      turnSeq: 1,
      status: "completed" as const,
      replyDeliveryStatus: "no_reply_body" as const,
      requestedTarget: session.executionTarget,
      effortSelection: "explicit" as const,
      observedTarget: session.observedTarget,
      hasTranscriptGap: false,
      startedAt: now,
      endedAt: now,
    };
    const attachmentPayload = {
      attachmentId: "att_ext_1",
      sessionId: "ses_hub_1",
      turnId: "trn_hub_1",
      delivery: "external_reference" as const,
      mediaType: "image/png",
      originalName: "diagram.png",
      externalUri: "https://example.invalid/diagram.png",
    };
    const entryPayload = {
      entryId: "ent_1",
      sessionId: "ses_hub_1",
      sequence: 1,
      turnId: "trn_hub_1",
      observedAt: now,
      source: "harness" as const,
      harness: "opencode",
      harnessVersion: "2.4.5",
      kind: "assistant_message" as const,
      role: "final" as const,
      contentBlobHash: blobHash,
      byteLength: blobContent.byteLength,
      completeness: "complete" as const,
      vendorField: { nested: "kept" },
    };
    const makeFact = <
      T extends {
        readonly factId: string;
        readonly factType:
          | "session_state"
          | "worktree_reclamation"
          | "turn_observation"
          | "milestone"
          | "transcript_entry"
          | "tool_call_observation"
          | "attachment"
          | "usage_ledger"
          | "quota_snapshot"
          | "ticket_graph_observation";
        readonly nodeId: string;
        readonly observedAt: string;
        readonly subject: Record<string, unknown>;
        readonly payload: Record<string, unknown>;
      },
    >(
      fact: T,
    ): T & { readonly contentSha256: string } => ({
      ...fact,
      contentSha256: computeArchiveFactContentSha256(fact),
    });

    assert.equal(
      factIdSchema.safeParse("fct_0123456789abcdef01234567").success,
      true,
    );
    assert.equal(factIdSchema.safeParse("..").success, false);
    assert.equal(sha256HexSchema.safeParse(blobHash).success, true);
    assert.equal(
      sha256HexSchema.safeParse(blobHash.toUpperCase()).success,
      false,
    );
    assert.deepStrictEqual(archiveFactTypeValues, [
      "session_state",
      "worktree_reclamation",
      "turn_observation",
      "milestone",
      "transcript_entry",
      "tool_call_observation",
      "attachment",
      "usage_ledger",
      "quota_snapshot",
      "ticket_graph_observation",
    ]);
    assert.equal(
      archiveFactTypeSchema.safeParse("turn_observation").success,
      true,
    );
    assert.equal(archiveFactTypeSchema.safeParse("turn").success, false);

    const sesFact = makeFact({
      factId: "fct_000000000000000000000001",
      factType: "session_state" as const,
      nodeId: "node-alpha",
      observedAt: now,
      subject: { sessionId: "ses_hub_1" },
      payload: session,
    });
    const turnFact = makeFact({
      factId: "fct_000000000000000000000002",
      factType: "turn_observation" as const,
      nodeId: "node-alpha",
      observedAt: now,
      subject: { sessionId: "ses_hub_1", turnId: "trn_hub_1" },
      payload: turn,
    });
    const attFact = makeFact({
      factId: "fct_000000000000000000000003",
      factType: "attachment" as const,
      nodeId: "node-alpha",
      observedAt: now,
      subject: {
        sessionId: "ses_hub_1",
        turnId: "trn_hub_1",
        attachmentId: "att_ext_1",
      },
      payload: attachmentPayload,
    });
    const entryFact = makeFact({
      factId: "fct_000000000000000000000004",
      factType: "transcript_entry" as const,
      nodeId: "node-alpha",
      observedAt: now,
      subject: {
        sessionId: "ses_hub_1",
        turnId: "trn_hub_1",
        entryId: "ent_1",
      },
      payload: entryPayload,
    });
    assert.equal(archiveFactSchema.safeParse(entryFact).success, true);
    assert.equal(
      computeArchiveFactContentSha256({
        factId: sesFact.factId,
        factType: sesFact.factType,
        nodeId: sesFact.nodeId,
        observedAt: sesFact.observedAt,
        subject: sesFact.subject,
        payload: { ...sesFact.payload },
      }),
      sesFact.contentSha256,
    );

    const batch = hubIngestBatchRequestSchema.parse({
      nodeId: "node-alpha",
      sentAt: now,
      blobs: [
        {
          blobHash,
          byteLength: blobContent.byteLength,
          encoding: "base64",
          contentBase64: blobContent.toString("base64"),
        },
      ],
      facts: [attFact, sesFact, turnFact, entryFact],
      telemetry: {
        sentAt: now,
        catalog: multiProviderCatalog,
      },
    });
    assert.equal(batch.facts.length, 4);
    assert.equal(
      hubIngestBatchRequestSchema.safeParse({
        nodeId: "node-alpha",
        sentAt: now,
        blobs: [],
        attachments: [],
        sessions: [],
        turns: [],
        transcriptEntries: [],
        toolCalls: [],
        milestones: [],
        usageLedger: [],
        quotaSnapshots: [],
      }).success,
      false,
    );

    const ack = hubIngestBatchAckSchema.parse({
      ackedBlobs: [{ blobHash, disposition: "stored" }],
      acked: [
        {
          factId: sesFact.factId,
          factType: "session_state",
          contentSha256: sesFact.contentSha256,
          disposition: "stored",
        },
      ],
      unconfirmed: [
        {
          factId: "fct_000000000000000000000005",
          factType: "transcript_entry",
          reason: "MISSING_BLOB",
          missingId: blobHash,
        },
      ],
      conflicts: [
        {
          factId: entryFact.factId,
          factType: "transcript_entry",
          reason: "FACT_ID_CONTENT_CONFLICT",
          existingFactId: entryFact.factId,
          existingContentSha256: sha256("hash_old"),
          incomingContentSha256: sha256("hash_new"),
          message: "Conflicting content for factId.",
        },
      ],
    });
    assert.equal(ack.unconfirmed[0]?.reason, "MISSING_BLOB");
    assert.equal(ack.acked[0]?.disposition, "stored");

    const reclaimedPayload = worktreeReclamationFactPayloadSchema.parse({
      worktreePath: "/tmp/wt/ses_hub_1",
      repoRoot: "/tmp/repo",
      baseCommit: "abc123",
      outcome: "reclaimed",
      reclamation: {
        reclaimedAt: now,
        commitHash: "def456",
        preservedGitRef: "refs/star/sessions/ses_hub_1",
      },
    });
    assert.equal(reclaimedPayload.outcome, "reclaimed");

    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "reclaimed",
      }).success,
      false,
    );
    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "reclaimed",
        reclamation: {
          reclaimedAt: now,
          commitHash: "def456",
          preservedGitRef: "refs/star/sessions/ses_hub_1",
        },
        retentionReason: "dirty_workspace",
        retentionDetail: "must not appear",
      }).success,
      false,
    );

    const retainedPayload = worktreeReclamationFactPayloadSchema.parse({
      worktreePath: "/tmp/wt/ses_hub_1",
      outcome: "retained",
      retentionReason: "explicit_keep",
      retentionDetail: "keepWorktree enabled",
    });
    assert.equal(retainedPayload.outcome, "retained");
    assert.equal(retainedPayload.final, undefined);

    const finalRetainedPayload = worktreeReclamationFactPayloadSchema.parse({
      worktreePath: "/tmp/wt/ses_hub_1",
      outcome: "retained",
      retentionReason: "explicit_keep",
      retentionDetail: "keepWorktree finalized",
      final: true,
    });
    assert.equal(finalRetainedPayload.outcome, "retained");
    assert.equal(finalRetainedPayload.final, true);

    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "retained",
        retentionReason: "dirty_workspace",
        retentionDetail: "uncommitted changes",
        final: true,
      }).success,
      false,
    );

    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "retained",
        retentionReason: "explicit_keep",
        retentionDetail: "deferred while shared",
        final: false,
      }).success,
      true,
    );

    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "retained",
        retentionReason: "explicit_keep",
        retentionDetail: "keepWorktree finalized",
        final: true,
        reclamation: {
          reclaimedAt: now,
          commitHash: "def456",
          preservedGitRef: "refs/star/sessions/ses_hub_1",
        },
      }).success,
      false,
    );

    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "retained",
        retentionReason: "explicit_keep",
      }).success,
      false,
    );
    assert.equal(
      worktreeReclamationFactPayloadSchema.safeParse({
        worktreePath: "/tmp/wt/ses_hub_1",
        outcome: "retained",
        retentionReason: "explicit_keep",
        retentionDetail: "keepWorktree enabled",
        reclamation: {
          reclaimedAt: now,
          commitHash: "def456",
          preservedGitRef: "refs/star/sessions/ses_hub_1",
        },
      }).success,
      false,
    );

    const wtFact = makeFact({
      factId: "fct_000000000000000000000009",
      factType: "worktree_reclamation" as const,
      nodeId: "node-alpha",
      observedAt: now,
      subject: { sessionId: "ses_hub_1" },
      payload: reclaimedPayload,
    });
    assert.equal(worktreeReclamationFactSchema.safeParse(wtFact).success, true);
    assert.equal(archiveFactSchema.safeParse(wtFact).success, true);

    const retainedWs = workspaceSchema.parse({
      mode: "worktree",
      requestedCwd: "/tmp/repo",
      effectiveCwd: "/tmp/wt/ses_hub_1",
      worktreePath: "/tmp/wt/ses_hub_1",
      keepWorktree: false,
      worktreeRetained: true,
      worktreeRetainedReason: "shared_in_use",
      worktreeRetainedDetail: "Still used by ses_peer.",
    });
    assert.equal(retainedWs.worktreeRetainedReason, "shared_in_use");
    assert.equal(retainedWs.worktreeRetainedDetail, "Still used by ses_peer.");

    const eventsPage = hubExecutionEventsPageResponseSchema.parse({
      items: [
        { ...sesFact, sessionId: "ses_hub_1", receivedAt: now },
        { ...wtFact, sessionId: "ses_hub_1", receivedAt: now },
      ],
    });
    assert.equal(eventsPage.items.length, 2);
    assert.equal(
      hubIngestBatchAckSchema.safeParse({
        acked: [
          {
            factKind: "blob",
            factId: blobHash,
            factHash: blobHash,
          },
        ],
        unconfirmed: [],
        conflicts: [],
      }).success,
      false,
    );

    const diag = hubDiagnosticsSchema.parse({
      observedAt: now,
      storage: {
        dbBytes: 8192,
        blobBytes: 14,
        compressedBlobBytes: 14,
        attachmentBytes: 0,
        sessionsCount: 1,
        turnsCount: 1,
        transcriptEntriesCount: 1,
        transcriptGapsCount: 0,
        usageLedgerCount: 0,
      },
      nodes: [
        {
          nodeId: "node-alpha",
          lastHeartbeatAt: now,
          catalogObservedAt: now,
        },
      ],
    });
    assert.equal(diag.nodes[0]?.nodeId, "node-alpha");

    const nodeDetail = hubNodeDetailResponseSchema.parse({
      nodeId: "node-alpha",
      lastHeartbeatAt: now,
      catalogObservedAt: now,
      catalog: multiProviderCatalog,
      harnesses: multiProviderCatalog.harnesses,
      quotaSnapshots: [],
      sessions: [session],
      sessionsCount: 1,
    });
    assert.equal(nodeDetail.sessionsCount, 1);
    assert.equal(nodeDetail.harnesses.length, 1);
    assert.equal(
      hubNodeDetailResponseSchema.safeParse({
        nodeId: "node-alpha",
        lastHeartbeatAt: now,
        quotaSnapshots: [],
        sessions: [session],
        sessionsCount: 1,
      }).success,
      false,
    );

    const counts = hubRecordCountsSchema.parse({
      toolCallsCount: 2,
      transcriptEntriesCount: 5,
      transcriptGapsCount: 1,
      milestonesCount: 3,
      usageLedgerCount: 1,
    });
    assert.equal(counts.milestonesCount, 3);
    assert.equal(
      hubRecordCountsSchema.safeParse({
        toolCallsCount: -1,
        transcriptEntriesCount: 0,
        transcriptGapsCount: 0,
        milestonesCount: 0,
        usageLedgerCount: 0,
      }).success,
      false,
    );

    const turnWithBodies = {
      ...turn,
      promptText: "Large prompt body",
      resultText: "Large result body",
    };
    const sessionDetail = hubSessionDetailResponseSchema.parse({
      session,
      nodeLastHeartbeatAt: now,
      latestTurn: toTurnSummary(turnWithBodies),
      turnsCount: 1,
      ...counts,
    });
    assert.equal(sessionDetail.session.summaryStatus, "idle");
    assert.equal(sessionDetail.nodeLastHeartbeatAt, now);
    assert.equal(sessionDetail.turnsCount, 1);
    assert.equal(sessionDetail.latestTurn?.turnId, "trn_hub_1");
    assert.equal(sessionDetail.latestTurn?.hasPromptText, true);
    assert.equal(sessionDetail.latestTurn?.hasResultText, true);
    assert.equal("promptText" in (sessionDetail.latestTurn ?? {}), false);
    assert.equal("resultText" in (sessionDetail.latestTurn ?? {}), false);
    for (const forbiddenKey of [
      "turns",
      "toolCalls",
      "transcriptEntries",
      "transcriptEntriesTotalCount",
      "nextTranscriptCursor",
      "milestones",
      "usageLedger",
    ] as const) {
      assert.equal(forbiddenKey in sessionDetail, false);
    }

    const emptySessionDetail = hubSessionDetailResponseSchema.parse({
      session: {
        ...session,
        summaryStatus: "created" as const,
        turnCount: 0,
        latestTurnId: undefined,
        latestTurnStatus: undefined,
      },
      turnsCount: 0,
      toolCallsCount: 0,
      transcriptEntriesCount: 0,
      transcriptGapsCount: 0,
      milestonesCount: 1,
      usageLedgerCount: 0,
    });
    assert.equal(emptySessionDetail.turnsCount, 0);
    assert.equal(emptySessionDetail.latestTurn, undefined);

    const sessionContext = hubTurnSessionContextSchema.parse({
      sessionId: session.sessionId,
      nodeId: session.nodeId,
      lifecycle: session.lifecycle,
      executionTarget: session.executionTarget,
      effortSelection: session.effortSelection,
      workspace: session.workspace,
      archiveMode: session.archiveMode,
      archiveHubUrl: session.archiveHubUrl,
      summaryStatus: "idle",
      latestTurnId: "trn_later",
      latestTurnStatus: "running",
    });
    assert.equal("summaryStatus" in sessionContext, false);
    assert.equal("latestTurnId" in sessionContext, false);
    assert.equal("latestTurnStatus" in sessionContext, false);

    const turnDetail = hubTurnDetailResponseSchema.parse({
      sessionContext,
      nodeLastHeartbeatAt: now,
      turn: turnWithBodies,
      toolCallsCount: 1,
      transcriptEntriesCount: 3,
      transcriptGapsCount: 0,
      milestonesCount: 2,
      usageLedgerCount: 1,
    });
    assert.equal(turnDetail.turn.turnId, "trn_hub_1");
    assert.equal(turnDetail.turn.promptText, "Large prompt body");
    assert.equal(turnDetail.turn.resultText, "Large result body");
    assert.equal(turnDetail.nodeLastHeartbeatAt, now);
    for (const forbiddenKey of [
      "session",
      "toolCalls",
      "transcriptEntries",
      "transcriptEntriesTotalCount",
      "nextTranscriptCursor",
      "milestones",
      "usageLedger",
    ] as const) {
      assert.equal(forbiddenKey in turnDetail, false);
    }
    assert.equal(
      hubTurnDetailResponseSchema.safeParse({
        session,
        turn,
        toolCallsCount: 0,
        transcriptEntriesCount: 0,
        transcriptGapsCount: 0,
        milestonesCount: 0,
        usageLedgerCount: 0,
      }).success,
      false,
    );
  });

  void it("validates Hub query, pagination, export record, and safe attachment export path contracts", () => {
    assert.equal(
      buildSafeAttachmentExportPath("att_1", "../../dir/my file (v1).png"),
      `attachments/att_1-${hash8("att_1")}-my_file__v1_.png`,
    );
    assert.equal(
      buildSafeAttachmentExportPath("att_2"),
      `attachments/att_2-${hash8("att_2")}-attachment.bin`,
    );
    // Leading-dot stripping and 80-char truncation must never collide across distinct IDs.
    assert.notEqual(
      buildSafeAttachmentExportPath(".att_1", "report.png"),
      buildSafeAttachmentExportPath("..att_1", "report.png"),
    );
    const longPrefix = "a".repeat(85);
    assert.notEqual(
      buildSafeAttachmentExportPath(`${longPrefix}_1`, "report.png"),
      buildSafeAttachmentExportPath(`${longPrefix}_2`, "report.png"),
    );

    assert.equal(isSafeRelativeExportPath("attachments/att_1-file.bin"), true);
    assert.equal(
      isSafeRelativeExportPath(`attachments/att_1-${hash8("att_1")}-file.bin`),
      true,
    );
    assert.equal(isSafeRelativeExportPath("transcript.jsonl"), false);
    assert.equal(isSafeRelativeExportPath("attachments"), false);
    assert.equal(isSafeRelativeExportPath("attachments/"), false);
    assert.equal(isSafeRelativeExportPath("attachments/."), false);
    assert.equal(isSafeRelativeExportPath("attachments/.."), false);
    assert.equal(isSafeRelativeExportPath("attachments/.hidden"), false);
    assert.equal(isSafeRelativeExportPath("attachments/foo/bar.bin"), false);
    assert.equal(isSafeRelativeExportPath("other/file.bin"), false);
    assert.equal(isSafeRelativeExportPath("../escape.bin"), false);
    assert.equal(isSafeRelativeExportPath("/abs/path.bin"), false);
    assert.equal(isSafeRelativeExportPath("attachments/../escape.bin"), false);
    assert.equal(isSafeRelativeExportPath("attachments\\win.bin"), false);

    assert.deepStrictEqual(
      hubNodesQuerySchema.parse({
        nodeId: "node-a",
        cursor: "c1",
        limit: "25",
      }),
      { nodeId: "node-a", cursor: "c1", limit: 25 },
    );
    assert.equal(hubNodesQuerySchema.safeParse({ limit: "0" }).success, false);
    assert.equal(
      hubNodesQuerySchema.safeParse({ limit: "1001" }).success,
      false,
    );

    const multiSlashModel = "vendor/same/id+v #1";
    assert.deepStrictEqual(
      hubModelsQuerySchema.parse({
        harness: "opencode",
        provider: "star-one",
        model: multiSlashModel,
        limit: "10",
      }),
      {
        harness: "opencode",
        provider: "star-one",
        model: multiSlashModel,
        limit: 10,
      },
    );

    assert.deepStrictEqual(
      hubSessionsQuerySchema.parse({
        summaryStatus: "idle",
        model: multiSlashModel,
      }),
      { summaryStatus: "idle", model: multiSlashModel },
    );
    assert.equal(
      hubSessionsQuerySchema.safeParse({ summaryStatus: "not_a_status" })
        .success,
      false,
    );

    assert.equal(
      hubExportExecutionQuerySchema.safeParse({
        from: "2026-12-13T10:00:00Z",
        to: "2026-12-13T09:00:00Z",
      }).success,
      false,
    );
    assert.equal(
      hubExportExecutionQuerySchema.safeParse({
        from: "2026-12-13T10:00:00",
      }).success,
      false,
    );
    assert.deepStrictEqual(
      hubExportExecutionQuerySchema.parse({
        nodeId: "node-a",
        sessionId: "ses_1",
        turnId: "trn_1",
        from: "2026-12-13T09:00:00Z",
        to: "2026-12-13T10:00:00+00:00",
      }),
      {
        nodeId: "node-a",
        sessionId: "ses_1",
        turnId: "trn_1",
        from: "2026-12-13T09:00:00Z",
        to: "2026-12-13T10:00:00+00:00",
      },
    );
    assert.equal(
      hubExecutionEventsQuerySchema.safeParse({
        recordKind: "tool_call_observation",
        sessionId: "ses_1",
        toolCallId: "call_1",
      }).success,
      true,
    );
    assert.equal(
      hubExecutionEventsQuerySchema.safeParse({
        toolCallId: "call_1",
      }).success,
      false,
    );
    assert.equal(
      hubExecutionEventsQuerySchema.safeParse({
        unknownFilter: "x",
      }).success,
      false,
    );
    assert.equal(
      hubExecutionEventsQuerySchema.safeParse({
        from: "2026-12-13T10:00:00Z",
        to: "2026-12-13T09:00:00Z",
      }).success,
      false,
    );
    const execEvent = hubExecutionEventItemSchema.parse({
      factId: "fct_1",
      factType: "tool_call_observation",
      nodeId: "node-a",
      sessionId: "ses_1",
      turnId: "trn_1",
      toolCallId: "call_1",
      observedAt: "2026-12-13T09:30:00Z",
      receivedAt: "2026-12-13T09:40:00Z",
      contentSha256: "a".repeat(64),
      subject: { sessionId: "ses_1", turnId: "trn_1", toolCallId: "call_1" },
      payload: { status: "running", toolCallId: "call_1" },
    });
    assert.equal(execEvent.toolCallId, "call_1");
    assert.equal(
      hubExecutionEventsPageResponseSchema.parse({ items: [execEvent] }).items
        .length,
      1,
    );
    assert.equal(
      hubExecutionEventItemSchema.safeParse({
        ...execEvent,
        factType: "ticket_graph_observation",
      }).success,
      false,
    );

    const now = "2026-12-13T03:00:00Z";
    const nodesRes = hubNodesResponseSchema.parse({
      items: [
        {
          nodeId: "node-a",
          lastHeartbeatAt: now,
          harnesses: [{ harness: "codex", status: "ready", observedAt: now }],
          quotaSnapshots: [],
          modelsCount: 0,
          sessionsCount: 0,
          transcriptGapsCount: 0,
        },
      ],
      totalCount: 1,
    });
    assert.equal(nodesRes.items[0]?.nodeId, "node-a");

    const modelsRes = hubModelsResponseSchema.parse({
      items: [
        {
          nodeId: "node-a",
          catalogObservedAt: now,
          harness: "opencode",
          model: multiSlashModel,
          provider: "star-one",
          supportedEfforts: ["high"],
          enabled: true,
          observedAt: now,
        },
      ],
      totalCount: 1,
    });
    assert.equal(modelsRes.items[0]?.model, multiSlashModel);

    const sessionsRes = hubSessionsResponseSchema.parse({
      items: [
        {
          sessionId: "ses_1",
          nodeId: "node-a",
          lifecycle: "open",
          summaryStatus: "idle",
          executionTarget: { harness: "opencode", model: multiSlashModel },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: "/repo",
            effectiveCwd: "/repo",
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          nativeContextRecoverable: true,
          turnCount: 1,
          latestTurnId: "trn_1",
          latestTurnStatus: "completed",
          createdAt: now,
          updatedAt: now,
          transcriptGapsCount: 0,
        },
      ],
      totalCount: 1,
    });
    assert.equal(sessionsRes.items[0]?.transcriptGapsCount, 0);

    const exportRec = portableExportRecordSchema.parse({
      entryId: "ent_1",
      sessionId: "ses_1",
      sequence: 1,
      turnId: "trn_1",
      observedAt: now,
      source: "harness",
      harness: "opencode",
      harnessVersion: "2.4.5",
      kind: "native_other",
      nativeType: "custom.event",
      role: "standalone",
      byteLength: 2,
      completeness: "complete",
      contentText: "ok",
      nativePayload: { raw: 1 },
      vendorUnknownField: "kept",
      nodeId: "node-a",
      sessionLifecycle: "open",
      sessionSummaryStatus: "idle",
      executionTarget: { harness: "opencode", model: multiSlashModel },
      effortSelection: "harness_default",
      workspace: {
        mode: "inherit",
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      turnSeq: 1,
      turnStatus: "completed",
      turnHasTranscriptGap: false,
    });
    assert.equal(
      (exportRec as Record<string, unknown>).vendorUnknownField,
      "kept",
    );

    // v2 archive.jsonl multi-record-type schema checks.
    const txArchiveRec = archiveExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "transcript_entry",
      factId: "fct_tx_1",
      nodeId: "node-a",
      entryId: "ent_1",
      sessionId: "ses_1",
      sequence: 1,
      turnId: "trn_1",
      observedAt: now,
      source: "harness",
      kind: "assistant_message",
      role: "final",
      byteLength: 2,
      completeness: "complete",
      contentText: "ok",
      vendorExtra: { preserved: true },
    });
    assert.deepStrictEqual(
      (txArchiveRec as Record<string, unknown>).vendorExtra,
      { preserved: true },
    );
    assert.equal(
      archiveExportRecordSchema.safeParse({
        ...txArchiveRec,
        usageLedger: [],
      }).success,
      false,
    );

    const turnIncomplete = archiveExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "turn",
      turnId: "trn_1",
      sessionId: "ses_1",
      nodeId: "node-a",
      turnSeq: 1,
      status: "completed",
      replyDeliveryStatus: "delivery_failed",
      requestedTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      hasTranscriptGap: false,
      startedAt: now,
    });
    assert.equal(isArchiveExportRecordIncomplete(turnIncomplete), true);
    assert.equal(isArchiveExportRecordGap(turnIncomplete), false);

    const turnObsGap = archiveExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "turn_observation",
      factId: "fct_to_1",
      nodeId: "node-a",
      sessionId: "ses_1",
      turnId: "trn_1",
      observedAt: now,
      contentSha256: "b".repeat(64),
      turnSeq: 1,
      status: "completed",
      replyDeliveryStatus: "delivered",
      hasTranscriptGap: false,
      observationGaps: [
        { scope: "history", code: "capture_failed", message: "missing" },
      ],
    });
    assert.equal(isArchiveExportRecordIncomplete(turnObsGap), true);

    const toolUnknown = archiveExportRecordSchema.parse({
      schemaVersion: 2,
      recordType: "tool_call_observation",
      factId: "fct_tc_1",
      nodeId: "node-a",
      sessionId: "ses_1",
      turnId: "trn_1",
      toolCallId: "call_1",
      observedAt: now,
      contentSha256: "c".repeat(64),
      toolCall: {
        toolCallId: "call_1",
        sessionId: "ses_1",
        turnId: "trn_1",
        toolName: "shell",
        status: "unknown",
        startedAt: now,
        completeness: "complete",
      },
    });
    assert.equal(isArchiveExportRecordIncomplete(toolUnknown), true);

    const txOmitted = archiveExportRecordSchema.parse({
      ...txArchiveRec,
      omittedBytes: 12,
    });
    assert.equal(isArchiveExportRecordGap(txOmitted), true);
    assert.equal(isArchiveExportRecordIncomplete(txOmitted), true);

    const txPartial = archiveExportRecordSchema.parse({
      ...txArchiveRec,
      completeness: "partial_interrupted",
    });
    assert.equal(isArchiveExportRecordGap(txPartial), false);
    assert.equal(isArchiveExportRecordIncomplete(txPartial), true);

    const outMeta = archiveExportOutputSchema.parse({
      outDir: "/tmp/out",
      archivePath: "/tmp/out/archive.jsonl",
      exportKind: "execution_window",
      recordsCount: 0,
      recordCountsByType: {},
      gapsCount: 0,
      complete: true,
      inlineAttachmentsDownloaded: 0,
      externalReferencesCount: 0,
      totalAttachmentBytes: 0,
      attachmentPaths: [],
    });
    assert.equal(outMeta.exportKind, "execution_window");
  });

  void it("supports target_diverged milestones, targetDivergence turn metadata, canonical JSON hashing, and manifest completeness", () => {
    const milestone = milestoneEventSchema.parse({
      milestoneId: "mil_div_1",
      sessionId: "ses_1",
      sequence: 4,
      turnId: "trn_1",
      kind: "target_diverged",
      observedAt: "2026-04-01T00:00:00.000Z",
      summary: "Harness ran model-b instead of requested model-a.",
    });
    assert.equal(milestone.kind, "target_diverged");

    const parsedTurn = turnSchema.parse({
      turnId: "trn_1",
      sessionId: "ses_1",
      turnSeq: 1,
      status: "completed",
      replyDeliveryStatus: "no_reply_body",
      requestedTarget: {
        harness: "codex",
        model: "model-a",
        effort: "high",
      },
      effortSelection: "explicit",
      observedTarget: {
        provider: "openai",
        model: "model-b",
        effort: "low",
      },
      targetDivergence: {
        requested: {
          harness: "codex",
          model: "model-a",
          effort: "high",
        },
        observed: {
          provider: "openai",
          model: "model-b",
          effort: "low",
        },
        reason: "model_and_effort_changed",
      },
      hasTranscriptGap: false,
      startedAt: "2026-04-01T00:00:00.000Z",
    });
    assert.equal(parsedTurn.targetDivergence?.observed.model, "model-b");

    const objA = JSON.parse(
      '{"b":1,"a":2,"__proto__":{"polluted":true},"nested":{"z":9,"y":8,"constructor":"skip"}}',
    ) as unknown;
    const objB = { nested: { y: 8, z: 9 }, a: 2, b: 1 };
    assert.equal(canonicalJsonEqual(objA, objB), true);
    assert.equal(canonicalSha256(objA), canonicalSha256(objB));
    const canonA = canonicalizeValue(objA) as Record<string, unknown>;
    assert.equal(Object.hasOwn(canonA, "__proto__"), false);

    const srcDir = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../src",
    );
    const collectTsModules = (dir: string, prefix = ""): string[] => {
      const modules: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          modules.push(
            ...collectTsModules(
              path.join(dir, entry.name),
              `${prefix}${entry.name}/`,
            ),
          );
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          modules.push(`${prefix}${entry.name.replace(/\.ts$/u, "")}`);
        }
      }
      return modules;
    };
    const actualModules = collectTsModules(srcDir).sort();
    assert.deepEqual([...protocolBuildManifest.modules].sort(), actualModules);
    assert.deepStrictEqual(protocolBuildManifest.subpaths, {
      "export-delivery": "node/export-delivery.js",
    });
  });

  void it("rejects '.' and '..' in urlSafeIdSchema without lookahead while preserving valid dotted IDs and JSON Schema export", () => {
    for (const validId of [
      "ses_1",
      "trn_1",
      "a.b-c_1",
      ".a",
      "._1",
      "..a",
      "...",
      "a..b",
      "a.",
    ]) {
      assert.equal(
        urlSafeIdSchema.safeParse(validId).success,
        true,
        `Expected valid ID '${validId}' to pass urlSafeIdSchema`,
      );
    }

    for (const invalidId of ["", ".", "..", "a/b", "../x", "a b"]) {
      assert.equal(
        urlSafeIdSchema.safeParse(invalidId).success,
        false,
        `Expected invalid ID '${invalidId}' to fail urlSafeIdSchema`,
      );
      assert.equal(sessionIdSchema.safeParse(invalidId).success, false);
      assert.equal(turnIdSchema.safeParse(invalidId).success, false);
    }

    const exported = z.toJSONSchema(urlSafeIdSchema, {
      target: "draft-2020-12",
    }) as { readonly type?: unknown; readonly pattern?: unknown };
    assert.equal(exported.type, "string");
    assert.equal(typeof exported.pattern, "string");
    assert.equal(String(exported.pattern).includes("(?!"), false);
  });

  void it("merges catalog and diagnostics harness health across single-source, offset-normalized equal instants, newer instants, duplicates, and deterministic sorting", () => {
    const t0Utc = "2026-12-13T10:00:00.000Z";
    const t0Offset = "2026-12-13T18:00:00+08:00";
    const t1Utc = "2026-12-13T10:01:00Z";
    const t1Offset = "2026-12-13T18:01:00+08:00";

    // Single source: diagnostics only or catalog only, sorted deterministically by harness.
    assert.deepStrictEqual(
      mergeNodeHarnesses(
        [],
        [
          { harness: "opencode", status: "ready", observedAt: t0Utc },
          { harness: "codex", status: "auth_failed", observedAt: t0Utc },
        ],
      ),
      [
        { harness: "codex", status: "auth_failed", observedAt: t0Utc },
        { harness: "opencode", status: "ready", observedAt: t0Utc },
      ],
    );

    assert.deepStrictEqual(
      mergeNodeHarnesses(
        [
          { harness: "opencode", status: "ready", observedAt: t0Utc },
          { harness: "agy", status: "not_found", observedAt: t0Utc },
        ],
        [],
      ),
      [
        { harness: "agy", status: "not_found", observedAt: t0Utc },
        { harness: "opencode", status: "ready", observedAt: t0Utc },
      ],
    );

    // Same instant represented with +08:00 vs Z: diagnostics wins regardless of which side holds the offset.
    const sameInstantCatalogOffset = mergeNodeHarnesses(
      [
        {
          harness: "codex",
          status: "ready",
          version: "0.177.0",
          observedAt: t0Offset,
        },
      ],
      [
        {
          harness: "codex",
          status: "protocol_error",
          message: "diag won tie",
          observedAt: t0Utc,
        },
      ],
    );
    assert.deepStrictEqual(sameInstantCatalogOffset, [
      {
        harness: "codex",
        status: "protocol_error",
        message: "diag won tie",
        observedAt: t0Utc,
      },
    ]);

    const sameInstantDiagOffset = mergeNodeHarnesses(
      [
        {
          harness: "codex",
          status: "ready",
          version: "0.177.0",
          observedAt: t0Utc,
        },
      ],
      [
        {
          harness: "codex",
          status: "protocol_error",
          message: "diag won tie",
          observedAt: t0Offset,
        },
      ],
    );
    assert.deepStrictEqual(sameInstantDiagOffset, [
      {
        harness: "codex",
        status: "protocol_error",
        message: "diag won tie",
        observedAt: t0Offset,
      },
    ]);

    // Newer observation instant wins across different offset formats and intra-source duplicates deduplicate.
    const newerAndDeduped = mergeNodeHarnesses(
      [
        { harness: "opencode", status: "spawn_failed", observedAt: t0Utc },
        { harness: "opencode", status: "ready", observedAt: t1Offset },
        { harness: "codex", status: "ready", observedAt: t1Utc },
        { harness: "mcode", status: "ready", observedAt: t0Utc },
      ],
      [
        { harness: "codex", status: "auth_failed", observedAt: t0Offset },
        { harness: "agy", status: "auth_failed", observedAt: t0Utc },
      ],
    );
    assert.deepStrictEqual(
      newerAndDeduped.map((entry) => ({
        harness: entry.harness,
        status: entry.status,
        observedAt: entry.observedAt,
      })),
      [
        { harness: "agy", status: "auth_failed", observedAt: t0Utc },
        { harness: "codex", status: "ready", observedAt: t1Utc },
        { harness: "mcode", status: "ready", observedAt: t0Utc },
        { harness: "opencode", status: "ready", observedAt: t1Offset },
      ],
    );
  });

  void it("validates milestone query bounds, turnId scope, and control stream events", () => {
    assert.equal(MAX_MILESTONES_TAIL, 1_000_000);
    assert.equal(MAX_MILESTONE_AFTER_SEQ, Number.MAX_SAFE_INTEGER);

    assert.deepStrictEqual(
      milestonesQuerySchema.parse({
        turnId: "trn_1",
        tail: "1",
        afterSeq: "0",
        follow: "true",
      }),
      {
        turnId: "trn_1",
        tail: 1,
        afterSeq: 0,
        follow: "true",
      },
    );
    assert.equal(
      milestonesQuerySchema.parse({
        tail: String(MAX_MILESTONES_TAIL),
        afterSeq: String(MAX_MILESTONE_AFTER_SEQ),
      }).tail,
      MAX_MILESTONES_TAIL,
    );

    for (const badTail of [
      "0",
      "-1",
      "1.5",
      "abc",
      "1000001",
      "1000000000000000000000",
    ]) {
      assert.equal(
        milestonesQuerySchema.safeParse({ tail: badTail }).success,
        false,
        `Expected tail=${badTail} to fail`,
      );
    }

    for (const badAfterSeq of [
      "-1",
      "1.5",
      "abc",
      "9007199254740992",
      "1000000000000000000000",
    ]) {
      assert.equal(
        milestonesQuerySchema.safeParse({ afterSeq: badAfterSeq }).success,
        false,
        `Expected afterSeq=${badAfterSeq} to fail`,
      );
    }

    for (const badTurnId of [".", "..", "trn/1"]) {
      assert.equal(
        milestonesQuerySchema.safeParse({ turnId: badTurnId }).success,
        false,
      );
    }

    assert.deepStrictEqual(
      milestoneControlEventSchema.parse({
        type: "daemon_stopping",
        sessionId: "ses_1",
        lastSeq: 12,
        reason: "Daemon is shutting down.",
      }),
      {
        type: "daemon_stopping",
        sessionId: "ses_1",
        lastSeq: 12,
        reason: "Daemon is shutting down.",
      },
    );
    assert.equal(
      milestoneControlEventSchema.safeParse({
        type: "turn_unknown",
        sessionId: "ses_1",
        turnId: "trn_1",
        lastSeq: 0,
        reason: "Turn state is unknown.",
      }).success,
      true,
    );
    assert.equal(
      milestoneControlEventSchema.safeParse({
        type: "daemon_stopping",
        sessionId: "ses_1",
        lastSeq: -1,
        reason: "bad",
      }).success,
      false,
    );
  });

  void it("validates hub milestone query bounds and response payload envelope", () => {
    assert.equal(DEFAULT_MILESTONES_TAIL, 50);

    assert.deepStrictEqual(hubMilestonesQuerySchema.parse({}), {});
    assert.deepStrictEqual(
      hubMilestonesQuerySchema.parse({
        tail: "1",
        afterSeq: "0",
      }),
      {
        tail: 1,
        afterSeq: 0,
      },
    );
    assert.deepStrictEqual(
      hubMilestonesQuerySchema.parse({
        tail: String(MAX_MILESTONES_TAIL),
        afterSeq: String(MAX_MILESTONE_AFTER_SEQ),
      }),
      {
        tail: MAX_MILESTONES_TAIL,
        afterSeq: MAX_MILESTONE_AFTER_SEQ,
      },
    );

    for (const badTail of [
      "0",
      "-1",
      "1.5",
      "abc",
      "01",
      "1000001",
      "1000000000000000000000",
    ]) {
      assert.equal(
        hubMilestonesQuerySchema.safeParse({ tail: badTail }).success,
        false,
        `Expected Hub tail=${badTail} to fail`,
      );
    }

    for (const badAfterSeq of [
      "-1",
      "1.5",
      "abc",
      "9007199254740992",
      "1000000000000000000000",
    ]) {
      assert.equal(
        hubMilestonesQuerySchema.safeParse({ afterSeq: badAfterSeq }).success,
        false,
        `Expected Hub afterSeq=${badAfterSeq} to fail`,
      );
    }

    const parsedResponse = hubMilestonesListResponseSchema.parse({
      sessionId: "ses_1",
      turnId: "trn_1",
      milestones: [
        {
          milestoneId: "mil_1",
          sessionId: "ses_1",
          sequence: 1,
          turnId: "trn_1",
          kind: "turn.accepted",
          observedAt: "2026-12-16T00:00:00.000Z",
          summary: "Turn 1 accepted",
        },
      ],
      hasMore: true,
      nextAfterSeq: 1,
    });
    assert.equal(parsedResponse.milestones.length, 1);
    assert.equal(parsedResponse.hasMore, true);
    assert.equal(parsedResponse.nextAfterSeq, 1);

    assert.equal(
      hubMilestonesListResponseSchema.safeParse({
        sessionId: "ses_1",
        milestones: [],
        hasMore: false,
      }).success,
      true,
    );
    assert.equal(
      hubMilestonesListResponseSchema.safeParse({
        sessionId: "ses_1",
        milestones: [],
        nextAfterSeq: -1,
      }).success,
      false,
    );
  });

  void it("enforces nodeId format constraints and v5 local IPC /healthz, owner, and status schemas", () => {
    assert.equal(LOCAL_IPC_PROTOCOL_VERSION, 5);

    assert.equal(nodeIdSchema.safeParse("devbox-9f3a1c").success, true);
    assert.equal(nodeIdSchema.safeParse("node_1.prod").success, true);
    assert.equal(nodeIdSchema.safeParse("..two").success, true);
    for (const invalid of [
      "",
      " ",
      " node",
      "node ",
      "bad node",
      "a/b",
      ".",
      "..",
      "a".repeat(129),
    ]) {
      assert.equal(
        nodeIdSchema.safeParse(invalid).success,
        false,
        `Expected nodeIdSchema to reject '${invalid}'`,
      );
    }

    const health = daemonHealthResponseSchema.parse({
      status: "ok",
      protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
      pid: 4242,
      nodeId: "devbox-9f3a1c",
      daemonInstanceId: "dmn_0123456789abcdef",
      stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
    });
    assert.equal(health.shuttingDown, false);
    assert.equal(health.configState, "ok");

    assert.equal(
      daemonHealthResponseSchema.safeParse({
        status: "ok",
        pid: 4242,
        nodeId: "legacy-node",
      }).success,
      false,
    );

    const owner = daemonOwnerRecordSchema.parse({
      pid: 4242,
      nodeId: "devbox-9f3a1c",
      daemonInstanceId: "dmn_0123456789abcdef",
      ipcEndpoint: "/tmp/star-1000/d-123.sock",
      stateDirRealpath: "/tmp/state",
      stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
      protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
      startedAt: "2026-12-14T00:00:00Z",
    });
    assert.equal(owner.shuttingDown, false);

    const stoppedStatus = daemonStatusResultSchema.parse({
      status: "not_running",
      running: false,
      stateDir: "/tmp/state",
      stateDirRealpath: "/tmp/state",
      stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
      worktreesDir: "/tmp/state/worktrees",
      ipcEndpoint: "/tmp/star-1000/d-123.sock",
      ownerSocketPath: "/tmp/star-1000/own-123.sock",
      config: {
        configPath: "/tmp/state/config.json",
        configState: "missing",
        archiveMode: "local_only",
        effectiveSource: "none",
        hasPendingConfigChanges: false,
      },
    });
    assert.equal(stoppedStatus.running, false);

    const applyReq = configApplyRequestSchema.parse({
      clearEphemeralDefault: false,
    });
    assert.equal(applyReq.clearEphemeralDefault, false);
    assert.equal(
      configApplyRequestSchema.safeParse({
        preserveHubUrls: ["http://127.0.0.1:4310"],
      }).success,
      false,
    );
    assert.equal(
      configApplyRequestSchema.safeParse({
        pruneUnreferencedHubs: true,
      }).success,
      false,
    );
    assert.equal(
      configApplyRequestSchema.safeParse({ extraField: 1 }).success,
      false,
    );

    const applyRes = configApplyResponseSchema.parse({
      applied: true,
      nodeId: "devbox-9f3a1c",
      daemonInstanceId: "dmn_0123456789abcdef",
      pid: 4242,
      configPath: "/tmp/state/config.json",
      configDigest: "0123456789abcdef",
      archiveMode: "hub",
      archiveHubUrl: "http://127.0.0.1:4310",
      effectiveSource: "persisted",
      paused: false,
    });
    assert.equal(applyRes.applied, true);
    assert.equal(applyRes.paused, false);

    const setupRes = nodeSetupResultSchema.parse({
      action: "configured",
      saved: true,
      appliedToDaemon: false,
      daemonRunning: false,
      configPath: "/tmp/state/config.json",
      configDigest: "0123456789abcdef",
      archiveMode: "local_only",
      effectiveSource: "none",
      paused: true,
    });
    assert.equal(setupRes.saved, true);
    assert.equal(setupRes.paused, true);

    const stopBlocker = daemonStopBlockerSchema.parse({
      sessionId: "sess_abc123",
      turnId: "turn_001",
      status: "unknown",
      ownerDaemonInstanceId: "dmn_0123456789abcdef",
      reason: daemonStopBlockerReasonSchema.parse("legacy_unknown_may_affect"),
      detail:
        "Legacy unknown turn process overlaps current daemon managed process group.",
      workerPid: 4242,
      workerPgid: 4242,
    });
    assert.equal(stopBlocker.reason, "legacy_unknown_may_affect");

    const ignoredLegacy = ignoredLegacyUnknownTurnSchema.parse({
      sessionId: "sess_def456",
      turnId: "turn_002",
      status: "unknown",
      ownerDaemonInstanceId: "dmn_previous00000001",
      workerPid: 9001,
      workerPgid: 9001,
    });
    assert.equal(ignoredLegacy.status, "unknown");

    const stopHttpRes = daemonStopHttpResponseSchema.parse({
      stopping: true,
      pid: 4242,
      daemonInstanceId: "dmn_0123456789abcdef",
      nodeId: "devbox-9f3a1c",
      ignoredLegacyUnknownTurnIds: ["turn_002"],
      ignoredLegacyUnknownTurns: [ignoredLegacy],
    });
    assert.equal(stopHttpRes.stopping, true);

    const stopResult = daemonStopResultSchema.parse({
      stopped: true,
      alreadyStopped: false,
      pid: 4242,
      daemonInstanceId: "dmn_0123456789abcdef",
      nodeId: "devbox-9f3a1c",
      stateDir: "/tmp/state",
      stateDirRealpath: "/tmp/state",
      stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
      ipcEndpoint: "/tmp/star-1000/d-123.sock",
      ownerSocketPath: "/tmp/star-1000/own-123.sock",
      ignoredLegacyUnknownTurnIds: ["turn_002"],
      ignoredLegacyUnknownTurns: [ignoredLegacy],
    });
    assert.equal(stopResult.stopped, true);

    const stopBlockedError = daemonErrorBodySchema.parse({
      code: "DAEMON_STOP_BLOCKED_UNKNOWN_TURNS",
      message: "Cannot stop daemon while unknown turns cannot be proven safe.",
      blockingTurns: [stopBlocker],
    });
    assert.equal(stopBlockedError.blockingTurns?.length, 1);
  });

  void it("assembles portable export records, normalizes attachments, merges observed targets, detects gaps, and streams NDJSON", async () => {
    const merged = mergeObservedTargetsForExport(
      {
        harnessVersion: "0.177.0",
        provider: "openai",
        model: "gpt-5",
      },
      {
        model: "gpt-5-codex",
        effort: "high",
        nativeSessionId: "nat_1",
      },
    );
    assert.deepStrictEqual(merged, {
      harnessVersion: "0.177.0",
      provider: "openai",
      model: "gpt-5-codex",
      effort: "high",
      nativeSessionId: "nat_1",
    });
    assert.equal(
      mergeObservedTargetsForExport(undefined, undefined),
      undefined,
    );

    const inlineNorm = normalizeExportAttachmentRef({
      attachmentId: ".att_dot",
      delivery: "inline_bytes",
      originalName: "../escape/secret.png",
      byteLength: 4,
      sha256: "abc123",
      relativeExportPath: "transcript.jsonl",
    });
    assert.equal(
      inlineNorm.relativeExportPath,
      buildSafeAttachmentExportPath(".att_dot", "../escape/secret.png"),
    );
    assert.equal(
      isSafeRelativeExportPath(inlineNorm.relativeExportPath ?? ""),
      true,
    );

    const extNorm = normalizeExportAttachmentRef({
      attachmentId: "att_ext",
      delivery: "external_reference",
      originalName: "remote.log",
      externalUri: "https://example.invalid/remote.log",
      relativeExportPath: "attachments/should-be-stripped.log",
    });
    assert.equal(extNorm.delivery, "external_reference");
    assert.equal(extNorm.relativeExportPath, undefined);
    assert.equal(extNorm.externalUri, "https://example.invalid/remote.log");

    const now = "2026-12-14T02:00:00.000Z";
    const localSession = {
      sessionId: "ses_local_1",
      nodeId: "node-local",
      lifecycle: "open" as const,
      summaryStatus: "idle" as const,
      executionTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default" as const,
      observedTarget: { harnessVersion: "0.177.0", provider: "openai" },
      workspace: {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "local_only" as const,
      allowNestedDispatch: false,
      nativeContextRecoverable: true,
      turnCount: 1,
      latestTurnId: "trn_1",
      latestTurnStatus: "completed" as const,
      createdAt: now,
      updatedAt: now,
    };
    const turnMeta = {
      turnId: "trn_1",
      sessionId: "ses_local_1",
      turnSeq: 1,
      status: "failed" as const,
      replyDeliveryStatus: "no_reply_body" as const,
      requestedTarget: { harness: "codex", model: "gpt-5", effort: "high" },
      effortSelection: "explicit" as const,
      observedTarget: { model: "gpt-5-codex", effort: "low" },
      targetDivergence: {
        requested: { harness: "codex", model: "gpt-5", effort: "high" },
        observed: { model: "gpt-5-codex", effort: "low" },
        reason: "model_changed",
      },
      error: { code: "harness_error" as const, message: "tool crashed" },
      hasTranscriptGap: false,
      startedAt: now,
      endedAt: now,
    };

    const completeRecord = assembleExportRecord({
      entry: {
        entryId: "ent_1",
        sessionId: "ses_local_1",
        sequence: 1,
        turnId: "trn_1",
        observedAt: now,
        source: "harness",
        harness: "codex",
        kind: "attachment",
        role: "standalone",
        byteLength: 4,
        completeness: "complete",
        attachment: {
          attachmentId: "att_1",
          delivery: "inline_bytes",
          originalName: "trace.bin",
          byteLength: 4,
          sha256: "deadbeef",
        },
        vendorCustom: { nested: true },
      },
      session: localSession,
      turn: turnMeta,
      usageLedger: [
        {
          ledgerId: "ldg_1",
          nodeId: "node-local",
          sessionId: "ses_local_1",
          turnId: "trn_1",
          harness: "codex",
          observedAt: now,
          tokens: { inputTokens: 10 },
        },
      ],
    });
    assert.equal(completeRecord.nodeId, "node-local");
    assert.equal(completeRecord.turnSeq, 1);
    assert.equal(completeRecord.turnStatus, "failed");
    assert.equal(completeRecord.turnError?.code, "harness_error");
    assert.equal(completeRecord.observedTarget?.harnessVersion, undefined);
    assert.equal(completeRecord.observedTarget?.provider, undefined);
    assert.equal(completeRecord.observedTarget?.model, "gpt-5-codex");
    assert.equal(completeRecord.observedTarget?.effort, "low");
    assert.equal(completeRecord.usageLedger?.length, 1);
    assert.deepStrictEqual(
      (completeRecord as Record<string, unknown>).vendorCustom,
      { nested: true },
    );
    assert.equal(
      completeRecord.attachment?.relativeExportPath,
      buildSafeAttachmentExportPath("att_1", "trace.bin"),
    );
    assert.equal(isExportRecordGap(completeRecord), false);
    assert.equal(isExportRecordIncomplete(completeRecord), false);

    const gapRecord = assembleExportRecord({
      entry: {
        entryId: "ent_2",
        sessionId: "ses_local_1",
        sequence: 2,
        turnId: "trn_2",
        observedAt: now,
        source: "star",
        kind: "gap",
        role: "gap",
        byteLength: 0,
        completeness: "missing_gap",
        summary: "lost tail",
      },
      session: localSession,
    });
    assert.equal(isExportRecordGap(gapRecord), true);
    assert.equal(isExportRecordIncomplete(gapRecord), true);

    const truncatedRecord = assembleExportRecord({
      entry: {
        entryId: "ent_3",
        sessionId: "ses_local_1",
        sequence: 3,
        observedAt: now,
        source: "harness",
        kind: "thought",
        role: "final",
        byteLength: 10,
        completeness: "truncated_by_harness",
        omittedBytes: 128,
      },
      session: localSession,
    });
    assert.equal(isExportRecordGap(truncatedRecord), true);
    assert.equal(isExportRecordIncomplete(truncatedRecord), true);

    const countsOnlyRecord = assembleExportRecord({
      entry: {
        entryId: "ent_4",
        sessionId: "ses_local_1",
        sequence: 4,
        observedAt: now,
        source: "harness",
        kind: "thought",
        role: "standalone",
        byteLength: 0,
        completeness: "empty",
      },
      session: localSession,
    });
    assert.equal(isExportRecordGap(countsOnlyRecord), false);
    assert.equal(isExportRecordIncomplete(countsOnlyRecord), false);

    const completedTurn = {
      ...turnMeta,
      turnId: "trn_done",
      turnSeq: 2,
      status: "completed" as const,
      error: undefined,
    };
    const streamingDeltaUnknown = assembleExportRecord({
      entry: {
        entryId: "ent_5_delta",
        sessionId: "ses_local_1",
        sequence: 5,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        harness: "codex",
        kind: "assistant_message",
        role: "delta",
        byteLength: 5,
        completeness: "unknown",
        contentText: "hello",
      },
      session: localSession,
      turn: completedTurn,
    });
    assert.equal(isExportRecordGap(streamingDeltaUnknown), false);
    assert.equal(isExportRecordIncomplete(streamingDeltaUnknown), false);

    const toolStartUnknown = assembleExportRecord({
      entry: {
        entryId: "ent_6_tool_start",
        sessionId: "ses_local_1",
        sequence: 6,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        harness: "codex",
        kind: "tool_call",
        role: "standalone",
        toolCallId: "tc_1",
        byteLength: 2,
        completeness: "unknown",
        contentText: "{}",
      },
      session: localSession,
      turn: completedTurn,
      toolCall: {
        toolCallId: "tc_1",
        sessionId: "ses_local_1",
        turnId: "trn_done",
        toolName: "read_file",
        status: "completed",
        startedAt: now,
        endedAt: now,
        durationMs: 5,
        inputEntryId: "ent_6_tool_start",
        completeness: "complete",
      },
    });
    assert.equal(isExportRecordGap(toolStartUnknown), false);
    assert.equal(isExportRecordIncomplete(toolStartUnknown), false);

    const toolUnknownCompletenessCompleted = assembleExportRecord({
      entry: {
        entryId: "ent_6b_tool_out",
        sessionId: "ses_local_1",
        sequence: 7,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        harness: "codex",
        kind: "tool_call",
        role: "final",
        toolCallId: "tc_1b",
        byteLength: 0,
        completeness: "unknown",
      },
      session: localSession,
      turn: completedTurn,
      toolCall: {
        toolCallId: "tc_1b",
        sessionId: "ses_local_1",
        turnId: "trn_done",
        toolName: "exec_command",
        status: "completed",
        startedAt: now,
        endedAt: now,
        durationMs: 5,
        completeness: "unknown",
      },
    });
    assert.equal(isExportRecordGap(toolUnknownCompletenessCompleted), false);
    assert.equal(
      isExportRecordIncomplete(toolUnknownCompletenessCompleted),
      false,
    );

    const partialRecord = assembleExportRecord({
      entry: {
        entryId: "ent_7_partial",
        sessionId: "ses_local_1",
        sequence: 8,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        kind: "assistant_message",
        role: "delta",
        byteLength: 4,
        completeness: "partial_interrupted",
        contentText: "part",
      },
      session: localSession,
      turn: completedTurn,
    });
    assert.equal(isExportRecordGap(partialRecord), false);
    assert.equal(isExportRecordIncomplete(partialRecord), true);

    const omittedBytesRecord = assembleExportRecord({
      entry: {
        entryId: "ent_8_omitted",
        sessionId: "ses_local_1",
        sequence: 9,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        kind: "thought",
        role: "final",
        byteLength: 4,
        completeness: "complete",
        omittedBytes: 16,
      },
      session: localSession,
      turn: completedTurn,
    });
    assert.equal(isExportRecordGap(omittedBytesRecord), true);
    assert.equal(isExportRecordIncomplete(omittedBytesRecord), true);

    const turnGapRecord = assembleExportRecord({
      entry: {
        entryId: "ent_9_turn_gap",
        sessionId: "ses_local_1",
        sequence: 10,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        kind: "assistant_message",
        role: "final",
        byteLength: 2,
        completeness: "complete",
      },
      session: localSession,
      turn: { ...completedTurn, hasTranscriptGap: true },
    });
    assert.equal(isExportRecordGap(turnGapRecord), false);
    assert.equal(isExportRecordIncomplete(turnGapRecord), true);

    const unknownTurnRecord = assembleExportRecord({
      entry: {
        entryId: "ent_10_unk_turn",
        sessionId: "ses_local_1",
        sequence: 11,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        kind: "assistant_message",
        role: "final",
        byteLength: 2,
        completeness: "complete",
      },
      session: localSession,
      turn: { ...completedTurn, status: "unknown" },
    });
    assert.equal(isExportRecordGap(unknownTurnRecord), false);
    assert.equal(isExportRecordIncomplete(unknownTurnRecord), true);

    const unknownSessionRecord = assembleExportRecord({
      entry: {
        entryId: "ent_11_unk_session",
        sessionId: "ses_local_1",
        sequence: 12,
        observedAt: now,
        source: "harness",
        kind: "assistant_message",
        role: "final",
        byteLength: 2,
        completeness: "complete",
      },
      session: { ...localSession, summaryStatus: "unknown" },
    });
    assert.equal(isExportRecordGap(unknownSessionRecord), false);
    assert.equal(isExportRecordIncomplete(unknownSessionRecord), true);

    const unknownToolStatusRecord = assembleExportRecord({
      entry: {
        entryId: "ent_12_unk_tool",
        sessionId: "ses_local_1",
        sequence: 13,
        turnId: "trn_done",
        observedAt: now,
        source: "harness",
        kind: "tool_call",
        role: "standalone",
        toolCallId: "tc_unk",
        byteLength: 2,
        completeness: "unknown",
      },
      session: localSession,
      turn: completedTurn,
      toolCall: {
        toolCallId: "tc_unk",
        sessionId: "ses_local_1",
        turnId: "trn_done",
        toolName: "bash",
        status: "unknown",
        startedAt: now,
        completeness: "unknown",
      },
    });
    assert.equal(isExportRecordGap(unknownToolStatusRecord), false);
    assert.equal(isExportRecordIncomplete(unknownToolStatusRecord), true);
  });

  void it("formats managed sub-agent CLI rejection deterministically in structured mode without reading argv", () => {
    assert.equal(isManagedSubagentEnv({ STAR_MANAGED: "1" }), true);
    assert.equal(isManagedSubagentEnv({ STAR_MANAGED: " true " }), true);
    assert.equal(isManagedSubagentEnv({ STAR_MANAGED: "0" }), false);
    assert.equal(isManagedSubagentEnv({}), false);

    for (const [command, expectedPattern] of [
      ["star", /star tickets.*--allow-nested-dispatch.*setup.*daemon/iu],
      ["star-hub", /outer unmanaged caller.*star-hub/iu],
    ] as const) {
      const formatted = formatManagedSubagentCliFailure({ command });
      assert.equal(formatted.destination, "stderr");
      assert.ok(formatted.chunk.endsWith("\n"));
      const parsed = JSON.parse(formatted.chunk) as {
        readonly schemaVersion: string;
        readonly command: string;
        readonly outputMode: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly code: string;
          readonly message: string;
          readonly recommendedAction?: string;
        };
      };
      assert.equal(parsed.schemaVersion, "3");
      assert.equal(parsed.command, command);
      assert.equal(parsed.outputMode, "structured");
      assert.equal(parsed.kind, "failure");
      assert.equal(parsed.variant, "managedForbidden");
      assert.equal(parsed.data.code, "MANAGED_RECURSION_FORBIDDEN");
      assert.equal(
        parsed.data.message,
        `Managed sub-agents (STAR_MANAGED=1) are forbidden from invoking ${command}.`,
      );
      assert.match(parsed.data.recommendedAction ?? "", expectedPattern);
    }
  });

  void it("supports optional harness filter in modelsQuerySchema and 'unknown' in doctorOverallStatusSchema", () => {
    for (const status of [
      "ready",
      "degraded",
      "unhealthy",
      "unknown",
    ] as const) {
      assert.equal(doctorOverallStatusSchema.parse(status), status);
    }
    assert.equal(doctorOverallStatusSchema.safeParse("other").success, false);

    assert.deepStrictEqual(modelsQuerySchema.parse({ cwd: "/tmp/repo" }), {
      cwd: "/tmp/repo",
    });
    assert.deepStrictEqual(
      modelsQuerySchema.parse({
        cwd: "/tmp/repo",
        refresh: "true",
        harness: "codex",
      }),
      {
        cwd: "/tmp/repo",
        refresh: "true",
        harness: "codex",
      },
    );
    assert.equal(
      modelsQuerySchema.safeParse({ cwd: "/tmp/repo", harness: "" }).success,
      false,
    );
  });

  void it("validates tools pagination, query toolCallId with slashes/colons, and builds evidence-backed tool call details without adjacency inference", () => {
    const now = "2026-12-16T01:00:00Z";
    assert.deepStrictEqual(
      paginationQuerySchema.parse({ limit: "25", cursor: "abc_cursor" }),
      { limit: 25, cursor: "abc_cursor" },
    );
    assert.equal(
      paginationQuerySchema.safeParse({ limit: "1001" }).success,
      false,
    );
    assert.equal(
      paginationQuerySchema.safeParse({ limit: "0" }).success,
      false,
    );

    const trickyToolCallId = "call/ns:parent/../child:42";
    assert.deepStrictEqual(
      toolDetailQuerySchema.parse({ toolCallId: trickyToolCallId }),
      { toolCallId: trickyToolCallId },
    );
    assert.equal(
      toolDetailQuerySchema.safeParse({ toolCallId: "" }).success,
      false,
    );

    const page = toolsPageResponseSchema.parse({
      sessionId: "ses_tools_1",
      turnId: "trn_tools_1",
      items: [
        {
          toolCallId: trickyToolCallId,
          sessionId: "ses_tools_1",
          turnId: "trn_tools_1",
          parentToolCallId: "call/root:1",
          toolName: "exec_command",
          status: "completed",
          startedAt: now,
          endedAt: now,
          durationMs: 12,
          inputEntryId: "ent_in",
          outputEntryId: "ent_out",
          completeness: "complete",
          childToolCallIds: ["call/sub:1"],
        },
      ],
      nextCursor: "opaque_cursor_1",
    });
    assert.equal(page.items[0]?.childToolCallIds[0], "call/sub:1");

    const baseToolCall = {
      toolCallId: trickyToolCallId,
      sessionId: "ses_tools_1",
      turnId: "trn_tools_1",
      toolName: "exec_command",
      status: "completed" as const,
      startedAt: now,
      endedAt: now,
      durationMs: 25,
      inputEntryId: "ent_in",
      outputEntryId: "ent_out",
      completeness: "complete" as const,
      childToolCallIds: ["call/sub:1"],
    };

    // 1. Present input + confirmed empty output (even with ACP wrapper nativePayload)
    //    and unrelated adjacent entries must NEVER be inferred.
    const detailPresentEmpty = buildToolCallDetail(baseToolCall, [
      {
        entryId: "ent_adjacent_unlinked",
        sessionId: "ses_tools_1",
        sequence: 1,
        turnId: "trn_tools_1",
        observedAt: now,
        source: "harness",
        kind: "tool_call",
        role: "standalone",
        byteLength: 10,
        completeness: "complete",
        contentText: "adjacent",
      },
      {
        entryId: "ent_in",
        sessionId: "ses_tools_1",
        sequence: 2,
        turnId: "trn_tools_1",
        observedAt: now,
        source: "harness",
        kind: "tool_call",
        toolCallId: trickyToolCallId,
        role: "standalone",
        byteLength: 15,
        completeness: "complete",
        contentText: '{"cmd":"true"}',
        nativePayload: { raw: "in" },
      },
      {
        entryId: "ent_out",
        sessionId: "ses_tools_1",
        sequence: 3,
        turnId: "trn_tools_1",
        observedAt: now,
        source: "harness",
        kind: "tool_call",
        toolCallId: trickyToolCallId,
        role: "final",
        byteLength: 0,
        completeness: "empty",
        contentText: "",
        nativePayload: { sessionId: "acp_1", update: { rawOutput: "" } },
      },
    ]);
    const parsedPresentEmpty =
      toolCallDetailResponseSchema.parse(detailPresentEmpty);
    assert.equal(parsedPresentEmpty.input.state, "present");
    assert.equal(parsedPresentEmpty.input.contentText, '{"cmd":"true"}');
    assert.equal(parsedPresentEmpty.output.state, "empty");
    assert.equal(parsedPresentEmpty.output.contentText, "");
    assert.deepStrictEqual(parsedPresentEmpty.transcriptEntryIds, [
      "ent_in",
      "ent_out",
    ]);
    assert.equal("contentText" in parsedPresentEmpty.relatedEntries[0]!, false);
    assert.equal(
      "nativePayload" in parsedPresentEmpty.relatedEntries[0]!,
      false,
    );
    assert.equal(parsedPresentEmpty.result.hasKnownGap, false);
    assert.equal(parsedPresentEmpty.result.hasTruncation, false);

    // 2. Output-only tool call: input must stay unlinked (must NOT reuse outputEntryId).
    const outputOnly = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: undefined,
        outputEntryId: "ent_out_only",
      },
      [
        {
          entryId: "ent_out_only",
          sessionId: "ses_tools_1",
          sequence: 5,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "final",
          byteLength: 4,
          completeness: "complete",
          contentText: "done",
        },
      ],
    );
    assert.equal(outputOnly.input.state, "unlinked");
    assert.equal(outputOnly.output.state, "present");
    assert.equal(outputOnly.output.contentText, "done");

    // 3. Unlinked tool call (neither inputEntryId nor outputEntryId, no explicit entries).
    const unlinked = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: undefined,
        outputEntryId: undefined,
        status: "started",
        endedAt: undefined,
        durationMs: undefined,
        completeness: "unknown",
      },
      [],
    );
    assert.equal(unlinked.input.state, "unlinked");
    assert.equal(unlinked.output.state, "unlinked");
    assert.deepStrictEqual(unlinked.transcriptEntryIds, []);

    // 4. Truncated output + interrupted partial input.
    const truncatedAndInterrupted = buildToolCallDetail(
      {
        ...baseToolCall,
        status: "interrupted",
        completeness: "truncated_by_harness",
        inputEntryId: "ent_partial",
        outputEntryId: "ent_trunc",
      },
      [
        {
          entryId: "ent_partial",
          sessionId: "ses_tools_1",
          sequence: 10,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "delta",
          byteLength: 5,
          completeness: "partial_interrupted",
          contentText: '{"c":',
        },
        {
          entryId: "ent_trunc",
          sessionId: "ses_tools_1",
          sequence: 11,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "final",
          byteLength: 10,
          omittedBytes: 2048,
          completeness: "truncated_by_harness",
          contentText: "0123456789",
        },
      ],
    );
    assert.equal(truncatedAndInterrupted.input.state, "partial");
    assert.equal(truncatedAndInterrupted.output.state, "truncated");
    assert.equal(truncatedAndInterrupted.output.omittedBytes, 2048);
    assert.equal(truncatedAndInterrupted.result.hasTruncation, true);

    // 5. Missing referenced entry & mismatched owner entry => entry_not_found; gap entry => gap.
    const missingAndMismatch = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: "ent_other_turn",
        outputEntryId: "ent_absent",
        completeness: "missing_gap",
      },
      [
        {
          entryId: "ent_other_turn",
          sessionId: "ses_tools_1",
          sequence: 1,
          turnId: "trn_other",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "standalone",
          byteLength: 5,
          completeness: "complete",
          contentText: "wrong",
        },
        {
          entryId: "gap_1",
          sessionId: "ses_tools_1",
          sequence: 12,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "star",
          kind: "gap",
          toolCallId: trickyToolCallId,
          role: "gap",
          byteLength: 0,
          omittedBytes: 512,
          completeness: "missing_gap",
          summary: "Tool output omitted",
        },
      ],
    );
    assert.equal(missingAndMismatch.input.state, "entry_not_found");
    assert.equal(missingAndMismatch.input.entryId, "ent_other_turn");
    assert.equal(missingAndMismatch.output.state, "entry_not_found");
    assert.equal(missingAndMismatch.output.entryId, "ent_absent");
    assert.equal(missingAndMismatch.result.hasKnownGap, true);
    assert.deepStrictEqual(missingAndMismatch.transcriptEntryIds, ["gap_1"]);

    // 6. Unknown completeness without content must NOT be reported as confirmed "empty".
    const unknownContent = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: "ent_unknown",
        outputEntryId: undefined,
        completeness: "unknown",
      },
      [
        {
          entryId: "ent_unknown",
          sessionId: "ses_tools_1",
          sequence: 20,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "standalone",
          byteLength: 0,
          completeness: "unknown",
        },
      ],
    );
    assert.notEqual(unknownContent.input.state, "empty");
    assert.equal(unknownContent.input.completeness, "unknown");

    // 7. Regression: streaming output deltas / progress entries with `kind: "tool_call"`
    //    must NEVER be misattributed as `detail.input` when `inputEntryId` is undefined.
    const streamingDeltaAndProgress = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: undefined,
        outputEntryId: "ent_stream_final",
      },
      [
        {
          entryId: "ent_stream_delta_1",
          sessionId: "ses_tools_1",
          sequence: 30,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "delta",
          byteLength: 6,
          completeness: "unknown",
          contentText: "chunk-",
        },
        {
          entryId: "ent_stream_progress_2",
          sessionId: "ses_tools_1",
          sequence: 31,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "standalone",
          byteLength: 8,
          completeness: "complete",
          contentText: "progress",
        },
        {
          entryId: "ent_stream_final",
          sessionId: "ses_tools_1",
          sequence: 32,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "final",
          byteLength: 10,
          completeness: "complete",
          contentText: "final-out!",
        },
      ],
    );
    assert.equal(streamingDeltaAndProgress.input.state, "unlinked");
    assert.equal(streamingDeltaAndProgress.output.state, "present");
    assert.equal(streamingDeltaAndProgress.output.contentText, "final-out!");
    assert.deepStrictEqual(streamingDeltaAndProgress.transcriptEntryIds, [
      "ent_stream_delta_1",
      "ent_stream_progress_2",
      "ent_stream_final",
    ]);
    assert.deepStrictEqual(
      streamingDeltaAndProgress.relatedEntries.map((entry) => entry.entryId),
      ["ent_stream_delta_1", "ent_stream_progress_2", "ent_stream_final"],
    );

    // 8. Regression: status-only metadata `kind: "tool_call"` entry (with nativePayload)
    //    when both `inputEntryId` and `outputEntryId` are undefined must keep both sections unlinked.
    const statusMetadataOnly = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: undefined,
        outputEntryId: undefined,
        status: "started",
        endedAt: undefined,
        durationMs: undefined,
        completeness: "unknown",
      },
      [
        {
          entryId: "ent_status_meta",
          sessionId: "ses_tools_1",
          sequence: 40,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "harness",
          kind: "tool_call",
          toolCallId: trickyToolCallId,
          role: "standalone",
          byteLength: 0,
          completeness: "unknown",
          summary: "exec_command started",
          nativePayload: { update: { status: "in_progress" } },
        },
      ],
    );
    assert.equal(statusMetadataOnly.input.state, "unlinked");
    assert.equal(statusMetadataOnly.output.state, "unlinked");
    assert.deepStrictEqual(statusMetadataOnly.transcriptEntryIds, [
      "ent_status_meta",
    ]);
    assert.deepStrictEqual(
      statusMetadataOnly.relatedEntries.map((entry) => entry.entryId),
      ["ent_status_meta"],
    );

    // 9. Stray gap entry when `toolCall.completeness !== "missing_gap"` must not mark input/output as "gap".
    const nonMissingGapStatus = buildToolCallDetail(
      {
        ...baseToolCall,
        inputEntryId: undefined,
        outputEntryId: undefined,
        completeness: "complete",
      },
      [
        {
          entryId: "ent_stray_gap",
          sessionId: "ses_tools_1",
          sequence: 50,
          turnId: "trn_tools_1",
          observedAt: now,
          source: "star",
          kind: "gap",
          toolCallId: trickyToolCallId,
          role: "gap",
          byteLength: 0,
          completeness: "missing_gap",
        },
      ],
    );
    assert.equal(nonMissingGapStatus.input.state, "unlinked");
    assert.equal(nonMissingGapStatus.output.state, "unlinked");
  });

  void it("validates paginated transcript index responses, preserves equivalence/tool/attachment/gap fields, and excludes contentText or bundled arrays", () => {
    const now = "2026-12-16T00:00:00.000Z";
    assert.deepStrictEqual(
      transcriptPageQuerySchema.parse({
        turnId: "trn_page_1",
        limit: "50",
        cursor: "cur_abc",
      }),
      {
        turnId: "trn_page_1",
        limit: 50,
        cursor: "cur_abc",
      },
    );
    assert.equal(
      transcriptPageQuerySchema.safeParse({ limit: "0" }).success,
      false,
    );
    assert.equal(
      transcriptPageQuerySchema.safeParse({ limit: "1001" }).success,
      false,
    );
    assert.equal(
      transcriptPageQuerySchema.safeParse({ cursor: "" }).success,
      false,
    );

    const deltaItem = transcriptEntryIndexSchema.parse({
      entryId: "ent_delta_1",
      sessionId: "ses_tx_1",
      sequence: 1,
      turnId: "trn_tx_1",
      observedAt: now,
      source: "harness",
      harness: "codex",
      harnessVersion: "0.177.0",
      kind: "assistant_message",
      nativeType: "agent_message_delta",
      nativeItemId: "msg_1",
      role: "delta",
      contentBlobHash: sha256("hi "),
      byteLength: 3,
      completeness: "unknown",
      contentText: "hi ",
      nativePayload: { raw: true },
    });
    assert.equal("contentText" in deltaItem, false);
    assert.equal("nativePayload" in deltaItem, false);

    const finalWithEquivalence = transcriptEntryIndexSchema.parse({
      entryId: "ent_final_1",
      sessionId: "ses_tx_1",
      sequence: 2,
      turnId: "trn_tx_1",
      observedAt: now,
      source: "harness",
      harness: "codex",
      harnessVersion: "0.177.0",
      kind: "assistant_message",
      nativeType: "agent_message",
      nativeItemId: "msg_1",
      role: "final",
      contentBlobHash: sha256("hi there"),
      replacesEquivalentEntryIds: ["ent_delta_1"],
      byteLength: 8,
      completeness: "complete",
    });
    assert.deepStrictEqual(finalWithEquivalence.replacesEquivalentEntryIds, [
      "ent_delta_1",
    ]);

    const toolAndAttachmentItem = transcriptEntryIndexSchema.parse({
      entryId: "ent_att_1",
      sessionId: "ses_tx_1",
      sequence: 3,
      turnId: "trn_tx_1",
      observedAt: now,
      source: "harness",
      kind: "attachment",
      toolCallId: "tc_1",
      parentToolCallId: "tc_parent",
      role: "standalone",
      byteLength: 16,
      completeness: "truncated_by_harness",
      omittedBytes: 64,
      summary: "Truncated attachment output",
      attachment: {
        attachmentId: "att_1",
        delivery: "inline_bytes",
        mediaType: "text/plain",
        originalName: "out.txt",
        byteLength: 16,
        sha256: sha256("0123456789abcdef"),
      },
    });
    assert.equal(toolAndAttachmentItem.toolCallId, "tc_1");
    assert.equal(toolAndAttachmentItem.parentToolCallId, "tc_parent");
    assert.equal(toolAndAttachmentItem.attachment?.attachmentId, "att_1");
    assert.equal(toolAndAttachmentItem.omittedBytes, 64);

    const gapItem = transcriptEntryIndexSchema.parse({
      entryId: "ent_gap_1",
      sessionId: "ses_tx_1",
      sequence: 4,
      observedAt: now,
      source: "star",
      kind: "gap",
      role: "gap",
      byteLength: 0,
      completeness: "missing_gap",
      summary: "Harness stream interrupted",
    });

    const page = transcriptPageResponseSchema.parse({
      sessionId: "ses_tx_1",
      turnId: "trn_tx_1",
      items: [deltaItem, finalWithEquivalence, toolAndAttachmentItem, gapItem],
      nextCursor: "opaque_cursor_1",
      turns: [{ should: "strip" }],
      toolCalls: [{ should: "strip" }],
      milestones: [{ should: "strip" }],
      usageLedger: [{ should: "strip" }],
      uniqueBlobCount: 2,
      totalBlobBytes: 11,
    });
    assert.equal(page.sessionId, "ses_tx_1");
    assert.equal(page.turnId, "trn_tx_1");
    assert.equal(page.items.length, 4);
    assert.equal(page.nextCursor, "opaque_cursor_1");
    assert.equal("turns" in page, false);
    assert.equal("toolCalls" in page, false);
    assert.equal("milestones" in page, false);
    assert.equal("usageLedger" in page, false);
    assert.equal("uniqueBlobCount" in page, false);
    assert.equal("totalBlobBytes" in page, false);
  });

  void it("validates paginated usage ledger responses and removes unpaginated sessionLedgerResponseSchema", () => {
    assert.equal("sessionLedgerResponseSchema" in protocolExports, false);
    const now = "2026-12-16T04:00:00Z";
    const sessionPage = ledgerPageResponseSchema.parse({
      sessionId: "ses_ledger_1",
      items: [
        {
          ledgerId: "ldg_1",
          nodeId: "node-a",
          sessionId: "ses_ledger_1",
          turnId: "trn_1",
          harness: "opencode",
          provider: "minimax",
          model: "minimax/m2",
          observedAt: now,
          tokens: {
            inputTokens: 0,
            cachedInputTokens: 0,
            reasoningOutputTokens: 0,
            totalTokens: 0,
          },
          usageIncomplete: false,
          cost: {
            rawAmount: 0,
            currency: "USD",
            source: "harness_reported_actual",
          },
          quotaSnapshotId: "qta_1",
        },
      ],
      quotaSnapshots: [
        {
          snapshotId: "qta_1",
          nodeId: "node-a",
          harness: "opencode",
          observedAt: now,
          windows: [],
        },
      ],
      nextCursor: "opaque_cursor_1",
    });
    assert.equal(sessionPage.turnId, undefined);
    assert.equal(sessionPage.items[0]?.tokens?.inputTokens, 0);
    assert.equal(sessionPage.items[0]?.tokens?.outputTokens, undefined);
    assert.equal(sessionPage.items[0]?.cost?.rawAmount, 0);
    assert.equal(sessionPage.nextCursor, "opaque_cursor_1");

    const emptyTurnPage = ledgerPageResponseSchema.parse({
      sessionId: "ses_ledger_1",
      turnId: "trn_2",
      items: [],
      quotaSnapshots: [],
    });
    assert.equal(emptyTurnPage.turnId, "trn_2");
    assert.deepStrictEqual(emptyTurnPage.items, []);
    assert.deepStrictEqual(emptyTurnPage.quotaSnapshots, []);
    assert.equal(emptyTurnPage.nextCursor, undefined);

    assert.throws(() =>
      ledgerPageResponseSchema.parse({
        sessionId: "ses_ledger_1",
        items: [],
      }),
    );
    assert.throws(() =>
      ledgerPageResponseSchema.parse({
        sessionId: "ses_ledger_1",
        items: [],
        quotaSnapshots: [],
        nextCursor: "",
      }),
    );
  });

  void it("projects compact turnSummarySchema without bodies and validates paginationQuerySchema and turnsPageResponseSchema", () => {
    assert.equal(DEFAULT_PAGE_LIMIT, 50);
    assert.equal(MAX_PAGE_LIMIT, 1000);
    assert.equal("promptText" in turnSummarySchema.shape, false);
    assert.equal("resultText" in turnSummarySchema.shape, false);

    const baseTurn = turnSchema.parse({
      turnId: "trn_summary_1",
      sessionId: "ses_summary_1",
      turnSeq: 30,
      status: "failed",
      replyDeliveryStatus: "delivered",
      requestedTarget: {
        harness: "codex",
        model: "gpt-5-codex",
        effort: "high",
      },
      effortSelection: "explicit",
      observedTarget: {
        provider: "openai",
        model: "gpt-5-codex-mini",
        effort: "medium",
        harnessVersion: "0.177.0",
        nativeSessionId: "nat_1",
      },
      targetDivergence: {
        requested: { harness: "codex", model: "gpt-5-codex", effort: "high" },
        observed: {
          provider: "openai",
          model: "gpt-5-codex-mini",
          effort: "medium",
          harnessVersion: "0.177.0",
          nativeSessionId: "nat_1",
        },
        reason: "model_fallback",
      },
      promptText: "Prompt body that must not appear in summary",
      resultText: "Partial output before failure",
      error: {
        code: "harness_error",
        message: "Adapter exited unexpectedly",
        retryableByCaller: true,
      },
      hasTranscriptGap: true,
      startedAt: "2026-12-16T00:00:00.000Z",
      endedAt: "2026-12-16T00:01:00.000Z",
    });

    const summary = turnSummarySchema.parse(toTurnSummary(baseTurn));
    assert.equal("promptText" in summary, false);
    assert.equal("resultText" in summary, false);
    assert.equal(summary.hasPromptText, true);
    assert.equal(summary.hasResultText, true);
    assert.equal(summary.turnSeq, 30);
    assert.equal(summary.error?.code, "harness_error");
    assert.equal(summary.targetDivergence?.reason, "model_fallback");

    const emptyTextTurn = turnSchema.parse({
      turnId: "trn_summary_2",
      sessionId: "ses_summary_1",
      turnSeq: 31,
      status: "interrupted",
      replyDeliveryStatus: "no_reply_body",
      requestedTarget: { harness: "codex", model: "gpt-5-codex" },
      effortSelection: "harness_default",
      promptText: "",
      hasTranscriptGap: false,
      startedAt: "2026-12-16T00:02:00.000Z",
    });
    const emptySummary = turnSummarySchema.parse(toTurnSummary(emptyTextTurn));
    assert.equal(emptySummary.hasPromptText, false);
    assert.equal(emptySummary.hasResultText, false);

    assert.deepStrictEqual(paginationQuerySchema.parse({}), {});
    assert.deepStrictEqual(
      paginationQuerySchema.parse({ limit: "1000", cursor: "cur_1" }),
      { limit: 1000, cursor: "cur_1" },
    );
    for (const badQuery of [
      { limit: "0" },
      { limit: "-1" },
      { limit: "1001" },
      { limit: "abc" },
      { cursor: "" },
    ]) {
      assert.equal(paginationQuerySchema.safeParse(badQuery).success, false);
    }

    const emptyPage = turnsPageResponseSchema.parse({
      sessionId: "ses_summary_1",
      items: [],
    });
    assert.equal(emptyPage.nextCursor, undefined);

    const nonEmptyPage = turnsPageResponseSchema.parse({
      sessionId: "ses_summary_1",
      items: [summary, emptySummary],
      nextCursor: "cur_next",
    });
    assert.equal(nonEmptyPage.items.length, 2);
    assert.equal(nonEmptyPage.nextCursor, "cur_next");
  });

  void it("validates replyDeliveryStatusSchema, observationGapSchema, deriveReplyDeliveryStatus, and requires replyDeliveryStatus on Turn and TurnSummary", () => {
    for (const status of [
      "pending",
      "delivered",
      "no_reply_body",
      "delivery_failed",
      "unknown",
    ] as const) {
      assert.equal(replyDeliveryStatusSchema.parse(status), status);
    }
    assert.equal(replyDeliveryStatusSchema.safeParse("missing").success, false);

    const gap = observationGapSchema.parse({
      scope: "reply",
      code: "reply_write_failed",
      message: "Disk full while saving final reply.",
      omittedBytes: 512,
    });
    assert.equal(gap.scope, "reply");
    assert.equal(
      observationGapSchema.safeParse({
        scope: "invalid_scope",
        code: "x",
        message: "y",
      }).success,
      false,
    );
    assert.equal(
      observationGapSchema.safeParse({
        scope: "transcript",
        code: "x",
        message: "y",
        omittedBytes: -1,
      }).success,
      false,
    );

    assert.equal(
      deriveReplyDeliveryStatus({
        status: "running",
        hasReplyBody: false,
        hasTranscriptGap: false,
      }),
      "pending",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "unknown",
        hasReplyBody: false,
        hasTranscriptGap: true,
      }),
      "pending",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "completed",
        hasReplyBody: true,
        hasTranscriptGap: true,
      }),
      "delivered",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "completed",
        hasReplyBody: false,
        hasTranscriptGap: false,
      }),
      "no_reply_body",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "failed",
        hasReplyBody: false,
        hasTranscriptGap: false,
        errorCode: "spawn_failed",
      }),
      "no_reply_body",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "failed",
        hasReplyBody: false,
        hasTranscriptGap: false,
        errorCode: "process_crashed",
      }),
      "unknown",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "completed",
        hasReplyBody: false,
        hasTranscriptGap: true,
      }),
      "unknown",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "lost",
        hasReplyBody: false,
        hasTranscriptGap: true,
      }),
      "unknown",
    );
    assert.equal(
      deriveReplyDeliveryStatus({
        status: "completed",
        hasReplyBody: false,
        replyStorageFailed: true,
        hasTranscriptGap: true,
      }),
      "delivery_failed",
    );

    // Missing replyDeliveryStatus must be rejected by turnSchema and turnSummarySchema.
    assert.equal(
      turnSchema.safeParse({
        turnId: "trn_missing_delivery",
        sessionId: "ses_1",
        turnSeq: 1,
        status: "completed",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        hasTranscriptGap: false,
        startedAt: "2026-12-20T00:00:00.000Z",
        endedAt: "2026-12-20T00:00:01.000Z",
      }).success,
      false,
    );

    const failedDeliveryTurn = turnSchema.parse({
      turnId: "trn_delivery_failed",
      sessionId: "ses_1",
      turnSeq: 2,
      status: "completed",
      replyDeliveryStatus: "delivery_failed",
      replyDeliveryDetail: "SQLITE_FULL while persisting final reply.",
      observationGaps: [gap],
      requestedTarget: { harness: "mcode", model: "acme/shared-model" },
      effortSelection: "harness_default",
      hasTranscriptGap: true,
      startedAt: "2026-12-20T00:00:00.000Z",
      endedAt: "2026-12-20T00:00:01.000Z",
    });
    const summary = turnSummarySchema.parse(toTurnSummary(failedDeliveryTurn));
    assert.equal(summary.replyDeliveryStatus, "delivery_failed");
    assert.equal(
      summary.replyDeliveryDetail,
      "SQLITE_FULL while persisting final reply.",
    );
    assert.deepStrictEqual(summary.observationGaps, [gap]);
  });

  void it("verifies the X-Star-Archive-Protocol v3 header strictly and distinguishes missing from mismatch", () => {
    assert.equal(HUB_ARCHIVE_PROTOCOL_HEADER, "x-star-archive-protocol");
    assert.equal(HUB_ARCHIVE_PROTOCOL_VERSION, "3");

    assert.deepStrictEqual(
      verifyHubArchiveProtocolHeader(
        new Headers({ "X-Star-Archive-Protocol": "3" }),
      ),
      { ok: true, version: "3" },
    );
    assert.deepStrictEqual(
      verifyHubArchiveProtocolHeader(
        new Headers({ "x-star-archive-protocol": "  3  " }),
      ),
      { ok: true, version: "3" },
    );
    assert.deepStrictEqual(
      verifyHubArchiveProtocolHeader({ "X-Star-Archive-Protocol": "3" }),
      { ok: true, version: "3" },
    );
    assert.deepStrictEqual(
      verifyHubArchiveProtocolHeader({
        "X-Star-Archive-Protocol": "3",
        "x-star-archive-protocol": undefined,
      }),
      { ok: true, version: "3" },
    );

    for (const missingHeaders of [
      new Headers(),
      new Headers({ "x-star-archive-protocol": "" }),
      new Headers({ "x-star-archive-protocol": "   " }),
      {},
      { "X-Star-Archive-Protocol": undefined },
      { "x-star-archive-protocol": "  " },
    ]) {
      const result = verifyHubArchiveProtocolHeader(missingHeaders);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "HUB_PROTOCOL_MISSING");
        assert.equal(result.actualVersion, undefined);
        assert.match(result.message, /X-Star-Archive-Protocol: 3/u);
        assert.match(result.message, /URL/iu);
        assert.match(result.message, /upgrade/iu);
      }
    }

    for (const [headers, expectedActual] of [
      [new Headers({ "x-star-archive-protocol": "1" }), "1"],
      [new Headers({ "x-star-archive-protocol": "2" }), "2"],
      [new Headers({ "x-star-archive-protocol": "4" }), "4"],
      [new Headers({ "x-star-archive-protocol": "v3" }), "v3"],
      [new Headers({ "x-star-archive-protocol": "3, 3" }), "3, 3"],
      [new Headers({ "x-star-archive-protocol": "3, 2" }), "3, 2"],
      [{ "x-star-archive-protocol": "2" }, "2"],
      [
        { "X-Star-Archive-Protocol": "3", "x-star-archive-protocol": "2" },
        "3, 2",
      ],
    ] as const) {
      const result = verifyHubArchiveProtocolHeader(headers);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "HUB_PROTOCOL_MISMATCH");
        assert.equal(result.actualVersion, expectedActual);
        assert.match(result.message, /expected '3'/iu);
        assert.match(result.message, /URL/iu);
        assert.match(result.message, /upgrade/iu);
      }
    }
  });

  void it("supports nested dispatch authorization and dispatchOrigin on sessions, turns, and RPC payloads", () => {
    assert.deepStrictEqual(
      dispatchOriginSchema.parse({ sessionId: "ses_parent" }),
      { sessionId: "ses_parent" },
    );
    assert.deepStrictEqual(
      dispatchOriginSchema.parse({
        sessionId: "ses_parent",
        turnId: "trn_parent",
      }),
      { sessionId: "ses_parent", turnId: "trn_parent" },
    );
    assert.equal(dispatchOriginSchema.safeParse({}).success, false);

    const baseSession = {
      sessionId: "ses_child",
      nodeId: "node_1",
      lifecycle: "open",
      summaryStatus: "created",
      executionTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      workspace: {
        mode: "inherit",
        requestedCwd: "/tmp/repo",
        effectiveCwd: "/tmp/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "local_only",
      nativeContextRecoverable: false,
      turnCount: 0,
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };

    const defaultSession = agentSessionSchema.parse(baseSession);
    assert.equal(defaultSession.allowNestedDispatch, false);
    assert.equal(defaultSession.dispatchOrigin, undefined);

    const authorizedSession = agentSessionSchema.parse({
      ...baseSession,
      allowNestedDispatch: true,
      dispatchOrigin: { sessionId: "ses_parent", turnId: "trn_parent" },
    });
    assert.equal(authorizedSession.allowNestedDispatch, true);
    assert.deepStrictEqual(authorizedSession.dispatchOrigin, {
      sessionId: "ses_parent",
      turnId: "trn_parent",
    });

    const turn = turnSchema.parse({
      turnId: "trn_child",
      sessionId: "ses_child",
      turnSeq: 1,
      status: "running",
      replyDeliveryStatus: "pending",
      requestedTarget: { harness: "codex", model: "gpt-5" },
      effortSelection: "harness_default",
      dispatchOrigin: { sessionId: "ses_parent" },
      hasTranscriptGap: false,
      startedAt: "2026-12-20T00:00:00.000Z",
    });
    assert.deepStrictEqual(turn.dispatchOrigin, { sessionId: "ses_parent" });
    assert.deepStrictEqual(toTurnSummary(turn).dispatchOrigin, {
      sessionId: "ses_parent",
    });

    assert.equal(
      createSessionRequestSchema.parse({
        harness: "codex",
        model: "gpt-5",
        workspace: "inherit",
        cwd: "/tmp/repo",
        allowNestedDispatch: true,
      }).allowNestedDispatch,
      true,
    );
    assert.equal(
      invokeRequestSchema.parse({
        harness: "codex",
        model: "gpt-5",
        workspace: "inherit",
        cwd: "/tmp/repo",
        prompt: "hi",
        allowNestedDispatch: false,
      }).allowNestedDispatch,
      false,
    );
    assert.equal(
      sendTurnRequestSchema.safeParse({
        prompt: "hi",
        allowNestedDispatch: true,
      }).success,
      false,
    );

    assert.deepStrictEqual(
      resolveWriteOriginResponseSchema.parse({ resolved: false }),
      { resolved: false },
    );
    assert.deepStrictEqual(
      resolveWriteOriginResponseSchema.parse({
        resolved: true,
        origin: {
          sessionId: "ses_1",
          turnId: "trn_1",
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
        },
      }),
      {
        resolved: true,
        origin: {
          sessionId: "ses_1",
          turnId: "trn_1",
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
        },
      },
    );
  });

  void it("supports daemonVersion and turnObservationPayloadSchema blob hashes", () => {
    const promptHash = createHash("sha256")
      .update("hello prompt", "utf8")
      .digest("hex");
    const resultHash = createHash("sha256")
      .update("hello result", "utf8")
      .digest("hex");
    const startedAt = "2026-12-20T01:00:00.000Z";
    const endedAt = "2026-12-20T01:00:05.000Z";

    const turn = turnSchema.parse({
      turnId: "trn_hist_1",
      sessionId: "ses_hist_1",
      turnSeq: 1,
      status: "completed",
      daemonVersion: "0.2.0",
      replyDeliveryStatus: "delivered",
      requestedTarget: { harness: "mcode", model: "acme/model-a" },
      effortSelection: "harness_default",
      promptText: "hello prompt",
      resultText: "hello result",
      hasTranscriptGap: false,
      startedAt,
      endedAt,
    });
    assert.equal(turn.daemonVersion, "0.2.0");
    assert.equal(
      turnSummarySchema.parse(toTurnSummary(turn)).daemonVersion,
      "0.2.0",
    );

    const obsPayload = turnObservationPayloadSchema.parse({
      ...turn,
      promptBlobHash: promptHash,
      resultBlobHash: resultHash,
    });
    assert.equal(obsPayload.daemonVersion, "0.2.0");
    assert.equal(obsPayload.promptBlobHash, promptHash);
    assert.equal(obsPayload.resultBlobHash, resultHash);
    assert.equal(
      turnObservationPayloadSchema.safeParse({
        ...turn,
        promptBlobHash: "not-a-sha256",
      }).success,
      false,
    );

    // Strict execution-event schemas must reject unexpected extra keys.
    assert.equal(
      hubExecutionEventItemSchema.safeParse({
        factId: "fct_000000000000000000000001",
        factType: "turn_observation",
        nodeId: "node-a",
        sessionId: "ses_hist_1",
        turnId: "trn_hist_1",
        observedAt: endedAt,
        receivedAt: endedAt,
        contentSha256: promptHash,
        subject: { sessionId: "ses_hist_1", turnId: "trn_hist_1" },
        payload: { status: "completed" },
        extraField: "disallowed",
      }).success,
      false,
    );
    assert.equal(
      hubExecutionEventsPageResponseSchema.safeParse({
        items: [],
        extraField: "disallowed",
      }).success,
      false,
    );
  });

  void it("validates strict hubDispatchedItemSchema and hubDispatchedPageResponseSchema contracts", () => {
    const item = hubDispatchedItemSchema.parse({
      childSessionId: "ses_child_1",
      childTurnId: "trn_child_1",
      parentSessionId: "ses_parent_1",
      parentTurnId: "trn_parent_1",
      nodeId: "node-dispatch-1",
      observedAt: "2026-12-20T04:00:00.000Z",
      sourceFactId: "fct_dispatch_1",
      childArchived: true,
    });
    assert.equal(item.childArchived, true);
    assert.equal(item.childTurnId, "trn_child_1");
    assert.equal(item.parentTurnId, "trn_parent_1");

    const sessionOnlyItem = hubDispatchedItemSchema.parse({
      childSessionId: "ses_child_2",
      parentSessionId: "ses_parent_1",
      nodeId: "node-dispatch-1",
      observedAt: "2026-12-20T04:01:00.000Z",
      sourceFactId: "fct_dispatch_2",
      childArchived: false,
    });
    assert.equal(sessionOnlyItem.childTurnId, undefined);
    assert.equal(sessionOnlyItem.parentTurnId, undefined);
    assert.equal(sessionOnlyItem.childArchived, false);

    const page = hubDispatchedPageResponseSchema.parse({
      scope: "session",
      scopeId: "ses_parent_1",
      items: [item, sessionOnlyItem],
      nextCursor: "opaque_dispatch_cursor",
    });
    assert.equal(page.scope, "session");
    assert.equal(page.scopeId, "ses_parent_1");
    assert.equal(page.items.length, 2);

    const turnPage = hubDispatchedPageResponseSchema.parse({
      scope: "turn",
      scopeId: "trn_parent_1",
      items: [item],
    });
    assert.equal(turnPage.scope, "turn");
    assert.equal(turnPage.nextCursor, undefined);

    // Reject unknown keys and invalid scope values.
    assert.equal(
      hubDispatchedItemSchema.safeParse({
        ...item,
        extraField: "disallowed",
      }).success,
      false,
    );
    assert.equal(
      hubDispatchedPageResponseSchema.safeParse({
        ...page,
        extraField: "disallowed",
      }).success,
      false,
    );
    assert.equal(
      hubDispatchedPageResponseSchema.safeParse({
        ...page,
        scope: "node",
      }).success,
      false,
    );
    assert.equal(
      hubDispatchedItemSchema.safeParse({
        ...item,
        childArchived: "yes",
      }).success,
      false,
    );
  });

  void it("validates ticket_graph_observation archive facts and Hub ticket query responses", () => {
    const blobHash =
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const basePayload = {
      operation: "init" as const,
      replica: {
        copyRoot: "/repo-a",
        configPath: "star-tickets.json",
      },
      graphConfig: {
        ticketGraphId: "tg_0123456789abcdef01234567",
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      },
      completeness: "partial_write" as const,
      items: [],
    };
    const initFactInput = {
      factId: "obs_0123456789abcdef01234567",
      factType: "ticket_graph_observation" as const,
      nodeId: "node_alpha",
      observedAt: "2026-12-20T00:00:00.000Z",
      subject: { ticketGraphId: "tg_0123456789abcdef01234567" },
      payload: basePayload,
    };
    const initFact = archiveFactSchema.parse({
      ...initFactInput,
      contentSha256: computeArchiveFactContentSha256(initFactInput),
    });
    assert.equal(initFact.factType, "ticket_graph_observation");

    // complete_manifest is allowed only for sync and requires manifestTicketIds;
    // partial_write forbids manifestTicketIds; fork_id and previousTicketGraphId are removed.
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        completeness: "complete_manifest",
        manifestTicketIds: [],
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        operation: "sync",
        completeness: "complete_manifest",
        manifestTicketIds: [],
      }).success,
      true,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        operation: "sync",
        completeness: "complete_manifest",
        manifestTicketIds: undefined,
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        operation: "fork_id",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        previousTicketGraphId: "tg_999999999999999999999999",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        operation: "status",
        completeness: "partial_write",
        manifestTicketIds: ["01"],
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketGraphObservationFactPayloadSchema.safeParse({
        ...basePayload,
        operation: "status",
        completeness: "complete_manifest",
        manifestTicketIds: ["01"],
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketObservationOperationSchema.safeParse("fork_id")
        .success,
      false,
    );
    assert.equal(
      protocolExports.ticketObservationOperationSchema.safeParse("create")
        .success,
      false,
    );
    assert.equal(
      protocolExports.hubTicketObservationDetailResponseSchema.safeParse({
        factId: initFact.factId,
        nodeId: "node_alpha",
        ticketGraphId: "tg_0123456789abcdef01234567",
        operation: "init",
        replica: basePayload.replica,
        graphConfig: basePayload.graphConfig,
        previousTicketGraphId: "tg_999999999999999999999999",
        observedAt: initFactInput.observedAt,
        receivedAt: "2026-12-20T00:00:01.000Z",
        contentSha256: initFact.contentSha256,
        completeness: "partial_write",
        items: [],
      }).success,
      false,
    );

    // Reject absolute or escaping filePath in archivedTicketItemSchema.
    assert.equal(
      protocolExports.archivedTicketItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ticketId: "01",
        filePath: "/abs/issues/01.md",
        fileState: "written",
        historyState: "recorded",
        contentBlobHash: blobHash,
      }).success,
      false,
    );
    assert.equal(
      protocolExports.archivedTicketItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ticketId: "01",
        filePath: "../issues/01.md",
        fileState: "written",
        historyState: "recorded",
        contentBlobHash: blobHash,
      }).success,
      false,
    );
    assert.equal(
      protocolExports.ticketObservationOperationSchema.safeParse("batch")
        .success,
      false,
    );
    assert.equal(
      protocolExports.archivedTicketItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ref: "new_ticket",
        ticketId: "01",
        filePath: "issues/01.md",
        fileState: "written",
        historyState: "recorded",
        statusAfter: "open",
        blockedByAfter: [],
        contentBlobHash: blobHash,
      }).success,
      false,
    );
    assert.equal(
      protocolExports.archivedTicketItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ticketId: "01",
        filePath: "issues/01.md",
        fileState: "written",
        historyState: "recorded",
        statusAfter: "open",
        blockedByAfter: [],
        contentBlobHash: blobHash,
      }).success,
      true,
    );

    // Unified ticket-history query validates strict fields and rejects from > to.
    assert.equal(
      protocolExports.hubTicketHistoryQuerySchema.safeParse({
        from: "2026-12-20T02:00:00.000Z",
        to: "2026-12-20T01:00:00.000Z",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubTicketHistoryQuerySchema.safeParse({
        originSessionId: "ses_origin_1",
        originTurnId: "trn_origin_1",
        operation: "status",
        ticketId: "01",
        includeContent: "true",
      }).success,
      true,
    );
    assert.equal(
      protocolExports.hubTicketHistoryQuerySchema.safeParse({
        unknownFlag: "bad",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubTicketGraphsPageResponseSchema.safeParse({
        items: [],
        totalCount: 0,
      }).success,
      true,
    );
    assert.equal(
      protocolExports.hubGraphTicketsPageResponseSchema.safeParse({
        ticketGraphId: "tg_0123456789abcdef01234567",
        items: [],
        totalCount: 0,
      }).success,
      true,
    );
    assert.equal(
      protocolExports.hubTicketHistoryPageResponseSchema.safeParse({
        items: [
          {
            factId: initFact.factId,
            nodeId: "node_alpha",
            ticketGraphId: "tg_0123456789abcdef01234567",
            operation: "init",
            replica: basePayload.replica,
            graphConfig: basePayload.graphConfig,
            observedAt: initFactInput.observedAt,
            receivedAt: "2026-12-20T00:00:01.000Z",
            contentSha256: initFact.contentSha256,
            completeness: "partial_write",
            totalItemsCount: 0,
            items: [],
          },
        ],
        totalCount: 1,
      }).success,
      true,
    );
    assert.equal(
      protocolExports.hubTicketHistoryObservationSchema.safeParse({
        factId: initFact.factId,
        nodeId: "node_alpha",
        ticketGraphId: "tg_0123456789abcdef01234567",
        operation: "init",
        replica: basePayload.replica,
        observedAt: initFactInput.observedAt,
        receivedAt: "2026-12-20T00:00:01.000Z",
        contentSha256: initFact.contentSha256,
        completeness: "partial_write",
        previousTicketGraphId: "tg_999999999999999999999999",
        totalItemsCount: 0,
        items: [],
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubTicketHistoryItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ref: "deprecated_ref",
        ticketId: "01",
        fileState: "written",
        historyState: "recorded",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubTicketHistoryItemSchema.safeParse({
        changeId: "tch_0123456789abcdef01234567",
        seq: 1,
        ticketId: "01",
        fileState: "written",
        historyState: "recorded",
        ticketChangeOrigin: {
          sessionId: "ses_origin_1",
          turnId: "trn_origin_1",
        },
      }).success,
      true,
    );
    assert.equal("hubTicketObservationsQuerySchema" in protocolExports, false);
    assert.equal(
      "hubTicketObservationsPageResponseSchema" in protocolExports,
      false,
    );
    assert.equal("hubTicketObservationSummarySchema" in protocolExports, false);
    assert.equal("hubOriginTicketChangesQuerySchema" in protocolExports, false);
    assert.equal(
      "hubOriginTicketChangesPageResponseSchema" in protocolExports,
      false,
    );
    assert.equal("hubOriginTicketChangeItemSchema" in protocolExports, false);
    assert.equal("ticketGraphTicketParamSchema" in protocolExports, false);
    assert.equal(
      protocolExports.hubTicketObservationDetailResponseSchema.safeParse({
        factId: initFact.factId,
        nodeId: "node_alpha",
        ticketGraphId: "tg_0123456789abcdef01234567",
        operation: "init",
        replica: basePayload.replica,
        graphConfig: basePayload.graphConfig,
        observedAt: initFactInput.observedAt,
        receivedAt: "2026-12-20T00:00:01.000Z",
        contentSha256: initFact.contentSha256,
        completeness: "partial_write",
        items: [],
      }).success,
      true,
    );
  });

  void it("validates unified hubExportTicketsQuerySchema scopes and rejects conflicting or unknown parameters", () => {
    const graphId = "tg_0123456789abcdef01234567";

    // Default ticket-only window accepts optional filters (including explicit false).
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({}).success,
      true,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        nodeId: "node-a",
        ticketGraphId: graphId,
        from: "2026-12-20T00:00:00Z",
        to: "2026-12-20T01:00:00Z",
        includeWriteTurns: "false",
      }).success,
      true,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        from: "2026-12-20T02:00:00Z",
        to: "2026-12-20T01:00:00Z",
      }).success,
      false,
    );

    // Unified graph + write turns mode accepts only ticketGraphId + includeWriteTurns="true".
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        ticketGraphId: graphId,
        includeWriteTurns: "true",
      }).success,
      true,
    );
    // Rejects missing ticketGraphId, nodeId, from, to, or unknown keys.
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        includeWriteTurns: "true",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        ticketGraphId: graphId,
        nodeId: "node-a",
        includeWriteTurns: "true",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        ticketGraphId: graphId,
        from: "2026-12-20T00:00:00Z",
        includeWriteTurns: "true",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        ticketGraphId: graphId,
        to: "2026-12-20T01:00:00Z",
        includeWriteTurns: "true",
      }).success,
      false,
    );
    assert.equal(
      protocolExports.hubExportTicketsQuerySchema.safeParse({
        ticketGraphId: graphId,
        unknownKey: "x",
      }).success,
      false,
    );
  });

  void it("requires fileState written or unchanged on updateTicketDepsResultSchema while retaining fileWritten", () => {
    const base = {
      ticketGraphId: "tg_0123456789abcdef01234567",
      configPath: "/repo/star-tickets.json",
      ticketId: "02",
      filePath: "/repo/issues/02.md",
      blockedByBefore: ["01"],
      blockedByAfter: ["01", "03"],
      fileWritten: true,
      historyRecorded: true,
    };

    assert.equal(
      protocolExports.updateTicketDepsResultSchema.safeParse({
        ...base,
        fileState: "written",
      }).success,
      true,
    );
    assert.equal(
      protocolExports.updateTicketDepsResultSchema.safeParse({
        ...base,
        blockedByAfter: ["01"],
        fileWritten: false,
        fileState: "unchanged",
      }).success,
      true,
    );
    assert.equal(
      protocolExports.updateTicketDepsResultSchema.safeParse(base).success,
      false,
    );
    assert.equal(
      protocolExports.updateTicketDepsResultSchema.safeParse({
        ...base,
        fileState: "failed",
      }).success,
      false,
    );
  });

  void it("explains explicit timezone offset requirement when isoTimestampSchema rejects offsetless input", () => {
    const parsed = protocolExports.isoTimestampSchema.safeParse(
      "2026-12-20T00:00:00",
    );
    assert.equal(parsed.success, false);
    const message = parsed.error.issues[0]?.message ?? "";
    assert.match(message, /timezone offset/iu);
    assert.match(message, /Z/u);
    assert.match(message, /±HH:MM/u);
  });
});
