import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import { ledgerPageResponseSchema } from "@star/protocol";
import { hc } from "hono/client";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

async function startBuiltHubServer(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Hub startup timeout: ${stderrBuf}`));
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
      reject(
        new Error(
          `Hub exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
        ),
      );
    });
  });
  return {
    baseUrl,
    async stop() {
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (server.exitCode === null && server.signalCode === null) {
              server.kill("SIGKILL");
            }
            resolve();
          }, 5000);
          server.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

void describe("Local usage ledger pagination, turn scoping, fidelity, and Hub parity", () => {
  void it(
    "queries session and turn ledgers via CLI and SDK without multiplying by transcript entries, returns empty for no-usage turns, and enforces limit/cursor/STAR_MANAGED contracts",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installAgy: true }, async (envCtx) => {
        const updatesWithManyTools: Record<string, unknown>[] = [];
        for (let i = 1; i <= 6; i += 1) {
          const tcId = `tc_no_mult_${String(i)}`;
          updatesWithManyTools.push(
            {
              sessionUpdate: "tool_call",
              toolCallId: tcId,
              title: `tool_${String(i)}`,
              kind: "read",
              status: "in_progress",
              rawInput: { i },
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: tcId,
              title: `tool_${String(i)}`,
              kind: "read",
              status: "completed",
              rawOutput: `ok_${String(i)}`,
            },
          );
        }

        envCtx.writeFakeConfig({
          harnessVersion: "1.5.30",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "5h",
              remainingPercent: 85,
            },
          ],
          models: [
            {
              model: "acme/ledger-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "turn-1-zero-with-tools",
              updates: updatesWithManyTools,
              resultText: "done 1",
              usage: {
                inputTokens: 0,
                outputTokens: 0,
                cachedReadTokens: 0,
                cachedWriteTokens: 0,
                thoughtTokens: 0,
                totalTokens: 0,
              },
              resultMeta: {
                "minimax-code/turn": { usageIncomplete: false },
              },
            },
            {
              matchPrompt: "turn-2-no-usage",
              resultText: "done 2 without usage",
            },
            {
              matchPrompt: "turn-3-sparse-partial",
              resultText: "done 3 sparse",
              usage: {
                inputTokens: 21,
                cachedReadTokens: 7,
                thoughtTokens: 4,
              },
            },
          ],
        });

        const sdk = createStarClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Refresh quota so turn 1 links a real QuotaSnapshot.
        await sdk.getQuota({ refresh: true, harness: "agy" });

        const emptyCreated = await sdk.createSession({
          harness: "agy",
          model: "acme/ledger-model",
          workspace: "inherit",
        });
        const emptySid = emptyCreated.session.sessionId;

        const inv1 = await sdk.invokeAndWait({
          harness: "agy",
          model: "acme/ledger-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "turn-1-zero-with-tools",
        });
        const sid = inv1.session.sessionId;
        const turn1Id = inv1.turn.turnId;

        const inv2 = await sdk.sendTurnAndWait({
          sessionId: sid,
          prompt: "turn-2-no-usage",
        });
        const turn2Id = inv2.turn.turnId;

        const inv3 = await sdk.sendTurnAndWait({
          sessionId: sid,
          prompt: "turn-3-sparse-partial",
        });
        const turn3Id = inv3.turn.turnId;

        // 1. Turn 1 had 6 tool calls + 12+ transcript entries, yet produces exactly 1 usage ledger entry.
        const turn1LedgerSdk = await sdk.listLedger({ id: turn1Id });
        const turn1LedgerExplicit = await sdk.listLedger({ turnId: turn1Id });
        assert.deepStrictEqual(turn1LedgerSdk, turn1LedgerExplicit);
        assert.equal(turn1LedgerSdk.sessionId, sid);
        assert.equal(turn1LedgerSdk.turnId, turn1Id);
        assert.equal(turn1LedgerSdk.items.length, 1);
        assert.deepStrictEqual(turn1LedgerSdk.items[0]?.tokens, {
          inputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 0,
          reasoningOutputTokens: 0,
          totalTokens: 0,
        });
        assert.equal(turn1LedgerSdk.items[0]?.usageIncomplete, undefined);
        assert.equal(turn1LedgerSdk.items[0]?.cost, undefined);
        assert.equal(turn1LedgerSdk.quotaSnapshots.length, 1);

        const turn1Cli = await runSourceCliCommand({
          args: ["ledger", turn1Id],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turn1Cli.exitCode, 0, turn1Cli.stderr);
        assert.deepStrictEqual(
          ledgerPageResponseSchema.parse(JSON.parse(turn1Cli.stdout).data),
          turn1LedgerSdk,
        );

        // 2. Turn 2 had no usage reported -> known empty turn returns items: [], quotaSnapshots: [], no nextCursor.
        const turn2Cli = await runSourceCliCommand({
          args: ["ledger", turn2Id],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turn2Cli.exitCode, 0, turn2Cli.stderr);
        const turn2Data = ledgerPageResponseSchema.parse(
          JSON.parse(turn2Cli.stdout).data,
        );
        assert.equal(turn2Data.sessionId, sid);
        assert.equal(turn2Data.turnId, turn2Id);
        assert.deepStrictEqual(turn2Data.items, []);
        assert.deepStrictEqual(turn2Data.quotaSnapshots, []);
        assert.equal(turn2Data.nextCursor, undefined);

        // 3. Empty created session also returns empty list without error.
        const emptySesData = await sdk.listLedger({ sessionId: emptySid });
        assert.equal(emptySesData.sessionId, emptySid);
        assert.equal(emptySesData.turnId, undefined);
        assert.deepStrictEqual(emptySesData.items, []);
        assert.deepStrictEqual(emptySesData.quotaSnapshots, []);

        // 4. Turn 3 preserves partial tokens (cached & reasoning present, output missing -> undefined) & usageIncomplete=true.
        const turn3Data = await sdk.listLedger({ id: turn3Id });
        assert.equal(turn3Data.items.length, 1);
        assert.equal(turn3Data.items[0]?.tokens?.inputTokens, 21);
        assert.equal(turn3Data.items[0]?.tokens?.cachedInputTokens, 7);
        assert.equal(turn3Data.items[0]?.tokens?.reasoningOutputTokens, 4);
        assert.equal(turn3Data.items[0]?.tokens?.outputTokens, undefined);
        assert.equal(turn3Data.items[0]?.usageIncomplete, true);

        // 5. Session ledger returns turn1 + turn3 entries in order, deduplicates shared QuotaSnapshot.
        const sessionSdk = await sdk.listLedger({ id: sid });
        assert.equal(sessionSdk.turnId, undefined);
        assert.equal(sessionSdk.items.length, 2);
        assert.equal(sessionSdk.items[0]?.turnId, turn1Id);
        assert.equal(sessionSdk.items[1]?.turnId, turn3Id);
        assert.equal(sessionSdk.quotaSnapshots.length, 1);

        // 6. Text output distinguishes real 0 from missing ("unknown").
        const turn1Text = await runSourceCliCommand({
          args: ["ledger", turn1Id, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turn1Text.exitCode, 0, turn1Text.stderr);
        assert.ok(turn1Text.stdout.includes(`turn=${turn1Id}`));
        assert.ok(
          turn1Text.stdout.includes(
            "in=0 cached=0 cacheWrite=0 out=0 reasoning=0 total=0",
          ),
        );
        assert.ok(turn1Text.stdout.includes("incomplete=unknown"));
        assert.ok(turn1Text.stdout.includes("cost=unknown"));

        const turn3Text = await runSourceCliCommand({
          args: ["ledger", turn3Id, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(turn3Text.exitCode, 0, turn3Text.stderr);
        assert.ok(turn3Text.stdout.includes("in=21"));
        assert.ok(turn3Text.stdout.includes("cached=7"));
        assert.ok(turn3Text.stdout.includes("reasoning=4"));
        assert.ok(turn3Text.stdout.includes("out=unknown"));
        assert.ok(turn3Text.stdout.includes("total=unknown"));
        assert.ok(turn3Text.stdout.includes("incomplete=true"));

        // 7. Usage/limit validation & unknown target / STAR_MANAGED contracts.
        for (const badLimit of ["0", "-1", "abc"]) {
          const badCli = await runSourceCliCommand({
            args: ["ledger", sid, "--limit", badLimit],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(badCli.exitCode, 2, `Expected exit 2 for ${badLimit}`);
        }
        const overLimitCli = await runSourceCliCommand({
          args: ["ledger", sid, "--limit", "1001"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(overLimitCli.exitCode, 1);
        assert.equal(JSON.parse(overLimitCli.stderr).variant, "requestFailed");

        await assert.rejects(
          () => sdk.listLedger({ id: sid, limit: 0 }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );
        await assert.rejects(
          () => sdk.listLedger({ id: sid, limit: 1001 }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );

        await assert.rejects(
          () => sdk.listLedger({ id: sid, sessionId: sid }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "CONFLICTING_OPTIONS",
        );
        await assert.rejects(
          () => sdk.listLedger({}),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );

        const missingSesCli = await runSourceCliCommand({
          args: ["ledger", "ses_missing_xyz", "--cursor", "invalid_cursor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingSesCli.exitCode, 1);
        assert.equal(JSON.parse(missingSesCli.stderr).variant, "notFound");

        const missingTurnCli = await runSourceCliCommand({
          args: ["ledger", "trn_missing_xyz", "--cursor", "invalid_cursor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingTurnCli.exitCode, 1);
        assert.equal(JSON.parse(missingTurnCli.stderr).variant, "notFound");

        const managedCli = await runSourceCliCommand({
          args: ["ledger", sid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: { ...envCtx.env, STAR_MANAGED: "1" },
        });
        assert.equal(managedCli.exitCode, 1);
        assert.equal(managedCli.stdout, "");
        const managedBody = JSON.parse(managedCli.stderr);
        assert.equal(managedBody.outputMode, "structured");
        assert.equal(managedBody.variant, "managedForbidden");

        // Closing the session & evicting workers keeps all ledger records readable.
        await sdk.closeSession({ sessionId: sid });
        await sdk.closeSession({ sessionId: emptySid });
        await sdk.gc({ idleMs: 0 });
        const closedTurn1 = await sdk.listLedger({ id: turn1Id });
        assert.equal(closedTurn1.items.length, 1);
      });
    },
  );

  void it(
    "backfills legacy observed_at_ms, paginates >50 multi-step/multi-currency/zero-vs-missing entries locally, and matches Hub after source node stops",
    { timeout: 60_000 },
    async (t) => {
      // 1. Legacy SQLite migration test without observed_at_ms column.
      const legacyDir = mkdtempSync(path.join(tmpdir(), "star-legacy-ledger-"));
      try {
        const legacyDbPath = path.join(legacyDir, "star.sqlite");
        const legacyDb = new DatabaseSync(legacyDbPath);
        legacyDb.exec(`
          CREATE TABLE sessions (
            session_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            lifecycle TEXT NOT NULL,
            harness TEXT NOT NULL,
            model TEXT NOT NULL,
            effort TEXT,
            effort_selection TEXT NOT NULL,
            observed_harness_version TEXT,
            observed_provider TEXT,
            observed_model TEXT,
            observed_effort TEXT,
            observed_native_session_id TEXT,
            workspace_mode TEXT NOT NULL,
            requested_cwd TEXT NOT NULL,
            effective_cwd TEXT NOT NULL,
            repo_root TEXT,
            repo_relative_cwd TEXT,
            worktree_path TEXT,
            base_commit TEXT,
            head_commit TEXT,
            dirty_tracked INTEGER,
            dirty_untracked INTEGER,
            keep_worktree INTEGER NOT NULL,
            worktree_retained INTEGER NOT NULL,
            preserved_git_ref TEXT,
            archive_mode TEXT NOT NULL,
            archive_hub_url TEXT,
            native_context_recoverable INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE usage_ledger (
            ledger_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            session_id TEXT NOT NULL REFERENCES sessions(session_id),
            turn_id TEXT NOT NULL,
            harness TEXT NOT NULL,
            harness_version TEXT,
            provider TEXT,
            model TEXT,
            native_step_id TEXT,
            observed_at TEXT NOT NULL,
            tokens_json TEXT,
            usage_incomplete INTEGER,
            cost_json TEXT,
            quota_snapshot_id TEXT,
            native_usage_json TEXT
          ) STRICT;
        `);
        legacyDb
          .prepare(
            `INSERT INTO sessions (
              session_id, node_id, lifecycle, harness, model, effort_selection,
              workspace_mode, requested_cwd, effective_cwd, keep_worktree, worktree_retained,
              archive_mode, native_context_recoverable, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "ses_legacy",
            "node-legacy",
            "open",
            "opencode",
            "m",
            "harness_default",
            "inherit",
            "/tmp",
            "/tmp",
            0,
            0,
            "local_only",
            1,
            "2026-12-16T00:00:00.000Z",
            "2026-12-16T00:00:00.000Z",
          );
        legacyDb
          .prepare(
            `INSERT INTO usage_ledger (
              ledger_id, node_id, session_id, turn_id, harness, observed_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "ldg_late_utc",
            "node-legacy",
            "ses_legacy",
            "trn_legacy_1",
            "opencode",
            "2026-12-16T01:00:05.000Z",
          );
        legacyDb
          .prepare(
            `INSERT INTO usage_ledger (
              ledger_id, node_id, session_id, turn_id, harness, observed_at
            ) VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            "ldg_early_offset",
            "node-legacy",
            "ses_legacy",
            "trn_legacy_1",
            "opencode",
            "2026-12-16T09:00:01.000+08:00",
          );
        legacyDb.close();

        const storage = new StarStorage({
          dbPath: legacyDbPath,
          stateDir: legacyDir,
          nodeId: "node-legacy",
        });
        try {
          const legacyPage = storage.listUsageLedgerPage({
            scope: "session",
            sessionId: "ses_legacy",
          });
          assert.equal(legacyPage.ok, true);
          if (!legacyPage.ok) return;
          assert.deepStrictEqual(
            legacyPage.page.items.map((item) => item.ledgerId),
            ["ldg_early_offset", "ldg_late_utc"],
          );
        } finally {
          storage.close();
        }
      } finally {
        rmSync(legacyDir, { recursive: true, force: true });
      }

      // 2. Full >50 dataset synced to a real Hub, checking local pages/text/errors and Hub parity after node stop.
      const hubDir = mkdtempSync(path.join(tmpdir(), "star-ledger-hub-"));
      const ingestToken = "ledger-ingest-token";
      const readToken = "ledger-read-token";
      const hub = await startBuiltHubServer({
        dbPath: path.join(hubDir, "hub.sqlite"),
        ingestToken,
        readToken,
      });

      try {
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              STAR_HUB_INGEST_URL: hub.baseUrl,
              STAR_HUB_INGEST_TOKEN: ingestToken,
            },
          },
          async (envCtx) => {
            const sdk = createStarClient({
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            const startedDaemon = await sdk.startDaemon();
            const nodeId = startedDaemon.nodeId;
            assert.ok(nodeId !== undefined);
            await envCtx.stopDaemonGracefully();

            // Pre-seed a rich multi-turn (>50 steps) session into local StarStorage before restarting daemon,
            // so outbox syncs every fact to the real Hub and both CLI and Hub query identical data.
            const storage = new StarStorage({
              dbPath: path.join(envCtx.stateDir, "star.sqlite"),
              stateDir: envCtx.stateDir,
              nodeId,
            });

            const baseMs = Date.parse("2026-12-16T02:00:00.000Z");
            const ses = storage.acceptCreate({
              sessionId: "ses_rich_55",
              requestHash: "req_rich_55",
              requestedTarget: { harness: "opencode", model: "minimax/m2" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(ses.kind, "accepted");

            const otherSes = storage.acceptCreate({
              sessionId: "ses_other_scope",
              requestHash: "req_other_scope",
              requestedTarget: { harness: "opencode", model: "minimax/m2" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(otherSes.kind, "accepted");

            const sendTurn = (
              sessionId: string,
              requestHash: string,
              prompt: string,
            ): string => {
              const accepted = storage.acceptSend({
                sessionId,
                requestHash,
                prompt,
              });
              assert.equal(accepted.kind, "accepted");
              if (accepted.kind !== "accepted") {
                throw new Error("Expected accepted send");
              }
              const settled = storage.settleTurn({
                turnId: accepted.turn.turnId,
                status: "completed",
                observedTarget: { nativeSessionId: `native_${sessionId}` },
                resultText: `ok:${prompt}`,
                nativeContextRecoverable: true,
              });
              return settled.turn.turnId;
            };

            const turn1Id = sendTurn(
              "ses_rich_55",
              "r_t1",
              "turn 1 (52 steps)",
            );
            const turn2EmptyId = sendTurn(
              "ses_rich_55",
              "r_t2",
              "turn 2 (no usage)",
            );
            const turn3Id = sendTurn("ses_rich_55", "r_t3", "turn 3 (3 steps)");
            sendTurn("ses_other_scope", "r_other", "other session turn");

            // Verify prefix-hint fallback from /turns/:id -> /sessions/:id when a session ID starts with `trn_`.
            const trnPrefixedSes = storage.acceptCreate({
              sessionId: "trn_custom_session",
              requestHash: "req_trn_prefixed_ses",
              requestedTarget: { harness: "opencode", model: "minimax/m2" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              archiveMode: "hub",
              archiveHubUrl: hub.baseUrl,
            });
            assert.equal(trnPrefixedSes.kind, "accepted");
            const trnPrefixedTurnId = sendTurn(
              "trn_custom_session",
              "r_trn_prefixed",
              "prefixed session turn",
            );
            storage.appendUsageLedger({
              sessionId: "trn_custom_session",
              turnId: trnPrefixedTurnId,
              harness: "opencode",
              observedAt: new Date(baseMs + 500).toISOString(),
              tokens: { inputTokens: 7 },
            });

            const snap1 = storage.saveQuotaSnapshot(
              {
                harness: "opencode",
                observedAt: new Date(baseMs).toISOString(),
                windows: [
                  {
                    scope: "provider",
                    provider: "minimax",
                    windowKey: "5h",
                    usedPercent: 10,
                    remainingPercent: 90,
                  },
                ],
              },
              { targetHubUrl: hub.baseUrl, originScope: "node_probe" },
            );
            const snap2 = storage.saveQuotaSnapshot(
              {
                harness: "opencode",
                observedAt: new Date(baseMs + 100_000).toISOString(),
                windows: [
                  {
                    scope: "account",
                    windowKey: "daily",
                    usedPercent: 25,
                    remainingPercent: 75,
                  },
                ],
              },
              { targetHubUrl: hub.baseUrl, originScope: "node_probe" },
            );

            for (let i = 1; i <= 55; i += 1) {
              const turnId = i <= 52 ? turn1Id : turn3Id;
              const tsMs = baseMs + i * 1000;
              const observedAt =
                i % 2 === 0
                  ? new Date(tsMs + 8 * 3600 * 1000)
                      .toISOString()
                      .replace("Z", "+08:00")
                  : new Date(tsMs).toISOString();

              if (i === 1) {
                storage.appendUsageLedger({
                  sessionId: "ses_rich_55",
                  turnId,
                  harness: "opencode",
                  harnessVersion: "2.4.5",
                  provider: "minimax",
                  model: "minimax/m2",
                  nativeStepId: `step_${String(i)}`,
                  observedAt,
                  tokens: {
                    inputTokens: 0,
                    cachedInputTokens: 0,
                    cacheWriteInputTokens: 0,
                    outputTokens: 0,
                    reasoningOutputTokens: 0,
                    totalTokens: 0,
                  },
                  usageIncomplete: false,
                  cost: {
                    rawAmount: 0,
                    currency: "USD",
                    source: "harness_reported_actual",
                  },
                  quotaSnapshotId: snap1.snapshotId,
                  nativeUsage: { zeroSample: true },
                });
              } else if (i === 2) {
                storage.appendUsageLedger({
                  sessionId: "ses_rich_55",
                  turnId,
                  harness: "opencode",
                  harnessVersion: "2.4.5",
                  provider: "minimax",
                  model: "minimax/m2",
                  nativeStepId: `step_${String(i)}`,
                  observedAt,
                  tokens: {
                    inputTokens: 40,
                    cachedInputTokens: 12,
                    reasoningOutputTokens: 5,
                  },
                  usageIncomplete: true,
                  cost: {
                    rawAmount: 0.015,
                    currency: "EUR",
                    source: "harness_reported_estimate",
                  },
                  quotaSnapshotId: snap1.snapshotId,
                });
              } else if (i === 53) {
                storage.appendUsageLedger({
                  sessionId: "ses_rich_55",
                  turnId,
                  harness: "opencode",
                  harnessVersion: "2.4.5",
                  nativeStepId: `step_${String(i)}`,
                  observedAt,
                  cost: {
                    rawAmount: 0.002,
                    currency: "USD",
                    source: "harness_reported_unknown",
                  },
                  quotaSnapshotId: snap2.snapshotId,
                });
              } else {
                storage.appendUsageLedger({
                  sessionId: "ses_rich_55",
                  turnId,
                  harness: "opencode",
                  harnessVersion: "2.4.5",
                  provider: "minimax",
                  model: "minimax/m2",
                  nativeStepId: `step_${String(i)}`,
                  observedAt,
                  tokens: {
                    inputTokens: i * 10,
                    outputTokens: i * 5,
                  },
                });
              }
            }
            storage.close();

            // Auto-start daemon & check default limit=50 pagination.
            const cliSesP1 = await runSourceCliCommand({
              args: ["ledger", "ses_rich_55"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(cliSesP1.exitCode, 0, cliSesP1.stderr);
            const localSesP1 = ledgerPageResponseSchema.parse(
              JSON.parse(cliSesP1.stdout).data,
            );
            assert.equal(localSesP1.items.length, 50);
            assert.ok(localSesP1.nextCursor !== undefined);
            assert.deepStrictEqual(
              localSesP1.quotaSnapshots.map((q) => q.snapshotId),
              [snap1.snapshotId],
            );

            // Text output on page 1 prints NextCursor, real 0 vs unknown, currency & cost source, QuotaSnapshot.
            const cliSesP1Text = await runSourceCliCommand({
              args: ["ledger", "ses_rich_55", "--output", "text"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(cliSesP1Text.exitCode, 0, cliSesP1Text.stderr);
            assert.ok(
              cliSesP1Text.stdout.includes(
                "cost=0 USD (harness_reported_actual)",
              ),
            );
            assert.ok(
              cliSesP1Text.stdout.includes(
                "0.015 EUR (harness_reported_estimate)",
              ),
            );
            assert.ok(
              cliSesP1Text.stdout.includes(`QuotaSnapshot ${snap1.snapshotId}`),
            );
            assert.ok(
              cliSesP1Text.stdout.includes(
                `NextCursor: ${localSesP1.nextCursor}`,
              ),
            );

            // Page 2 has 5 items, snap2 only, and entry #53 has missing tokens (`tokens=unknown`).
            const cliSesP2 = await runSourceCliCommand({
              args: [
                "ledger",
                "ses_rich_55",
                "--cursor",
                localSesP1.nextCursor,
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(cliSesP2.exitCode, 0, cliSesP2.stderr);
            const localSesP2 = ledgerPageResponseSchema.parse(
              JSON.parse(cliSesP2.stdout).data,
            );
            assert.equal(localSesP2.items.length, 5);
            assert.equal(localSesP2.nextCursor, undefined);
            assert.deepStrictEqual(
              localSesP2.quotaSnapshots.map((q) => q.snapshotId),
              [snap2.snapshotId],
            );

            const cliSesP2Text = await runSourceCliCommand({
              args: [
                "ledger",
                "ses_rich_55",
                "--cursor",
                localSesP1.nextCursor,
                "--output",
                "text",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(cliSesP2Text.exitCode, 0);
            assert.ok(cliSesP2Text.stdout.includes("tokens=unknown"));
            assert.ok(
              cliSesP2Text.stdout.includes(
                "0.002 USD (harness_reported_unknown)",
              ),
            );
            assert.equal(cliSesP2Text.stdout.includes("NextCursor:"), false);

            // Turn-scoped pagination & empty turn 2.
            const localTurn1P1 = await sdk.listLedger({ id: turn1Id });
            assert.equal(localTurn1P1.turnId, turn1Id);
            assert.equal(localTurn1P1.items.length, 50);
            assert.ok(localTurn1P1.nextCursor !== undefined);

            const localTurn1P2 = await sdk.listLedger({
              id: turn1Id,
              cursor: localTurn1P1.nextCursor,
            });
            assert.equal(localTurn1P2.items.length, 2);
            assert.deepStrictEqual(localTurn1P2.quotaSnapshots, []);
            assert.equal(localTurn1P2.nextCursor, undefined);

            const localTurn2Empty = await sdk.listLedger({ id: turn2EmptyId });
            assert.equal(localTurn2Empty.turnId, turn2EmptyId);
            assert.deepStrictEqual(localTurn2Empty.items, []);
            assert.deepStrictEqual(localTurn2Empty.quotaSnapshots, []);
            assert.equal(localTurn2Empty.nextCursor, undefined);

            const localTurn3Custom = await sdk.listLedger({
              id: turn3Id,
              limit: 2,
            });
            assert.equal(localTurn3Custom.items.length, 2);
            assert.ok(localTurn3Custom.nextCursor !== undefined);

            const trnPrefixFallback = await sdk.listLedger({
              id: "trn_custom_session",
            });
            assert.equal(trnPrefixFallback.sessionId, "trn_custom_session");
            assert.equal(trnPrefixFallback.turnId, undefined);
            assert.equal(trnPrefixFallback.items[0]?.tokens?.inputTokens, 7);

            // Cross-scope & invalid cursor checks.
            const nonCanonical = `${localSesP1.nextCursor}=`;
            for (const [badTarget, badCursor] of [
              ["ses_rich_55", "not-valid-cursor"],
              ["ses_rich_55", nonCanonical],
              ["ses_other_scope", localSesP1.nextCursor],
              [turn1Id, localSesP1.nextCursor],
              [turn3Id, localTurn1P1.nextCursor],
              ["ses_rich_55", localTurn1P1.nextCursor],
            ] as const) {
              await assert.rejects(
                () => sdk.listLedger({ id: badTarget, cursor: badCursor }),
                (err: unknown) =>
                  isStarClientError(err) &&
                  err.category === "invalid_argument" &&
                  err.code === "INVALID_CURSOR",
              );
            }

            // Wait for Hub archive sync confirmation, then stop daemon & check Hub parity!
            const deadline = Date.now() + 20_000;
            let confirmed = false;
            while (Date.now() < deadline) {
              const st = await sdk.getSessionStatus({
                sessionId: "ses_rich_55",
              });
              if (st.archiveSync?.state === "confirmed") {
                confirmed = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 100));
            }
            assert.equal(confirmed, true, "Expected Hub archive confirmation");

            await envCtx.stopDaemonGracefully();
            assert.equal(existsSync(envCtx.socketPath), false);

            const hubRpc = hc<HubApi>(hub.baseUrl);
            const headers = { authorization: `Bearer ${readToken}` };

            const hubSesP1 = ledgerPageResponseSchema.parse(
              await (
                await hubRpc.api.v1.sessions[":sessionId"].ledger.$get(
                  { param: { sessionId: "ses_rich_55" }, query: {} },
                  { headers },
                )
              ).json(),
            );
            assert.deepStrictEqual(hubSesP1.items, localSesP1.items);
            assert.deepStrictEqual(
              hubSesP1.quotaSnapshots,
              localSesP1.quotaSnapshots,
            );
            assert.ok(hubSesP1.nextCursor !== undefined);

            const hubSesP2 = ledgerPageResponseSchema.parse(
              await (
                await hubRpc.api.v1.sessions[":sessionId"].ledger.$get(
                  {
                    param: { sessionId: "ses_rich_55" },
                    query: { cursor: hubSesP1.nextCursor },
                  },
                  { headers },
                )
              ).json(),
            );
            assert.deepStrictEqual(hubSesP2.items, localSesP2.items);
            assert.deepStrictEqual(
              hubSesP2.quotaSnapshots,
              localSesP2.quotaSnapshots,
            );
            assert.equal(hubSesP2.nextCursor, undefined);

            const hubTurn1P1 = ledgerPageResponseSchema.parse(
              await (
                await hubRpc.api.v1.turns[":turnId"].ledger.$get(
                  { param: { turnId: turn1Id }, query: {} },
                  { headers },
                )
              ).json(),
            );
            assert.deepStrictEqual(hubTurn1P1.items, localTurn1P1.items);
            assert.deepStrictEqual(
              hubTurn1P1.quotaSnapshots,
              localTurn1P1.quotaSnapshots,
            );

            const hubTurn2Empty = ledgerPageResponseSchema.parse(
              await (
                await hubRpc.api.v1.turns[":turnId"].ledger.$get(
                  { param: { turnId: turn2EmptyId }, query: {} },
                  { headers },
                )
              ).json(),
            );
            assert.deepStrictEqual(hubTurn2Empty, localTurn2Empty);
          },
        );
      } finally {
        await hub.stop();
        rmSync(hubDir, { recursive: true, force: true });
      }
    },
  );
});
