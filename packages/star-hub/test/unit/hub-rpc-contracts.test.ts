import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import { hc } from "hono/client";

import { normalizeCliArgv } from "../../src/cli/normalize-argv.ts";
import { presentNodeDetailText } from "../../src/cli/presenters.ts";
import {
  toSafeTextLines,
  toSingleSafeLine,
} from "../../src/cli/text-helpers.ts";
import { resolveHubConnection } from "../../src/rpc/hub-client.ts";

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

  const nodesRes = await client.api.v1.nodes.$get(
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

  const modelsRes = await client.api.v1.models.$get(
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

  const sessionsRes = await client.api.v1.sessions.$get(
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

  await client.api.v1.export.jsonl.$get(
    { query: { nodeId: "node-a", sessionId: "ses_1" } },
    { headers },
  );

  // Negative compile-time assertions for misspelled query params, missing params, and bad methods.
  await client.api.v1.nodes.$get({
    // @ts-expect-error misspelled query parameter `node` instead of `nodeId`
    query: { node: "node-a" },
  });

  await client.api.v1.models.$get({
    // @ts-expect-error misspelled query parameter `modelId` instead of `model`
    query: { modelId: "gpt-5" },
  });

  await client.api.v1.sessions.$get({
    // @ts-expect-error misspelled query parameter `status` instead of `summaryStatus`
    query: { status: "idle" },
  });

  await client.api.v1.sessions.$get({
    // @ts-expect-error invalid summaryStatus literal value
    query: { summaryStatus: "invalid_status" },
  });

  await client.api.v1.export.jsonl.$get({
    // @ts-expect-error misspelled query parameter `startTime` instead of `from`
    query: { startTime: "2026-12-13T00:00:00Z" },
  });

  // @ts-expect-error missing required `sessionId` param
  await client.api.v1.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error missing required `entryId` param
  await client.api.v1["transcript-entries"][":entryId"].$get({ param: {} });

  // @ts-expect-error missing required `attachmentId` param
  await client.api.v1.attachments[":attachmentId"].$get({ param: {} });

  // @ts-expect-error GET-only diagnostics route rejects $post
  await client.api.v1.diagnostics.$post();
}

void describe("star-hub RPC contract and connection helpers", () => {
  void it("exposes compile-time HubApi RPC checks", () => {
    assert.equal(typeof verifyStarHubRpcContracts, "function");
  });

  void it("enforces --hub-url priority, rejects missing/invalid URLs without fallback, and resolves tokens", () => {
    const missing = resolveHubConnection({ env: {} });
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.failure.code, "MISSING_HUB_URL");
      assert.match(missing.failure.message, /--hub-url/u);
      assert.match(missing.failure.message, /STAR_HUB_URL/u);
    }

    const overrideValid = resolveHubConnection({
      hubUrl: "http://127.0.0.1:4999/",
      token: "cli-token",
      env: {
        STAR_HUB_URL: "http://127.0.0.1:4310",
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
      env: { STAR_HUB_URL: "http://127.0.0.1:4310" },
    });
    assert.equal(invalidOverrideDoesNotFallback.ok, false);
    if (!invalidOverrideDoesNotFallback.ok) {
      assert.equal(
        invalidOverrideDoesNotFallback.failure.code,
        "INVALID_HUB_URL",
      );
    }

    const envFallback = resolveHubConnection({
      env: {
        STAR_HUB_URL: "http://127.0.0.1:4310/",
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
        env: { STAR_HUB_URL: "http://127.0.0.1:4310" },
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
        env: { STAR_HUB_URL: badQueryOrHash },
      });
      assert.equal(viaEnv.ok, false);
      if (!viaEnv.ok) {
        assert.equal(viaEnv.failure.code, "INVALID_HUB_URL");
      }
    }
  });

  void it("renders node detail harness health from diagnostics even when catalog is absent and prefers newer observedAt", () => {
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
      quotaSnapshots: [],
      sessions: [],
      sessionsCount: 0,
    });
    assert.match(
      diagOnly.lines.join("\n"),
      /Harness codex: status=auth_failed/u,
    );

    const merged = presentNodeDetailText({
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
            observedAt: tOlder,
          },
          {
            harness: "opencode",
            status: "ready",
            version: "2.4.5",
            observedAt: tOlder,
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
            harness: "codex",
            status: "protocol_error",
            version: "0.177.0",
            message: "429 quota",
            observedAt: tNewer,
          },
        ],
        transcriptGapsCount: 0,
      },
      quotaSnapshots: [],
      sessions: [],
      sessionsCount: 0,
    });
    const mergedText = merged.lines.join("\n");
    assert.match(mergedText, /Harness codex: status=protocol_error/u);
    assert.equal(
      mergedText.includes(
        "status=ready version=0.177.0 observedAt=2026-12-13T09",
      ),
      false,
    );
    assert.match(mergedText, /Harness opencode: status=ready/u);
  });

  void it("normalizes --json before `--` and sanitizes multiline/NUL text safely", () => {
    assert.deepStrictEqual(
      normalizeCliArgv(["nodes", "--json", "--", "--json"]),
      ["nodes", "--output=json", "--", "--json"],
    );
    assert.equal(toSingleSafeLine("hello\nworld\0", "fallback"), "hello world");
    assert.equal(toSingleSafeLine("   \n ", "fallback"), "fallback");
    assert.deepStrictEqual(toSafeTextLines("a\r\nb\0", "fallback"), ["a", "b"]);
    assert.deepStrictEqual(toSafeTextLines("", "fallback"), ["fallback"]);
  });
});
