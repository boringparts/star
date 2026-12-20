import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient } from "@boringparts/star";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubQuotasResponseSchema,
  hubTurnDetailResponseSchema,
  ledgerPageResponseSchema,
  turnsPageResponseSchema,
} from "@star/protocol";

import { withIsolatedTestEnv } from "../support/test-harness.ts";

const INGEST_TOKEN = "tok_ingest_exec_evidence_19";
const READ_TOKEN = "tok_read_exec_evidence_19";

const pkgRequire = createRequire(import.meta.url);
const starPkg = pkgRequire("../../package.json") as {
  readonly version: string;
};

async function reserveEphemeralPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to reserve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startHubServer(options: {
  readonly dbPath: string;
  readonly port: number;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: String(options.port),
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  const stop = async (): Promise<void> => {
    if (server.exitCode !== null || server.signalCode !== null) {
      return;
    }
    const closed = new Promise<void>((resolve) => {
      server.once("close", () => resolve());
    });
    server.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (server.exitCode === null) {
        server.kill("SIGKILL");
      }
    }, 3000);
    await closed;
    clearTimeout(timer);
  };

  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Hub startup timeout. stderr=${stderrBuf}`));
      }, 15_000);
      if (server.stdout === null) {
        clearTimeout(timer);
        reject(new Error("Missing stdout on Hub child process"));
        return;
      }
      const rl = createInterface({ input: server.stdout });
      rl.on("line", (line) => {
        const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
        if (match?.[1] !== undefined) {
          clearTimeout(timer);
          rl.close();
          resolve(match[1]);
        }
      });
      server.once("exit", (code, signal) => {
        clearTimeout(timer);
        rl.close();
        reject(
          new Error(
            `Hub exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
      });
    });
    return { baseUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function waitFor<T>(
  label: string,
  check: () => Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await check();
      if (val !== undefined) {
        return val;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const detail =
    lastError instanceof Error
      ? lastError.message
      : lastError !== undefined
        ? JSON.stringify(lastError)
        : undefined;
  throw new Error(
    `Timed out waiting for ${label}${detail !== undefined ? `: ${detail}` : ""}`,
  );
}

void describe("Node daemon execution evidence archival and Hub restart readback", () => {
  void it(
    "records daemonVersion from package.json, keeps per-turn observations unbackfilled, deduplicates retried requests and multi-entry turns, and preserves quota history across node stop and Hub restart",
    { timeout: 60_000 },
    async (t) => {
      const hubDir = mkdtempSync(path.join(tmpdir(), "star-hub-ev19-"));
      const hubDbPath = path.join(hubDir, "hub-v3.sqlite");
      const hubPort = await reserveEphemeralPort();
      let hub = await startHubServer({ dbPath: hubDbPath, port: hubPort });

      try {
        await withIsolatedTestEnv(t, { installAgy: true }, async (envCtx) => {
          const nodeEnv = {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: hub.baseUrl,
            STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
          };

          envCtx.writeFakeConfig({
            harnessVersion: "1.5.30",
            authenticated: true,
            quotaWindows: [
              {
                scope: "unknown",
                windowKey: "opaque-window",
              },
            ],
            models: [
              {
                model: "ev-model",
                supportedEfforts: ["low", "high"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "turn-one-partial",
                observedTarget: {
                  model: "ev-turn-1",
                },
                usage: {
                  inputTokens: 11,
                },
                updates: [
                  {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc_ev_1",
                    title: "read_a",
                    kind: "read",
                    status: "completed",
                    rawInput: { a: 1 },
                    rawOutput: "ok-a",
                  },
                  {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc_ev_2",
                    title: "read_b",
                    kind: "read",
                    status: "completed",
                    rawInput: { b: 2 },
                    rawOutput: "ok-b",
                  },
                ],
                resultText: "reply-1",
              },
              {
                matchPrompt: "turn-two-full",
                observedTarget: {
                  provider: "acme",
                  model: "ev-turn-2",
                  effort: "high",
                },
                usage: {
                  inputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                },
                resultText: "reply-2",
              },
            ],
          });

          const sdk = createStarClient({
            cwd: envCtx.repoDir,
            env: nodeEnv,
          });

          await sdk.getQuota({ refresh: true, harness: "agy" });

          const inv1 = await sdk.invokeAndWait({
            harness: "agy",
            model: "ev-model",
            effort: "high",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-one-partial",
            requestId: "req_ev19_turn1",
          });
          assert.equal(inv1.turn.daemonVersion, starPkg.version);
          assert.equal(inv1.turn.effortSelection, "explicit");
          assert.equal(inv1.turn.observedTarget?.model, "ev-turn-1");
          assert.equal(inv1.turn.observedTarget?.provider, undefined);
          assert.equal(inv1.turn.observedTarget?.effort, "high");

          // Idempotent retry must return the original turn without creating a new turn or ledger.
          const replay1 = await sdk.invoke({
            harness: "agy",
            model: "ev-model",
            effort: "high",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-one-partial",
            requestId: "req_ev19_turn1",
          });
          assert.equal(replay1.reused, true);
          assert.equal(replay1.turn.turnId, inv1.turn.turnId);

          const inv2 = await sdk.sendTurnAndWait({
            sessionId: inv1.session.sessionId,
            prompt: "turn-two-full",
          });
          assert.equal(inv2.turn.daemonVersion, starPkg.version);
          assert.equal(inv2.turn.observedTarget?.provider, "acme");
          assert.equal(inv2.turn.observedTarget?.model, "ev-turn-2");
          assert.equal(inv2.turn.observedTarget?.effort, "high");

          // Second quota snapshot after turn 2.
          envCtx.writeFakeConfig({
            harnessVersion: "1.6.0",
            authenticated: true,
            quotaWindows: [
              {
                scope: "pool",
                pool: "gemini",
                windowKey: "5h",
                remainingPercent: 40,
              },
            ],
            models: [
              {
                model: "acme/ev-later-catalog",
                provider: "acme",
                supportedEfforts: ["low"],
                enabled: true,
              },
            ],
            turns: [],
          });
          await sdk.getQuota({ refresh: true, harness: "agy" });
          await sdk.listModels({ cwd: envCtx.repoDir, refresh: true });

          // Wait until both turns, ledgers, and quota snapshots reach Hub.
          await waitFor("Hub turns & quotas archived", async () => {
            const turnsRes = await fetch(
              `${hub.baseUrl}/api/v2/sessions/${inv1.session.sessionId}/turns`,
              { headers: { authorization: `Bearer ${READ_TOKEN}` } },
            );
            if (turnsRes.status !== 200) return undefined;
            const turns = turnsPageResponseSchema.parse(await turnsRes.json());
            if (
              turns.items.length < 2 ||
              turns.items.some((item) => item.status !== "completed")
            ) {
              return undefined;
            }
            const ldgRes = await fetch(
              `${hub.baseUrl}/api/v2/sessions/${inv1.session.sessionId}/ledger`,
              { headers: { authorization: `Bearer ${READ_TOKEN}` } },
            );
            if (ldgRes.status !== 200) return undefined;
            const ldg = ledgerPageResponseSchema.parse(await ldgRes.json());
            if (ldg.items.length < 2) {
              return undefined;
            }
            const qRes = await fetch(`${hub.baseUrl}/api/v2/quotas`, {
              headers: { authorization: `Bearer ${READ_TOKEN}` },
            });
            if (qRes.status !== 200) return undefined;
            const quotas = hubQuotasResponseSchema.parse(await qRes.json());
            if (
              !quotas.items.some((snap) =>
                snap.windows.some((w) => w.windowKey === "opaque-window"),
              ) ||
              !quotas.items.some((snap) =>
                snap.windows.some((w) => w.pool === "gemini"),
              )
            ) {
              return undefined;
            }
            return { turns, ldg, quotas };
          });

          // Close session and stop node daemon (node offline).
          await sdk.closeSession({ sessionId: inv1.session.sessionId });
          await waitFor("Hub session closed", async () => {
            const res = await fetch(
              `${hub.baseUrl}/api/v2/sessions/${inv1.session.sessionId}/turns`,
              { headers: { authorization: `Bearer ${READ_TOKEN}` } },
            );
            return res.status === 200 ? true : undefined;
          });
          await envCtx.stopDaemonGracefully();

          // Restart Hub while node stays offline.
          await hub.stop();
          hub = await startHubServer({ dbPath: hubDbPath, port: hubPort });

          const t1Res = await fetch(
            `${hub.baseUrl}/api/v2/turns/${inv1.turn.turnId}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          assert.equal(t1Res.status, 200);
          assert.equal(
            t1Res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
            HUB_ARCHIVE_PROTOCOL_VERSION,
          );
          const t1Detail = hubTurnDetailResponseSchema.parse(
            await t1Res.json(),
          );
          assert.equal(t1Detail.turn.daemonVersion, starPkg.version);
          assert.equal(t1Detail.turn.requestedTarget.effort, "high");
          assert.equal(t1Detail.turn.effortSelection, "explicit");
          assert.equal(t1Detail.turn.observedTarget?.model, "ev-turn-1");
          assert.equal(t1Detail.turn.observedTarget?.provider, undefined);
          assert.equal(t1Detail.turn.observedTarget?.effort, "high");

          const turnsRes = await fetch(
            `${hub.baseUrl}/api/v2/sessions/${inv1.session.sessionId}/turns`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          assert.equal(turnsRes.status, 200);
          const turnsPage = turnsPageResponseSchema.parse(
            await turnsRes.json(),
          );
          assert.equal(turnsPage.items.length, 2);
          assert.equal(turnsPage.items[0]?.daemonVersion, starPkg.version);
          assert.equal(turnsPage.items[1]?.daemonVersion, starPkg.version);
          assert.equal(turnsPage.items[0]?.observedTarget?.provider, undefined);
          assert.equal(turnsPage.items[1]?.observedTarget?.provider, "acme");

          const t1LedgerRes = await fetch(
            `${hub.baseUrl}/api/v2/turns/${inv1.turn.turnId}/ledger`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          assert.equal(t1LedgerRes.status, 200);
          const t1Ledger = ledgerPageResponseSchema.parse(
            await t1LedgerRes.json(),
          );
          assert.equal(t1Ledger.items.length, 1);
          assert.equal(t1Ledger.items[0]?.tokens?.inputTokens, 11);
          assert.equal(t1Ledger.items[0]?.tokens?.outputTokens, undefined);
          assert.equal(t1Ledger.items[0]?.cost, undefined);

          const t2LedgerRes = await fetch(
            `${hub.baseUrl}/api/v2/turns/${inv2.turn.turnId}/ledger`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          assert.equal(t2LedgerRes.status, 200);
          const t2Ledger = ledgerPageResponseSchema.parse(
            await t2LedgerRes.json(),
          );
          assert.equal(t2Ledger.items.length, 1);
          assert.equal(t2Ledger.items[0]?.tokens?.inputTokens, 0);
          assert.equal(t2Ledger.items[0]?.tokens?.outputTokens, 0);
          assert.equal(t2Ledger.items[0]?.cost, undefined);

          const quotasRes = await fetch(
            `${hub.baseUrl}/api/v2/quotas?harness=agy`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          assert.equal(quotasRes.status, 200);
          const quotasPage = hubQuotasResponseSchema.parse(
            await quotasRes.json(),
          );
          assert.ok(quotasPage.items.length >= 2);
          const unknownSnapshot = quotasPage.items.find((snap) =>
            snap.windows.some((w) => w.windowKey === "opaque-window"),
          );
          assert.ok(unknownSnapshot !== undefined);
          assert.equal(unknownSnapshot.windows[0]?.scope, "unknown");
          assert.equal(unknownSnapshot.windows[0]?.provider, undefined);
          assert.equal(unknownSnapshot.windows[0]?.pool, undefined);
          const poolSnapshot = quotasPage.items.find((snap) =>
            snap.windows.some((w) => w.pool === "gemini"),
          );
          assert.ok(poolSnapshot !== undefined);
          assert.equal(poolSnapshot.windows[0]?.scope, "pool");
          assert.equal(poolSnapshot.windows[0]?.pool, "gemini");
          assert.equal(poolSnapshot.windows[0]?.remainingPercent, 40);
        });
      } finally {
        await hub.stop();
        rmSync(hubDir, { recursive: true, force: true });
      }
    },
  );
});
