import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  type TranscriptEntryIndex,
  type TranscriptRecord,
} from "@star/protocol";
import { hc } from "hono/client";

import {
  presentEntryDetailText,
  presentNodeDetailText,
  presentSessionDetailText,
  presentTranscriptText,
  presentTurnDetailText,
} from "../../src/cli/presenters.ts";
import {
  toSafeTextLines,
  toSingleSafeLine,
} from "../../src/cli/text-helpers.ts";
import {
  readHubHttpFailure,
  redactHubFailure,
  resolveHubConnection,
} from "../../src/rpc/hub-client.ts";

/**
 * Compile-time Hono RPC checks verified during light-gate `typecheck` against
 * `@star/api/rpc` (`dist/rpc.d.ts`). Never executed at runtime with bogus calls.
 */
export async function verifyStarHubRpcContracts(
  baseUrl: string,
  readToken: string,
): Promise<void> {
  const client = hc<HubApi>(baseUrl);
  const headers = { authorization: `Bearer ${readToken}` };

  const nodesRes = await client.api.v2.nodes.$get(
    { query: { nodeId: "node-a", limit: "10" } },
    { headers },
  );
  if (nodesRes.status === 200) {
    const body = await nodesRes.json();
    assert.ok(Array.isArray(body.items));
    // @ts-expect-error nonExistentField does not exist on HubNodesResponse
    const badField: unknown = body.nonExistentField;
    assert.equal(badField, undefined);
  }

  const modelsRes = await client.api.v2.models.$get(
    { query: { model: "vendor/same/id+v #1", provider: "star-one" } },
    { headers },
  );
  if (modelsRes.status === 200) {
    const body = await modelsRes.json();
    assert.ok(Array.isArray(body.items));
    // @ts-expect-error account quota must never appear on catalog model items
    const badQuota: unknown = body.items[0]?.quota;
    assert.equal(badQuota, undefined);
  }

  const sessionsRes = await client.api.v2.sessions.$get(
    { query: { summaryStatus: "lost", model: "vendor/same/id+v #1" } },
    { headers },
  );
  if (sessionsRes.status === 200) {
    const body = await sessionsRes.json();
    assert.ok(Array.isArray(body.items));
    // @ts-expect-error session list must never carry large transcriptEntries arrays
    const badEntries: unknown = body.items[0]?.transcriptEntries;
    assert.equal(badEntries, undefined);
  }

  await client.api.v2["execution-events"].$get(
    { query: { nodeId: "node-a", sessionId: "ses_1", turnId: "trn_1" } },
    { headers },
  );

  await client.api.v2.export.execution.$get(
    { query: { nodeId: "node-a", sessionId: "ses_1", turnId: "trn_1" } },
    { headers },
  );

  await client.api.v2.export.tickets.$get(
    {
      query: {
        nodeId: "node-a",
        ticketGraphId: "tg_111111111111111111111111",
        from: "2026-12-20T00:00:00Z",
        to: "2026-12-20T01:00:00Z",
      },
    },
    { headers },
  );

  await client.api.v2.export.tickets.$get(
    {
      query: {
        ticketGraphId: "tg_111111111111111111111111",
        includeWriteTurns: "true",
      },
    },
    { headers },
  );

  await client.api.v2.export.tickets.$get({
    // @ts-expect-error misspelled query parameter `graph` instead of `ticketGraphId`
    query: { graph: "tg_111111111111111111111111" },
  });

  await client.api.v2.export.tickets.$get({
    query: {
      ticketGraphId: "tg_111111111111111111111111",
      // @ts-expect-error includeWriteTurns only accepts "true" | "false"
      includeWriteTurns: true,
    },
  });

  const sesMilRes = await client.api.v2.sessions[":sessionId"].milestones.$get(
    { param: { sessionId: "ses_1" }, query: { tail: "10", afterSeq: "0" } },
    { headers },
  );
  if (sesMilRes.status === 200) {
    const body = await sesMilRes.json();
    assert.ok(Array.isArray(body.milestones));
    // @ts-expect-error milestones endpoint must never inline transcriptEntries
    const badEntries: unknown = body.transcriptEntries;
    assert.equal(badEntries, undefined);
  }

  const trnMilRes = await client.api.v2.turns[":turnId"].milestones.$get(
    { param: { turnId: "trn_1" }, query: {} },
    { headers },
  );
  if (trnMilRes.status === 200) {
    const body = await trnMilRes.json();
    assert.ok(Array.isArray(body.milestones));
  }

  await client.api.v2.sessions[":sessionId"].milestones.$get({
    param: { sessionId: "ses_1" },
    // @ts-expect-error Hub milestones endpoint does not accept `follow`
    query: { follow: "true" },
  });

  // @ts-expect-error missing required `turnId` param
  await client.api.v2.turns[":turnId"].milestones.$get({ param: {} });

  const sessionToolsRes = await client.api.v2.sessions[":sessionId"].tools.$get(
    { param: { sessionId: "ses_1" }, query: { limit: "50" } },
    { headers },
  );
  if (sessionToolsRes.status === 200) {
    const body = await sessionToolsRes.json();
    assert.ok(Array.isArray(body.items));
  }

  const turnToolRes = await client.api.v2.turns[":turnId"].tool.$get(
    { param: { turnId: "trn_1" }, query: { toolCallId: "mcp/ns:call:1" } },
    { headers },
  );
  if (turnToolRes.status === 200) {
    const body = await turnToolRes.json();
    assert.equal(typeof body.sessionId, "string");
  }

  const sessionDetailRes = await client.api.v2.sessions[":sessionId"].$get(
    { param: { sessionId: "ses_1" } },
    { headers },
  );
  if (sessionDetailRes.status === 200) {
    const body = await sessionDetailRes.json();
    assert.equal(typeof body.turnsCount, "number");
    // @ts-expect-error turns array must not exist on HubSessionDetailResponse
    const badTurns: unknown = body.turns;
    assert.equal(badTurns, undefined);
    // @ts-expect-error transcriptEntries must not exist on HubSessionDetailResponse
    const badEntries: unknown = body.transcriptEntries;
    assert.equal(badEntries, undefined);
  }

  await client.api.v2.sessions[":sessionId"].$get({
    param: { sessionId: "ses_1" },
    // @ts-expect-error Hub session detail endpoint no longer accepts slice query params
    query: { cursor: "0", limit: "10" },
  });

  const turnDetailRes = await client.api.v2.turns[":turnId"].$get(
    { param: { turnId: "trn_1" } },
    { headers },
  );
  if (turnDetailRes.status === 200) {
    const body = await turnDetailRes.json();
    assert.equal(typeof body.sessionContext.lifecycle, "string");
    // @ts-expect-error full session object must not exist on HubTurnDetailResponse
    const badSession: unknown = body.session;
    assert.equal(badSession, undefined);
    // @ts-expect-error summaryStatus must not exist on sessionContext
    const badSummary: unknown = body.sessionContext.summaryStatus;
    assert.equal(badSummary, undefined);
  }

  await client.api.v2.turns[":turnId"].$get({
    param: { turnId: "trn_1" },
    // @ts-expect-error Hub turn detail endpoint no longer accepts slice query params
    query: { cursor: "0", limit: "10" },
  });
  // Negative compile-time assertions for misspelled query params, missing params, and bad methods.
  await client.api.v2.nodes.$get({
    // @ts-expect-error misspelled query parameter `node` instead of `nodeId`
    query: { node: "node-a" },
  });

  await client.api.v2.models.$get({
    // @ts-expect-error misspelled query parameter `modelId` instead of `model`
    query: { modelId: "gpt-5" },
  });

  await client.api.v2.sessions.$get({
    // @ts-expect-error misspelled query parameter `status` instead of `summaryStatus`
    query: { status: "idle" },
  });

  await client.api.v2.sessions.$get({
    // @ts-expect-error invalid summaryStatus literal value
    query: { summaryStatus: "invalid_status" },
  });

  await client.api.v2.export.execution.$get({
    // @ts-expect-error misspelled query parameter `startTime` instead of `from`
    query: { startTime: "2026-12-13T00:00:00Z" },
  });

  // @ts-expect-error missing required `sessionId` param
  await client.api.v2.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error missing required `entryId` param
  await client.api.v2["transcript-entries"][":entryId"].$get({ param: {} });

  // @ts-expect-error missing required `attachmentId` param
  await client.api.v2.attachments[":attachmentId"].$get({ param: {} });

  // @ts-expect-error GET-only diagnostics route rejects $post
  await client.api.v2.diagnostics.$post();

  // @ts-expect-error /api/v1 routes were removed in Hub archive protocol v2
  await client.api.v1.diagnostics.$get();
}

void describe("star-hub RPC contract and connection helpers", () => {
  void it("exposes compile-time HubApi RPC checks", () => {
    assert.equal(typeof verifyStarHubRpcContracts, "function");
  });

  void it("enforces --hub-url priority, rejects missing/invalid URLs without fallback, ignores legacy/ingest env vars, and resolves read tokens", () => {
    const missing = resolveHubConnection({ env: {} });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.failure.code, "MISSING_HUB_URL");
      assert.match(missing.failure.message, /--hub-url/u);
      assert.match(missing.failure.message, /STAR_HUB_READ_URL/u);
      assert.equal(missing.failure.message.includes("STAR_HUB_URL"), false);
    }

    const legacyAndIngestIgnored = resolveHubConnection({
      env: {
        STAR_HUB_URL: "http://127.0.0.1:4310",
        STAR_HUB_INGEST_URL: "http://127.0.0.1:4311",
        STAR_HUB_INGEST_TOKEN: "ingest-only-token",
      },
    });
    assert.equal(legacyAndIngestIgnored.ok, false);
    if (!legacyAndIngestIgnored.ok) {
      assert.equal(legacyAndIngestIgnored.failure.code, "MISSING_HUB_URL");
    }

    const ingestTokenIgnored = resolveHubConnection({
      env: {
        STAR_HUB_READ_URL: "http://127.0.0.1:4310",
        STAR_HUB_INGEST_TOKEN: "ingest-only-token",
      },
    });
    assert.equal(ingestTokenIgnored.ok, true);
    if (ingestTokenIgnored.ok) {
      assert.equal(ingestTokenIgnored.headers.authorization, undefined);
    }

    const overrideValid = resolveHubConnection({
      hubUrl: "http://127.0.0.1:4999/",
      token: "cli-token",
      env: {
        STAR_HUB_READ_URL: "http://127.0.0.1:4310",
        STAR_HUB_READ_TOKEN: "env-token",
      },
    });
    assert.equal(overrideValid.ok, true);
    if (overrideValid.ok) {
      assert.equal(overrideValid.baseUrl, "http://127.0.0.1:4999");
      assert.equal(overrideValid.headers.authorization, "Bearer cli-token");
    }

    const invalidOverrideDoesNotFallback = resolveHubConnection({
      hubUrl: "ftp://invalid-scheme",
      env: { STAR_HUB_READ_URL: "http://127.0.0.1:4310" },
    });
    assert.equal(invalidOverrideDoesNotFallback.ok, false);
    if (!invalidOverrideDoesNotFallback.ok) {
      assert.equal(
        invalidOverrideDoesNotFallback.failure.code,
        "INVALID_HUB_URL",
      );
    }

    const unparseableUrl = resolveHubConnection({
      hubUrl: "not-a-valid-url",
      env: { STAR_HUB_READ_URL: "http://127.0.0.1:4310" },
    });
    assert.equal(unparseableUrl.ok, false);
    if (!unparseableUrl.ok) {
      assert.equal(unparseableUrl.failure.code, "INVALID_HUB_URL");
      assert.match(unparseableUrl.failure.message, /STAR_HUB_READ_URL/u);
      assert.equal(
        unparseableUrl.failure.message.includes("STAR_HUB_URL"),
        false,
      );
    }

    const envFallback = resolveHubConnection({
      env: {
        STAR_HUB_READ_URL: "http://127.0.0.1:4310/",
        STAR_HUB_READ_TOKEN: "env-read-token",
      },
    });
    assert.equal(envFallback.ok, true);
    if (envFallback.ok) {
      assert.equal(envFallback.baseUrl, "http://127.0.0.1:4310");
      assert.equal(envFallback.headers.authorization, "Bearer env-read-token");
    }

    for (const badQueryOrHash of [
      "http://127.0.0.1:4310?x=1",
      "http://127.0.0.1:4310/#frag",
      "http://127.0.0.1:4310?",
      "http://127.0.0.1:4310#",
    ]) {
      const viaArg = resolveHubConnection({
        hubUrl: badQueryOrHash,
        env: { STAR_HUB_READ_URL: "http://127.0.0.1:4310" },
      });
      assert.equal(
        viaArg.ok,
        false,
        `Expected rejection for ${badQueryOrHash}`,
      );
      if (!viaArg.ok) {
        assert.equal(viaArg.failure.code, "INVALID_HUB_URL");
      }

      const viaEnv = resolveHubConnection({
        env: { STAR_HUB_READ_URL: badQueryOrHash },
      });
      assert.equal(viaEnv.ok, false);
      if (!viaEnv.ok) {
        assert.equal(viaEnv.failure.code, "INVALID_HUB_URL");
      }
    }

    // Embedded credentials in Hub URL must be rejected without echoing credentials.
    for (const embeddedUrl of [
      "http://reader:super-secret-pass@127.0.0.1:4310",
      "http://only-user@127.0.0.1:4310",
    ]) {
      const credsRes = resolveHubConnection({
        hubUrl: embeddedUrl,
        env: {},
      });
      assert.equal(credsRes.ok, false);
      if (!credsRes.ok) {
        assert.equal(credsRes.failure.code, "INVALID_HUB_URL");
        assert.equal(
          credsRes.failure.message.includes("super-secret-pass"),
          false,
        );
        assert.equal(credsRes.failure.message.includes("only-user"), false);
      }
    }

    // Read-token redaction strips Bearer token across single and multi-line fragments.
    const secretToken = "hub_read_line1\nhub_read_line2";
    const redacted = redactHubFailure(
      {
        kind: "failure",
        code: "UNAUTHORIZED",
        statusCode: 401,
        message: `Header failed for Bearer ${secretToken} and fragment hub_read_line2`,
      },
      { authorization: `Bearer ${secretToken}` },
    );
    assert.equal(redacted.message.includes("hub_read_line1"), false);
    assert.equal(redacted.message.includes("hub_read_line2"), false);
    assert.match(redacted.message, /\[REDACTED\]/u);
  });

  void it("renders Hub-merged node detail harnesses directly without re-merging raw catalog or diagnostics snapshots", () => {
    const tOlder = "2026-12-13T09:00:00.000Z";
    const tNewer = "2026-12-13T10:00:00.000Z";
    const diagOnly = presentNodeDetailText({
      nodeId: "node-diag-only",
      lastHeartbeatAt: tNewer,
      diagnosticsObservedAt: tNewer,
      diagnostics: {
        nodeId: "node-diag-only",
        pid: 101,
        startedAt: tOlder,
        observedAt: tNewer,
        tracingEnabled: false,
        workerPool: { hits: 0, misses: 0, evictions: 0, managedProcesses: [] },
        phaseTimingsMs: {},
        storage: { dbBytes: 1024, blobBytes: 0, capacityBlocked: false },
        outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
        harnesses: [
          {
            harness: "codex",
            status: "auth_failed",
            message: "Login expired",
            observedAt: tNewer,
          },
        ],
        transcriptGapsCount: 0,
      },
      harnesses: [
        {
          harness: "codex",
          status: "auth_failed",
          message: "Login expired",
          observedAt: tNewer,
        },
      ],
      quotaSnapshots: [],
      sessions: [],
      sessionsCount: 0,
    });
    assert.match(
      diagOnly.lines.join("\n"),
      /Harness codex: status=auth_failed/u,
    );

    const rendered = presentNodeDetailText({
      nodeId: "node-merged",
      lastHeartbeatAt: tNewer,
      catalogObservedAt: tOlder,
      diagnosticsObservedAt: tNewer,
      catalog: {
        nodeId: "node-merged",
        observedAt: tOlder,
        harnesses: [
          {
            harness: "codex",
            status: "ready",
            version: "0.177.0",
            observedAt: tNewer,
          },
        ],
        models: [],
      },
      diagnostics: {
        nodeId: "node-merged",
        pid: 102,
        startedAt: tOlder,
        observedAt: tNewer,
        tracingEnabled: false,
        workerPool: { hits: 1, misses: 0, evictions: 0, managedProcesses: [] },
        phaseTimingsMs: {},
        storage: { dbBytes: 1024, blobBytes: 0, capacityBlocked: false },
        outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
        harnesses: [
          {
            harness: "opencode",
            status: "spawn_failed",
            observedAt: tNewer,
          },
        ],
        transcriptGapsCount: 0,
      },
      harnesses: [
        {
          harness: "codex",
          status: "protocol_error",
          version: "0.177.0",
          message: "Hub authoritative conclusion",
          observedAt: tOlder,
        },
      ],
      quotaSnapshots: [],
      sessions: [],
      sessionsCount: 0,
    });
    const renderedText = rendered.lines.join("\n");
    assert.match(renderedText, /Harness codex: status=protocol_error/u);
    assert.equal(renderedText.includes("status=ready"), false);
    assert.equal(renderedText.includes("Harness opencode"), false);
  });

  void it("sanitizes multiline/NUL text safely", () => {
    assert.equal(toSingleSafeLine("hello\nworld\0", "fallback"), "hello world");
    assert.equal(toSingleSafeLine("   \n ", "fallback"), "fallback");
    assert.deepStrictEqual(toSafeTextLines("a\r\nb\0", "fallback"), ["a", "b"]);
    assert.deepStrictEqual(toSafeTextLines("", "fallback"), ["fallback"]);
  });

  void it("presents thought entries truthfully by kind, role, text availability, and completeness without guessing full text", () => {
    const t0 = "2026-12-13T10:00:00.000Z";
    const threeByteHash = createHash("sha256")
      .update("hmm", "utf8")
      .digest("hex");
    const fullHash = createHash("sha256")
      .update("complete thought", "utf8")
      .digest("hex");

    const baseSession = {
      sessionId: "ses_thought",
      nodeId: "node-a",
      lifecycle: "open" as const,
      summaryStatus: "interrupted" as const,
      executionTarget: { harness: "codex", model: "gpt-5-codex" },
      effortSelection: "harness_default" as const,
      workspace: {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      },
      archiveMode: "hub" as const,
      allowNestedDispatch: false,
      nativeContextRecoverable: true,
      turnCount: 1,
      createdAt: t0,
      updatedAt: t0,
    };

    const entries: TranscriptEntryIndex[] = [
      {
        entryId: "ent_partial_delta",
        sessionId: "ses_thought",
        sequence: 1,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought",
        role: "delta",
        contentBlobHash: threeByteHash,
        byteLength: 3,
        completeness: "partial_interrupted",
      },
      {
        entryId: "ent_complete_delta",
        sessionId: "ses_thought",
        sequence: 2,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought",
        role: "delta",
        contentBlobHash: threeByteHash,
        byteLength: 3,
        completeness: "complete",
      },
      {
        entryId: "ent_truncated",
        sessionId: "ses_thought",
        sequence: 3,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought",
        role: "standalone",
        contentBlobHash: threeByteHash,
        byteLength: 3,
        completeness: "truncated_by_harness",
        omittedBytes: 120,
      },
      {
        entryId: "ent_counts_only",
        sessionId: "ses_thought",
        sequence: 4,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought",
        role: "standalone",
        byteLength: 0,
        completeness: "empty",
      },
      {
        entryId: "ent_thought_gap",
        sessionId: "ses_thought",
        sequence: 5,
        turnId: "trn_1",
        observedAt: t0,
        source: "star",
        kind: "thought",
        role: "gap",
        byteLength: 0,
        completeness: "missing_gap",
        summary: "Thought lost on crash",
      },
      {
        entryId: "ent_summary_ok",
        sessionId: "ses_thought",
        sequence: 6,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought_summary",
        role: "standalone",
        contentBlobHash: threeByteHash,
        byteLength: 3,
        completeness: "complete",
      },
      {
        entryId: "ent_summary_partial_delta",
        sessionId: "ses_thought",
        sequence: 7,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought_summary",
        role: "delta",
        contentBlobHash: threeByteHash,
        byteLength: 3,
        completeness: "partial_interrupted",
      },
      {
        entryId: "ent_full_final",
        sessionId: "ses_thought",
        sequence: 8,
        turnId: "trn_1",
        observedAt: t0,
        source: "harness",
        harness: "codex",
        kind: "thought",
        role: "final",
        contentBlobHash: fullHash,
        byteLength: 16,
        completeness: "complete",
      },
    ];

    const transcriptText = presentTranscriptText({
      sessionId: "ses_thought",
      items: entries,
    }).lines.join("\n");

    const lineFor = (entryId: string): string => {
      const found = transcriptText
        .split("\n")
        .find((line) => line.includes(` ${entryId} `));
      assert.ok(found !== undefined, `Missing line for ${entryId}`);
      return found;
    };

    const partialDeltaLine = lineFor("ent_partial_delta");
    assert.equal(partialDeltaLine.includes("full-text"), false);
    assert.match(partialDeltaLine, /role=delta/u);
    assert.match(partialDeltaLine, /completeness=partial_interrupted/u);
    assert.match(partialDeltaLine, /bytes=3/u);

    const completeDeltaLine = lineFor("ent_complete_delta");
    assert.equal(completeDeltaLine.includes("full-text"), false);
    assert.match(completeDeltaLine, /delta/u);

    const truncatedLine = lineFor("ent_truncated");
    assert.equal(truncatedLine.includes("full-text"), false);
    assert.match(truncatedLine, /truncated_by_harness/u);
    assert.match(truncatedLine, /omittedBytes=120/u);

    const countsOnlyLine = lineFor("ent_counts_only");
    assert.equal(countsOnlyLine.includes("full-text"), false);
    assert.match(countsOnlyLine, /thought \(counts-only\/no-text\)/u);

    const gapLine = lineFor("ent_thought_gap");
    assert.equal(gapLine.includes("full-text"), false);
    assert.match(gapLine, /missing-gap\/no-text/u);
    assert.match(gapLine, /role=gap/u);

    const summaryOkLine = lineFor("ent_summary_ok");
    assert.match(summaryOkLine, /thought_summary \(summary-only\)/u);

    const summaryPartialLine = lineFor("ent_summary_partial_delta");
    assert.equal(summaryPartialLine.includes("full-text"), false);
    assert.equal(summaryPartialLine.includes("summary-only"), false);
    assert.match(summaryPartialLine, /delta/u);
    assert.match(summaryPartialLine, /partial_interrupted/u);

    const fullFinalLine = lineFor("ent_full_final");
    assert.match(fullFinalLine, /thought \(full-text\)/u);

    const partialRecord: TranscriptRecord = {
      ...entries[0]!,
      contentText: "hmm",
    };
    const partialEntryText =
      presentEntryDetailText(partialRecord).lines.join("\n");
    assert.equal(partialEntryText.includes("full-text"), false);
    assert.match(
      partialEntryText,
      /Completeness: partial_interrupted byteLength=3/u,
    );
    assert.match(partialEntryText, /^Content: hmm$/mu);

    const gapRecord: TranscriptRecord = {
      ...entries[4]!,
    };
    const gapEntryText = presentEntryDetailText(gapRecord).lines.join("\n");
    assert.equal(gapEntryText.includes("full-text"), false);
    assert.match(gapEntryText, /^Summary: Thought lost on crash$/mu);
    assert.match(gapEntryText, /^Content: \(none\)$/mu);

    // Record declaring byteLength > 0 without contentText must not claim full-text.
    const missingBodyRecord: TranscriptRecord = {
      ...entries[7]!,
      contentText: undefined,
    };
    const missingBodyText =
      presentEntryDetailText(missingBodyRecord).lines.join("\n");
    assert.equal(missingBodyText.includes("full-text"), false);
    assert.match(missingBodyText, /^Content: \(none\)$/mu);

    // Compact session & turn presenters show counts, gaps, snapshot times, and follow-up IDs without history arrays.
    const emptySessionText = presentSessionDetailText({
      session: {
        ...baseSession,
        summaryStatus: "created",
        turnCount: 0,
      },
      nodeLastHeartbeatAt: t0,
      turnsCount: 0,
      toolCallsCount: 0,
      transcriptEntriesCount: 0,
      transcriptGapsCount: 0,
      milestonesCount: 1,
      usageLedgerCount: 0,
    }).lines.join("\n");
    assert.match(emptySessionText, /Session ses_thought:/u);
    assert.match(
      emptySessionText,
      /nodeLastHeartbeatAt=2026-12-13T10:00:00\.000Z/u,
    );
    assert.match(emptySessionText, /turns=0/u);
    assert.match(emptySessionText, /milestones=1/u);
    assert.match(emptySessionText, /LatestTurn: none/u);
    assert.match(emptySessionText, /star-hub turns ses_thought/u);

    const turnDetailText = presentTurnDetailText({
      sessionContext: {
        sessionId: baseSession.sessionId,
        nodeId: baseSession.nodeId,
        lifecycle: baseSession.lifecycle,
        executionTarget: baseSession.executionTarget,
        effortSelection: baseSession.effortSelection,
        workspace: baseSession.workspace,
        archiveMode: baseSession.archiveMode,
      },
      nodeLastHeartbeatAt: t0,
      turn: {
        turnId: "trn_1",
        sessionId: "ses_thought",
        turnSeq: 1,
        status: "completed",
        requestedTarget: baseSession.executionTarget,
        effortSelection: "harness_default",
        promptText: "First prompt",
        resultText: "First reply",
        replyDeliveryStatus: "delivered",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t0,
      },
      toolCallsCount: 2,
      transcriptEntriesCount: 5,
      transcriptGapsCount: 0,
      milestonesCount: 3,
      usageLedgerCount: 1,
    }).lines.join("\n");
    assert.match(turnDetailText, /Turn #1 \(trn_1\):/u);
    assert.match(turnDetailText, /session=ses_thought/u);
    assert.match(turnDetailText, /Prompt: First prompt/u);
    assert.match(turnDetailText, /Result: First reply/u);
    assert.match(turnDetailText, /toolCalls=2/u);
    assert.match(turnDetailText, /star-hub transcript trn_1/u);
    assert.equal(turnDetailText.includes("summaryStatus"), false);
    assert.equal(turnDetailText.includes("latestTurnId"), false);
    assert.equal(turnDetailText.includes("latestTurnStatus"), false);
  });

  void it("preserves field-level validation issues in readHubHttpFailure ahead of generic error parsing", async () => {
    const v2Headers = new Headers({
      [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
    });
    const validationFailure = await readHubHttpFailure(
      {
        status: 400,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "VALIDATION_ERROR",
            message: "Request validation failed.",
            issues: [
              { path: ["limit"], message: "limit must not exceed 1000." },
            ],
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(validationFailure.code, "BAD_REQUEST");
    assert.equal(validationFailure.statusCode, 400);
    assert.match(
      validationFailure.message,
      /limit: limit must not exceed 1000\./u,
    );

    const notFoundFailure = await readHubHttpFailure(
      {
        status: 404,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "NODE_NOT_FOUND",
            message: "Node 'node-missing' not found.",
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(notFoundFailure.code, "NOT_FOUND");
    assert.equal(notFoundFailure.message, "Node 'node-missing' not found.");

    const nonJson502 = await readHubHttpFailure(
      {
        status: 502,
        headers: v2Headers,
        json: () => Promise.reject(new SyntaxError("Unexpected token <")),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(nonJson502.code, "HTTP_ERROR");
    assert.equal(nonJson502.statusCode, 502);
  });

  void it("rejects missing or mismatched X-Star-Archive-Protocol headers in readHubHttpFailure before reading JSON and cancels the body", async () => {
    for (const [label, headers, expectedServerCode] of [
      ["missing", new Headers(), "HUB_PROTOCOL_MISSING"],
      [
        "v1",
        new Headers({ [HUB_ARCHIVE_PROTOCOL_HEADER]: "1" }),
        "HUB_PROTOCOL_MISMATCH",
      ],
    ] as const) {
      let jsonCalled = false;
      let cancelled = false;
      const failure = await readHubHttpFailure(
        {
          status: 404,
          headers,
          body: {
            cancel: () => {
              cancelled = true;
              return Promise.resolve();
            },
          },
          json: () => {
            jsonCalled = true;
            return Promise.resolve({
              code: "NODE_NOT_FOUND",
              message: "Node not found.",
            });
          },
        },
        "http://127.0.0.1:4999",
      );
      assert.equal(failure.code, "PROTOCOL_INCOMPATIBLE", label);
      assert.equal(failure.serverCode, expectedServerCode, label);
      assert.equal(failure.statusCode, 404, label);
      assert.equal(jsonCalled, false, label);
      assert.equal(cancelled, true, label);
      assert.match(failure.message, /X-Star-Archive-Protocol|upgrade/iu);
    }
  });

  void it("returns structured ABORTED failure from readHubHttpFailure without rethrowing on AbortError or signal abort reasons", async () => {
    const v2Headers = new Headers({
      [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
    });
    const directAbortError = await readHubHttpFailure(
      {
        status: 400,
        headers: v2Headers,
        json: () =>
          Promise.reject(
            new DOMException("The operation was aborted.", "AbortError"),
          ),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(directAbortError.kind, "failure");
    assert.equal(directAbortError.code, "ABORTED");

    for (const trigger of [
      (c: AbortController) => c.abort(),
      (c: AbortController) => c.abort("SIGINT"),
      (c: AbortController) => c.abort(new Error("custom-abort")),
    ]) {
      const controller = new AbortController();
      const failure = await readHubHttpFailure(
        {
          status: 400,
          headers: v2Headers,
          json: () => {
            trigger(controller);
            return Promise.reject(controller.signal.reason);
          },
        },
        "http://127.0.0.1:4999",
        controller.signal,
      );
      assert.equal(failure.kind, "failure");
      assert.equal(failure.code, "ABORTED");
    }

    const preAborted = new AbortController();
    preAborted.abort("SIGTERM");
    let jsonCalled = false;
    const preAbortedFailure = await readHubHttpFailure(
      {
        status: 500,
        headers: v2Headers,
        json: () => {
          jsonCalled = true;
          return Promise.resolve({});
        },
      },
      "http://127.0.0.1:4999",
      preAborted.signal,
    );
    assert.equal(preAbortedFailure.code, "ABORTED");
    assert.equal(jsonCalled, false);
  });

  void it("preserves serverCode on 404/409 responses and maps HTTP 409 conflict without losing business codes", async () => {
    const v2Headers = new Headers({
      [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
    });
    const turnNotFound = await readHubHttpFailure(
      {
        status: 404,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "TURN_NOT_FOUND",
            message: "Turn 'trn_1' not found.",
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(turnNotFound.code, "NOT_FOUND");
    assert.equal(turnNotFound.serverCode, "TURN_NOT_FOUND");
    assert.equal(turnNotFound.statusCode, 404);

    const toolNotFound = await readHubHttpFailure(
      {
        status: 404,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "TOOL_CALL_NOT_FOUND",
            message: "Tool call 'tc_1' not found.",
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(toolNotFound.code, "NOT_FOUND");
    assert.equal(toolNotFound.serverCode, "TOOL_CALL_NOT_FOUND");

    const mismatch = await readHubHttpFailure(
      {
        status: 409,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "TOOL_CALL_TURN_MISMATCH",
            message: "Tool call 'tc_1' belongs to turn 'trn_1', not 'trn_2'.",
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(mismatch.code, "TOOL_CALL_TURN_MISMATCH");
    assert.equal(mismatch.serverCode, "TOOL_CALL_TURN_MISMATCH");
    assert.equal(mismatch.statusCode, 409);

    const genericConflict = await readHubHttpFailure(
      {
        status: 409,
        headers: v2Headers,
        json: () =>
          Promise.resolve({
            code: "SOME_CONFLICT",
            message: "Conflict.",
          }),
      },
      "http://127.0.0.1:4999",
    );
    assert.equal(genericConflict.code, "CONFLICT");
    assert.equal(genericConflict.serverCode, "SOME_CONFLICT");
    assert.equal(genericConflict.statusCode, 409);
  });
});
