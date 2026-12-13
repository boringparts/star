import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import { hc } from "hono/client";

import { normalizeCliArgv } from "../../src/cli/normalize-argv.ts";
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
