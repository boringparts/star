import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { describe, it } from "node:test";

import { hc } from "hono/client";

import type { DaemonApi } from "../../src/daemon/app.ts";
import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { createIpcFetch } from "../../src/rpc/ipc-fetch.ts";
import { parseSseStream } from "../../src/rpc/sse.ts";
import { runMinimalAdapterBehaviorSuite } from "../support/adapter-behavior-suite.ts";
import { withIsolatedTestEnv } from "../support/test-harness.ts";

function rawUnixHttpRequest(options: {
  readonly socketPath: string;
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: options.socketPath,
        method: options.method,
        path: options.path,
        headers: { host: "star.local", ...options.headers },
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: data });
        });
      },
    );
    req.once("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

// Compile-time Hono RPC negative & positive checks (executed during `tsc --noEmit`).
export async function verifyDaemonRpcCompileContracts(
  socketPath: string,
): Promise<void> {
  const client = hc<DaemonApi>("http://star.local", {
    fetch: createIpcFetch(socketPath),
  });

  // Positive check with response status narrowing.
  const okRes = await client.v1.models.$get({
    query: { cwd: "/tmp", refresh: "true" },
  });
  if (okRes.status === 200) {
    const catalog = await okRes.json();
    const harnessesCheck: readonly unknown[] = catalog.harnesses;
    assert.ok(Array.isArray(harnessesCheck));
    // @ts-expect-error nonExistentField does not exist on RawCatalog
    const badField: unknown = catalog.nonExistentField;
    assert.equal(badField, undefined);
  }

  // @ts-expect-error missing required path parameter `sessionId`
  await client.v1.sessions[":sessionId"].$get({ param: {} });

  // @ts-expect-error misspelled query parameter `unknownField`
  await client.v1.models.$get({ query: { cwd: "/tmp", unknownField: "1" } });

  await client.v1.sessions.invoke.$post({
    json: {
      harness: "codex",
      model: "gpt-5",
      // @ts-expect-error wrong body field type (`workspace` must be "worktree" | "inherit")
      workspace: "invalid-mode",
      cwd: "/tmp",
      prompt: "hi",
    },
  });

  // @ts-expect-error invoke does not expose $get
  await client.v1.sessions.invoke.$get();
}

void describe("S1 daemon IPC, Hono RPC, concurrency, and adapter suite", () => {
  void it("rejects invalid raw HTTP requests with zero writes and runs concurrent auto-start & crash recovery", async (t) => {
    await withIsolatedTestEnv(t, {}, async (envCtx) => {
      envCtx.writeFakeConfig({
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["low", "high"],
            defaultEffort: "low",
            enabled: true,
          },
        ],
        turns: [
          {
            matchPrompt: "hang-crash-test",
            hangUntilInterrupt: true,
          },
        ],
      });

      // Concurrent auto-start: both callers connect to the exact same daemon PID.
      const [c1, c2] = await Promise.all([
        ensureDaemonClient({ env: envCtx.env }),
        ensureDaemonClient({ env: envCtx.env }),
      ]);
      const [h1, h2] = await Promise.all([
        c1.client.healthz.$get(),
        c2.client.healthz.$get(),
      ]);
      assert.equal(h1.status, 200);
      assert.equal(h2.status, 200);
      const b1 = await h1.json();
      const b2 = await h2.json();
      assert.equal(b1.pid, b2.pid);

      // Raw HTTP invalid requests must be rejected without mutating SQLite.
      const badContentType = await rawUnixHttpRequest({
        socketPath: envCtx.socketPath,
        method: "POST",
        path: "/v1/sessions/invoke",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({
          harness: "fake",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "bad",
        }),
      });
      assert.equal(badContentType.status, 400);

      const badPayload = await rawUnixHttpRequest({
        socketPath: envCtx.socketPath,
        method: "POST",
        path: "/v1/sessions/invoke",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ harness: "", model: "" }),
      });
      assert.equal(badPayload.status, 400);

      const managedBypass = await rawUnixHttpRequest({
        socketPath: envCtx.socketPath,
        method: "POST",
        path: "/v1/sessions/invoke",
        headers: {
          "content-type": "application/json",
          "x-star-managed-caller": "1",
        },
        body: JSON.stringify({
          harness: "fake",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "blocked",
        }),
      });
      assert.equal(managedBypass.status, 403);

      const listAfterInvalid = await c1.client.v1.sessions.$get({
        query: { allRepos: "true", includeClosed: "true" },
      });
      assert.equal(listAfterInvalid.status, 200);
      assert.deepStrictEqual((await listAfterInvalid.json()).items, []);

      // Graceful shutdown removes socket, then auto-start recovers cleanly.
      await envCtx.stopDaemonGracefully();
      assert.equal(existsSync(envCtx.socketPath), false);

      const clientAfterGraceful = await envCtx.getDaemonClient();
      const invRes = await clientAfterGraceful.v1.sessions.invoke.$post({
        json: {
          harness: "fake",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "hang-crash-test",
        },
      });
      assert.equal(invRes.status, 201);
      const accepted = await invRes.json();

      // Forceful SIGKILL leaves stale socket on disk; next call removes stale socket & reconciles turn to unknown.
      await envCtx.killDaemonForcefully();
      assert.equal(existsSync(envCtx.socketPath), true);

      const clientAfterCrash = await envCtx.getDaemonClient();
      const statusRes = await clientAfterCrash.v1.sessions[":sessionId"].$get({
        param: { sessionId: accepted.session.sessionId },
      });
      assert.equal(statusRes.status, 200);
      const statusDetail = await statusRes.json();
      assert.equal(statusDetail.session.summaryStatus, "unknown");
      assert.equal(statusDetail.latestTurn?.status, "unknown");

      // Wait on unknown turn returns promptly with satisfied=false and unknownTurnIds populated.
      const waitUnknown = await clientAfterCrash.v1.turns.wait.$post({
        json: {
          targets: [accepted.turn.turnId],
          mode: "all",
          timeoutMs: 2000,
        },
      });
      assert.equal(waitUnknown.status, 200);
      const waitBody = await waitUnknown.json();
      assert.equal(waitBody.satisfied, false);
      assert.deepStrictEqual(waitBody.unknownTurnIds, [accepted.turn.turnId]);

      const closeRes = await clientAfterCrash.v1.sessions[
        ":sessionId"
      ].close.$post({
        param: { sessionId: accepted.session.sessionId },
        json: { force: true },
      });
      assert.equal(closeRes.status, 200);
    });
  });

  void it("supports SSE log follow with concurrent status checks and releases subscriber without cancelling turn", async (t) => {
    await withIsolatedTestEnv(t, {}, async (envCtx) => {
      envCtx.writeFakeConfig({
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["low", "high"],
            defaultEffort: "low",
            enabled: true,
          },
        ],
        turns: [
          {
            matchPrompt: "slow-stream-task",
            delayMs: 450,
            resultText: "Slow task finished safely",
          },
        ],
      });

      const client = await envCtx.getDaemonClient();
      const invRes = await client.v1.sessions.invoke.$post({
        json: {
          harness: "fake",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "slow-stream-task",
        },
      });
      assert.equal(invRes.status, 201);
      const accepted = await invRes.json();

      const sseAbort = new AbortController();
      const sseRes = await client.v1.sessions[":sessionId"].milestones.$get(
        {
          param: { sessionId: accepted.session.sessionId },
          query: { follow: "true", tail: "10" },
        },
        { init: { signal: sseAbort.signal } },
      );
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.body !== null);

      const seenSeqs: number[] = [];
      for await (const frame of parseSseStream(sseRes.body, sseAbort.signal)) {
        const parsed = JSON.parse(frame.data) as { readonly sequence: number };
        seenSeqs.push(parsed.sequence);
        if (seenSeqs.length >= 2) {
          // While SSE stream is open, concurrent status request must succeed immediately.
          const concurrentStatus = await client.v1.sessions[":sessionId"].$get({
            param: { sessionId: accepted.session.sessionId },
          });
          assert.equal(concurrentStatus.status, 200);
          sseAbort.abort();
          break;
        }
      }

      // Allow daemon socket abort handler to release the subscriber.
      await new Promise((resolve) => setTimeout(resolve, 60));
      const diagAfterAbort = await envCtx.readDiagnostics();
      assert.equal(diagAfterAbort?.activeLogSubscribers, 0);

      // Accepted turn must continue and complete despite SSE unsubscribe.
      const waitRes = await client.v1.turns.wait.$post({
        json: { targets: [accepted.turn.turnId], mode: "all", timeoutMs: 5000 },
      });
      assert.equal(waitRes.status, 200);
      const waited = await waitRes.json();
      assert.equal(waited.turns[0]?.status, "completed");
      assert.equal(waited.turns[0]?.resultText, "Slow task finished safely");

      const closeRes = await client.v1.sessions[":sessionId"].close.$post({
        param: { sessionId: accepted.session.sessionId },
        json: { force: false },
      });
      assert.equal(closeRes.status, 200);
    });
  });

  void it("passes the reusable minimal adapter behavior contract suite on fake-harness", async (t) => {
    await withIsolatedTestEnv(t, {}, async (envCtx) => {
      envCtx.writeFakeConfig({
        harnessVersion: "fake-1.0.0",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["low", "high"],
            defaultEffort: "low",
            enabled: true,
          },
        ],
        turns: [
          {
            matchPrompt: "write-sample-file",
            writeFile: {
              relativePath: "generated/output.txt",
              content: "verified-by-suite\n",
            },
            resultText: "Wrote generated/output.txt",
          },
          {
            matchPrompt: "hang-for-interrupt",
            hangUntilInterrupt: true,
            interruptDelayMs: 30,
          },
        ],
      });

      const client = await envCtx.getDaemonClient();
      await runMinimalAdapterBehaviorSuite({
        client,
        cwd: envCtx.repoDir,
        target: {
          harness: "fake",
          model: "acme/shared-model",
          effort: "high",
          unsupportedEffort: "ultra-nonexistent",
          workspaceWriteFile: {
            relativePath: "generated/output.txt",
            expectedContent: "verified-by-suite\n",
            prompt: "write-sample-file",
          },
          hangPrompt: "hang-for-interrupt",
          simplePrompt: "simple",
        },
      });
    });
  });

  void it("isolates daemon discovery from caller shell env and strips parent agent pollution", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        extraEnv: {
          AGY_SUBAGENT_DEPTH: "2",
          ANTIGRAVITY_CONVERSATION_ID: "parent-conv",
          CODEX_THREAD_ID: "parent-thread",
          CLAUDECODE: "1",
          OPENCODE: "1",
          STAR_MANAGED: "1",
        },
      },
      async (envCtx) => {
        const envDumpPath = `${envCtx.rootDir}/env-dump.json`;
        envCtx.writeFakeConfig({
          harnessVersion: "fake-1.0.0",
          authenticated: true,
          recordEnvPath: envDumpPath,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const modelsRes = await client.v1.models.$get({
          query: { cwd: envCtx.repoDir, refresh: "true" },
        });
        assert.equal(modelsRes.status, 200);
        const childEnv = JSON.parse(
          readFileSync(envDumpPath, "utf8"),
        ) as Record<string, string | undefined>;
        assert.equal(childEnv.STAR_MANAGED, "1");
        assert.equal(childEnv.AGY_SUBAGENT_DEPTH, undefined);
        assert.equal(childEnv.ANTIGRAVITY_CONVERSATION_ID, undefined);
        assert.equal(childEnv.CODEX_THREAD_ID, undefined);
        assert.equal(childEnv.CLAUDECODE, undefined);
        assert.equal(childEnv.OPENCODE, undefined);
      },
    );
  });
});
