import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import {
  hubDiagnosticsSchema,
  hubModelsResponseSchema,
  hubNodeDetailResponseSchema,
  hubNodesResponseSchema,
  hubQuotasResponseSchema,
  hubTurnDetailResponseSchema,
  ledgerPageResponseSchema,
  turnsPageResponseSchema,
  type AgentSession,
  type DaemonDiagnostics,
  type QuotaSnapshot,
  type RawCatalog,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";
import { z } from "zod";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

const structuredDataSchema = z.object({
  schemaVersion: z.literal("3"),
  outputMode: z.literal("structured"),
  kind: z.literal("data"),
  data: z.unknown(),
});

function createRuntime(options: {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: process.cwd(),
    env: options.env ?? {},
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

function parseData<Schema extends z.ZodType>(
  stdout: string,
  schema: Schema,
): z.output<Schema> {
  const env = structuredDataSchema.parse(JSON.parse(stdout));
  return schema.parse(env.data);
}

async function postBatch(
  baseUrl: string,
  ingestToken: string,
  body: unknown,
): Promise<{ readonly status: number; readonly text: string }> {
  const res = await fetch(`${baseUrl}/api/v2/ingest/batch`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ingestToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, text: await res.text() };
}

void describe("star-hub execution evidence, quotas, ledger, and monotonic node health", () => {
  void it("queries quotas history with pagination, preserves execution/ledger fidelity across two turns, and keeps node telemetry monotonic", async () => {
    const hub = await startBuiltHubServer();
    const readEnv = {
      STAR_HUB_READ_URL: hub.baseUrl,
      STAR_HUB_READ_TOKEN: hub.readToken,
    };

    try {
      const nodeId = "node-ev-cli";
      const t0 = "2026-12-20T02:00:00.000Z";
      const t1 = "2026-12-20T02:01:00.000Z";
      const t2 = "2026-12-20T02:02:00.000Z";
      const t3 = "2026-12-20T02:03:00.000Z";
      const t4 = "2026-12-20T02:04:00.000Z";
      const t5 = "2026-12-20T02:05:00.000Z";

      const session: AgentSession = {
        sessionId: "ses_ev_cli",
        nodeId,
        lifecycle: "open",
        summaryStatus: "idle",
        executionTarget: {
          harness: "opencode",
          model: "vendor/requested-a",
          effort: "high",
        },
        effortSelection: "explicit",
        observedTarget: {
          harnessVersion: "2.5.0",
          provider: "provider-two",
          model: "vendor/observed-turn-2",
          effort: "medium",
          nativeSessionId: "nat_ev_cli",
        },
        workspace: {
          mode: "inherit",
          requestedCwd: "/tmp/ev",
          effectiveCwd: "/tmp/ev",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        nativeContextRecoverable: true,
        turnCount: 2,
        latestTurnId: "trn_ev_cli_2",
        latestTurnStatus: "completed",
        createdAt: t0,
        updatedAt: t3,
      };

      const turn1: Turn = {
        turnId: "trn_ev_cli_1",
        sessionId: session.sessionId,
        turnSeq: 1,
        status: "completed",
        daemonVersion: "0.2.0",
        replyDeliveryStatus: "delivered",
        requestedTarget: {
          harness: "opencode",
          model: "vendor/requested-a",
          effort: "high",
        },
        effortSelection: "explicit",
        observedTarget: {
          model: "vendor/observed-turn-1",
        },
        promptText: "turn 1 prompt",
        resultText: "turn 1 answer",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t1,
      };

      const turn2: Turn = {
        turnId: "trn_ev_cli_2",
        sessionId: session.sessionId,
        turnSeq: 2,
        status: "completed",
        daemonVersion: "0.2.1",
        replyDeliveryStatus: "delivered",
        requestedTarget: {
          harness: "opencode",
          model: "vendor/requested-a",
        },
        effortSelection: "harness_default",
        observedTarget: {
          harnessVersion: "2.5.0",
          provider: "provider-two",
          model: "vendor/observed-turn-2",
          effort: "medium",
          nativeSessionId: "nat_ev_cli",
        },
        promptText: "turn 2 prompt",
        resultText: "turn 2 answer",
        hasTranscriptGap: false,
        startedAt: t2,
        endedAt: t3,
      };

      const ledgerZero: UsageLedgerEntry = {
        ledgerId: "ldg_ev_zero",
        nodeId,
        sessionId: session.sessionId,
        turnId: turn1.turnId,
        harness: "opencode",
        observedAt: t1,
        tokens: { inputTokens: 12 },
        cost: {
          rawAmount: 0,
          currency: "USD",
          source: "harness_reported_actual",
        },
      };

      const ledgerMissingCost: UsageLedgerEntry = {
        ledgerId: "ldg_ev_missing",
        nodeId,
        sessionId: session.sessionId,
        turnId: turn2.turnId,
        harness: "opencode",
        harnessVersion: "2.5.0",
        provider: "provider-two",
        model: "vendor/observed-turn-2",
        observedAt: t3,
        tokens: { inputTokens: 20, outputTokens: 8 },
        usageIncomplete: true,
      };

      const snap1: QuotaSnapshot = {
        snapshotId: "qta_ev_1",
        nodeId,
        harness: "codex",
        observedAt: t1,
        windows: [{ scope: "unknown", windowKey: "mystery-window" }],
      };
      const snap2: QuotaSnapshot = {
        snapshotId: "qta_ev_2",
        nodeId,
        harness: "codex",
        observedAt: t2,
        rateLimitError: "limited",
        windows: [
          {
            scope: "pool",
            pool: "shared-pool",
            windowKey: "5h",
            usedPercent: 100,
            remainingPercent: 0,
            limited: true,
            resetsAt: t5,
          },
        ],
      };

      const newerCatalog: RawCatalog = {
        nodeId,
        observedAt: t4,
        harnesses: [
          {
            harness: "opencode",
            status: "ready",
            version: "2.6.0",
            observedAt: t4,
          },
        ],
        models: [
          {
            harness: "opencode",
            model: "vendor/catalog-new",
            provider: "provider-new",
            supportedEfforts: ["low"],
            enabled: true,
            observedAt: t4,
          },
        ],
      };
      const newerDiag: DaemonDiagnostics = {
        nodeId,
        pid: 4242,
        startedAt: t0,
        observedAt: t4,
        tracingEnabled: false,
        workerPool: {
          hits: 5,
          misses: 1,
          evictions: 0,
          managedProcesses: [],
        },
        phaseTimingsMs: {},
        storage: { dbBytes: 4096, blobBytes: 128, capacityBlocked: false },
        outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 6 },
        harnesses: [
          {
            harness: "opencode",
            status: "ready",
            version: "2.6.0",
            observedAt: t4,
          },
        ],
        transcriptGapsCount: 0,
      };

      const initialPost = await postBatch(
        hub.baseUrl,
        hub.ingestToken,
        buildTestBatch({
          nodeId,
          sentAt: t4,
          sessions: [{ session }],
          turns: [{ turn: turn1 }, { turn: turn2 }],
          usageLedger: [{ entry: ledgerZero }, { entry: ledgerMissingCost }],
          quotaSnapshots: [snap1, snap2],
          catalog: newerCatalog,
          diagnostics: newerDiag,
        }),
      );
      assert.equal(initialPost.status, 200, initialPost.text);

      // Re-send same ledger entry (idempotent) + stale catalog/diagnostics + newer heartbeat only.
      const staleCatalog: RawCatalog = {
        nodeId,
        observedAt: t1,
        harnesses: [
          {
            harness: "opencode",
            status: "not_found",
            observedAt: t1,
          },
        ],
        models: [
          {
            harness: "opencode",
            model: "vendor/catalog-stale",
            provider: "provider-stale",
            supportedEfforts: [],
            enabled: true,
            observedAt: t1,
          },
        ],
      };
      const staleDiag: DaemonDiagnostics = {
        ...newerDiag,
        observedAt: t1,
        storage: { dbBytes: 1, blobBytes: 0, capacityBlocked: true },
        harnesses: [
          {
            harness: "opencode",
            status: "auth_failed",
            observedAt: t1,
          },
        ],
      };
      const stalePost = await postBatch(
        hub.baseUrl,
        hub.ingestToken,
        buildTestBatch({
          nodeId,
          sentAt: t5,
          catalog: staleCatalog,
          diagnostics: staleDiag,
        }),
      );
      assert.equal(stalePost.status, 200, stalePost.text);

      // Pure heartbeat newer than t5 must not clear catalog or diagnostics.
      const hbOnlyPost = await postBatch(
        hub.baseUrl,
        hub.ingestToken,
        buildTestBatch({
          nodeId,
          sentAt: "2026-12-20T02:06:00.000Z",
        }),
      );
      assert.equal(hbOnlyPost.status, 200, hbOnlyPost.text);

      // Quotas CLI: structured pagination + text output.
      const quotasP1 = createRuntime({
        args: [
          "quotas",
          "--node",
          nodeId,
          "--harness",
          "codex",
          "--limit",
          "1",
        ],
        env: readEnv,
      });
      assert.equal(await runCli(quotasP1.runtime), 0, quotasP1.stderr());
      const q1 = parseData(quotasP1.stdout(), hubQuotasResponseSchema);
      assert.deepStrictEqual(
        q1.items.map((s) => s.snapshotId),
        ["qta_ev_1"],
      );
      assert.equal(q1.items[0]?.windows[0]?.scope, "unknown");
      assert.ok(q1.nextCursor !== undefined);

      const quotasText = createRuntime({
        args: [
          "quotas",
          "--node",
          nodeId,
          "--from",
          t1,
          "--to",
          t2,
          "--limit",
          "1",
          "--output",
          "text",
        ],
        env: readEnv,
      });
      assert.equal(await runCli(quotasText.runtime), 0, quotasText.stderr());
      assert.match(quotasText.stdout(), /advisory only/iu);
      assert.match(quotasText.stdout(), /node=node-ev-cli/u);
      assert.match(quotasText.stdout(), /scope=unknown/u);
      assert.match(quotasText.stdout(), /NextCursor: /u);

      const quotasP2 = createRuntime({
        args: [
          "quotas",
          "--node",
          nodeId,
          "--cursor",
          q1.nextCursor,
          "--limit",
          "1",
        ],
        env: readEnv,
      });
      assert.equal(await runCli(quotasP2.runtime), 0, quotasP2.stderr());
      const q2 = parseData(quotasP2.stdout(), hubQuotasResponseSchema);
      assert.deepStrictEqual(
        q2.items.map((s) => s.snapshotId),
        ["qta_ev_2"],
      );
      assert.equal(q2.nextCursor, undefined);

      // Turn & turns CLI show daemonVersion, requestedTarget, effortSelection, and no backfill.
      const turn1Run = createRuntime({
        args: ["turn", "trn_ev_cli_1"],
        env: readEnv,
      });
      assert.equal(await runCli(turn1Run.runtime), 0, turn1Run.stderr());
      const t1Detail = parseData(
        turn1Run.stdout(),
        hubTurnDetailResponseSchema,
      );
      assert.equal(t1Detail.turn.daemonVersion, "0.2.0");
      assert.deepStrictEqual(t1Detail.turn.observedTarget, {
        model: "vendor/observed-turn-1",
      });

      const turn1Text = createRuntime({
        args: ["turn", "trn_ev_cli_1", "--output", "text"],
        env: readEnv,
      });
      assert.equal(await runCli(turn1Text.runtime), 0, turn1Text.stderr());
      assert.match(turn1Text.stdout(), /DaemonVersion: 0\.2\.0/u);
      assert.match(
        turn1Text.stdout(),
        /RequestedTarget: opencode\/vendor\/requested-a effort=high \(explicit\)/u,
      );
      assert.match(
        turn1Text.stdout(),
        /ObservedTarget: provider=- model=vendor\/observed-turn-1 effort=- version=- nativeSession=-/u,
      );

      const turnsRun = createRuntime({
        args: ["turns", "ses_ev_cli"],
        env: readEnv,
      });
      assert.equal(await runCli(turnsRun.runtime), 0, turnsRun.stderr());
      const turnsPage = parseData(turnsRun.stdout(), turnsPageResponseSchema);
      assert.equal(turnsPage.items[0]?.daemonVersion, "0.2.0");
      assert.equal(turnsPage.items[1]?.daemonVersion, "0.2.1");

      const turnsText = createRuntime({
        args: ["turns", "ses_ev_cli", "--output", "text"],
        env: readEnv,
      });
      assert.equal(await runCli(turnsText.runtime), 0, turnsText.stderr());
      assert.match(turnsText.stdout(), /daemonVersion=0\.2\.0/u);
      assert.match(turnsText.stdout(), /daemonVersion=0\.2\.1/u);

      // Ledger distinguishes cost=0 vs missing cost and has no duplicates.
      const ledgerRun = createRuntime({
        args: ["ledger", "ses_ev_cli"],
        env: readEnv,
      });
      assert.equal(await runCli(ledgerRun.runtime), 0, ledgerRun.stderr());
      const ledgerPage = parseData(
        ledgerRun.stdout(),
        ledgerPageResponseSchema,
      );
      assert.equal(ledgerPage.items.length, 2);
      assert.equal(ledgerPage.items[0]?.cost?.rawAmount, 0);
      assert.equal(ledgerPage.items[0]?.tokens?.outputTokens, undefined);
      assert.equal(ledgerPage.items[1]?.cost, undefined);
      assert.equal(ledgerPage.items[1]?.usageIncomplete, true);

      // Nodes / node / models / diagnostics keep newer snapshots and updated heartbeat.
      const nodesRun = createRuntime({
        args: ["nodes", "--node", nodeId],
        env: readEnv,
      });
      assert.equal(await runCli(nodesRun.runtime), 0, nodesRun.stderr());
      const nodesPage = parseData(nodesRun.stdout(), hubNodesResponseSchema);
      assert.equal(
        nodesPage.items[0]?.lastHeartbeatAt,
        "2026-12-20T02:06:00.000Z",
      );
      assert.equal(nodesPage.items[0]?.catalogObservedAt, t4);
      assert.equal(nodesPage.items[0]?.diagnosticsObservedAt, t4);
      assert.equal(nodesPage.items[0]?.capacityBlocked, false);

      const nodeRun = createRuntime({ args: ["node", nodeId], env: readEnv });
      assert.equal(await runCli(nodeRun.runtime), 0, nodeRun.stderr());
      const nodeDetail = parseData(
        nodeRun.stdout(),
        hubNodeDetailResponseSchema,
      );
      assert.equal(nodeDetail.catalog?.models[0]?.model, "vendor/catalog-new");
      assert.equal(nodeDetail.diagnostics?.storage.dbBytes, 4096);

      const modelsRun = createRuntime({
        args: ["models", "--node", nodeId],
        env: readEnv,
      });
      assert.equal(await runCli(modelsRun.runtime), 0, modelsRun.stderr());
      const modelsPage = parseData(modelsRun.stdout(), hubModelsResponseSchema);
      assert.deepStrictEqual(
        modelsPage.items.map((m) => m.model),
        ["vendor/catalog-new"],
      );

      const diagRun = createRuntime({ args: ["diagnostics"], env: readEnv });
      assert.equal(await runCli(diagRun.runtime), 0, diagRun.stderr());
      const diag = parseData(diagRun.stdout(), hubDiagnosticsSchema);
      assert.equal(diag.nodes[0]?.diagnosticsObservedAt, t4);
      assert.equal(diag.nodes[0]?.diagnostics?.storage.capacityBlocked, false);

      // Inverted time window is rejected cleanly without claiming empty success.
      const badRange = createRuntime({
        args: ["quotas", "--from", t4, "--to", t1],
        env: readEnv,
      });
      assert.equal(await runCli(badRange.runtime), 1);
      assert.match(badRange.stderr(), /BAD_REQUEST/u);

      // Empty matching quota window succeeds with exit 0.
      const emptyQuotas = createRuntime({
        args: [
          "quotas",
          "--from",
          "2026-12-21T00:00:00.000Z",
          "--to",
          "2026-12-21T01:00:00.000Z",
        ],
        env: readEnv,
      });
      assert.equal(await runCli(emptyQuotas.runtime), 0, emptyQuotas.stderr());
      assert.deepStrictEqual(
        parseData(emptyQuotas.stdout(), hubQuotasResponseSchema).items,
        [],
      );
    } finally {
      await hub.stop();
    }
  });
});
