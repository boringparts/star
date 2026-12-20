import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  canonicalSha256,
  ledgerPageResponseSchema,
  type AgentSession,
  type HubIngestBatchRequest,
  type QuotaSnapshot,
  type TranscriptRecord,
  type Turn,
  type UsageLedgerEntry,
} from "@star/protocol";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
} from "../support/hub-test-harness.ts";

const TEST_IDENTITY = cliCommandIdentity({
  bin: { "star-hub": "./dist/cli.js" },
  version: "0.2.0",
});

function createCaptureRuntime(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): {
  readonly runtime: CliRuntime;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const runtime: CliRuntime = {
    argv: ["node", "star-hub", ...options.args],
    cwd: options.cwd,
    env: options.env,
    identity: TEST_IDENTITY,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        out += chunk;
      } else {
        err += chunk;
      }
    },
  };
  return {
    runtime,
    stdout: () => out,
    stderr: () => err,
  };
}

function makeSession(sessionId: string, now: string): AgentSession {
  return {
    sessionId,
    nodeId: "node-hub-ledger",
    lifecycle: "closed",
    summaryStatus: "closed",
    executionTarget: { harness: "opencode", model: "minimax/m2" },
    effortSelection: "harness_default",
    workspace: {
      mode: "inherit",
      requestedCwd: "/tmp/repo",
      effectiveCwd: "/tmp/repo",
      keepWorktree: false,
      worktreeRetained: false,
    },
    archiveMode: "hub",
    archiveHubUrl: "http://127.0.0.1:4310",
    allowNestedDispatch: false,
    nativeContextRecoverable: false,
    turnCount: 3,
    createdAt: now,
    updatedAt: now,
    closedAt: now,
  };
}

function makeTurn(
  sessionId: string,
  turnId: string,
  turnSeq: number,
  startedAt: string,
): Turn {
  return {
    turnId,
    sessionId,
    turnSeq,
    status: "completed",
    requestedTarget: { harness: "opencode", model: "minimax/m2" },
    effortSelection: "harness_default",
    replyDeliveryStatus: "no_reply_body",
    hasTranscriptGap: false,
    startedAt,
    endedAt: startedAt,
  };
}

void describe("star-hub ledger command", () => {
  void it(
    "queries archived session and turn usage ledgers (>50) with pagination, zero-vs-missing fidelity, deduplicated quotaSnapshots, and strict auth/cursor/limit checks",
    { timeout: 30_000 },
    async () => {
      const hub = await startBuiltHubServer();
      const cwd = mkdtempSync(path.join(tmpdir(), "star-hub-ledger-cli-"));
      try {
        const baseMs = Date.parse("2026-12-16T04:00:00.000Z");
        const now = new Date(baseMs).toISOString();
        const sesA = makeSession("ses_hub_ldg_a", now);
        const sesB = makeSession("ses_hub_ldg_b", now);
        const trnA1 = makeTurn("ses_hub_ldg_a", "trn_hub_ldg_1", 1, now);
        const trnA2Empty = makeTurn(
          "ses_hub_ldg_a",
          "trn_hub_ldg_2_empty",
          2,
          new Date(baseMs + 60_000).toISOString(),
        );
        const trnA3 = makeTurn(
          "ses_hub_ldg_a",
          "trn_hub_ldg_3",
          3,
          new Date(baseMs + 120_000).toISOString(),
        );
        const trnB1 = makeTurn("ses_hub_ldg_b", "trn_hub_ldg_b1", 1, now);

        const snap1: QuotaSnapshot = {
          snapshotId: "qta_hub_ldg_1",
          nodeId: "node-hub-ledger",
          harness: "opencode",
          observedAt: now,
          windows: [
            {
              scope: "provider",
              provider: "minimax",
              windowKey: "5h",
              usedPercent: 12,
              remainingPercent: 88,
            },
          ],
        };
        const snap2: QuotaSnapshot = {
          snapshotId: "qta_hub_ldg_2",
          nodeId: "node-hub-ledger",
          harness: "opencode",
          observedAt: new Date(baseMs + 110_000).toISOString(),
          windows: [
            {
              scope: "account",
              windowKey: "daily",
              remainingPercent: 75,
            },
          ],
        };

        const usageLedger: UsageLedgerEntry[] = [];
        for (let i = 1; i <= 55; i += 1) {
          const turnId = i <= 52 ? "trn_hub_ldg_1" : "trn_hub_ldg_3";
          const tsOffset = i === 11 ? 10 : i;
          const tsMs = baseMs + tsOffset * 1000;
          const observedAt =
            i % 2 === 0
              ? new Date(tsMs + 8 * 3600 * 1000)
                  .toISOString()
                  .replace("Z", "+08:00")
              : new Date(tsMs).toISOString();
          usageLedger.push({
            ledgerId: `ldg_h_${String(i).padStart(3, "0")}`,
            nodeId: "node-hub-ledger",
            sessionId: "ses_hub_ldg_a",
            turnId,
            harness: "opencode",
            harnessVersion: "2.4.5",
            provider: "minimax",
            model: "minimax/m2",
            nativeStepId: `step_${String(i)}`,
            observedAt,
            ...(i === 1
              ? {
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
                    source: "harness_reported_actual" as const,
                  },
                  quotaSnapshotId: "qta_hub_ldg_1",
                  nativeUsage: { zeroCheck: true },
                }
              : i === 2
                ? {
                    tokens: {
                      inputTokens: 25,
                      cachedInputTokens: 5,
                      reasoningOutputTokens: 3,
                    },
                    usageIncomplete: true,
                    cost: {
                      rawAmount: 0.02,
                      currency: "EUR",
                      source: "harness_reported_estimate" as const,
                    },
                    quotaSnapshotId: "qta_hub_ldg_1",
                  }
                : i === 53
                  ? {
                      cost: {
                        rawAmount: 0.001,
                        currency: "USD",
                        source: "harness_reported_unknown" as const,
                      },
                      quotaSnapshotId: "qta_hub_ldg_2",
                    }
                  : {
                      tokens: { inputTokens: i, outputTokens: i * 2 },
                    }),
          });
        }

        // Seed multiple transcript entries on turn 1 to confirm ledger never multiplies entries by transcript count.
        const extraEntries: TranscriptRecord[] = [1, 2, 3, 4].map((seq) => ({
          entryId: `ent_hub_ldg_${String(seq)}`,
          sessionId: "ses_hub_ldg_a",
          turnId: "trn_hub_ldg_1",
          sequence: seq,
          observedAt: now,
          source: "harness",
          harness: "opencode",
          kind: "assistant_message",
          role: "standalone",
          byteLength: 0,
          completeness: "complete",
        }));

        // Custom turn ID without `trn_` prefix and custom session ID with `trn_` prefix verify bidirectional prefix-hint fallback.
        const sesPrefixedTrn = makeSession("trn_hub_custom_ses", now);
        const customTurnWithoutTrnPrefix = makeTurn(
          "ses_hub_ldg_b",
          "custom_hub_turn_1",
          2,
          new Date(baseMs + 1000).toISOString(),
        );
        const trnPrefixedSesEntry: UsageLedgerEntry = {
          ledgerId: "ldg_h_prefix_ses",
          nodeId: "node-hub-ledger",
          sessionId: "trn_hub_custom_ses",
          turnId: "trn_hub_custom_ses_t1",
          harness: "opencode",
          observedAt: now,
          tokens: { inputTokens: 9 },
        };
        const nonPrefixedTurnEntry: UsageLedgerEntry = {
          ledgerId: "ldg_h_non_prefix_turn",
          nodeId: "node-hub-ledger",
          sessionId: "ses_hub_ldg_b",
          turnId: "custom_hub_turn_1",
          harness: "opencode",
          observedAt: new Date(baseMs + 2000).toISOString(),
          tokens: { inputTokens: 11 },
        };

        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId: "node-hub-ledger",
          sentAt: now,
          blobs: [],
          attachments: [],
          sessions: [
            { factHash: canonicalSha256(sesA), session: sesA },
            { factHash: canonicalSha256(sesB), session: sesB },
            {
              factHash: canonicalSha256(sesPrefixedTrn),
              session: sesPrefixedTrn,
            },
          ],
          turns: [
            { factHash: canonicalSha256(trnA1), turn: trnA1 },
            { factHash: canonicalSha256(trnA2Empty), turn: trnA2Empty },
            { factHash: canonicalSha256(trnA3), turn: trnA3 },
            { factHash: canonicalSha256(trnB1), turn: trnB1 },
            {
              factHash: canonicalSha256(customTurnWithoutTrnPrefix),
              turn: customTurnWithoutTrnPrefix,
            },
          ],
          transcriptEntries: extraEntries.map((entry) => ({
            factHash: canonicalSha256(entry),
            entry,
          })),
          toolCalls: [],
          milestones: [],
          quotaSnapshots: [snap1, snap2],
          usageLedger: [
            ...usageLedger.map((entry) => ({
              factHash: canonicalSha256(entry),
              entry,
            })),
            {
              factHash: canonicalSha256(trnPrefixedSesEntry),
              entry: trnPrefixedSesEntry,
            },
            {
              factHash: canonicalSha256(nonPrefixedTurnEntry),
              entry: nonPrefixedTurnEntry,
            },
          ],
        });

        const ingestRes = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${TEST_INGEST_TOKEN}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        });
        assert.equal(ingestRes.status, 200, await ingestRes.text());

        const env = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
        };

        // 1. Session-scoped pagination (default limit=50 -> page 1 = 50 items, page 2 = 5 items).
        const sesP1Run = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a"],
          cwd,
          env,
        });
        assert.equal(await runCli(sesP1Run.runtime), 0, sesP1Run.stderr());
        const sesP1 = ledgerPageResponseSchema.parse(
          JSON.parse(sesP1Run.stdout()).data,
        );
        assert.equal(sesP1.sessionId, "ses_hub_ldg_a");
        assert.equal(sesP1.turnId, undefined);
        assert.equal(sesP1.items.length, 50);
        assert.equal(sesP1.items[0]?.ledgerId, "ldg_h_001");
        assert.equal(sesP1.items[9]?.ledgerId, "ldg_h_010");
        assert.equal(sesP1.items[10]?.ledgerId, "ldg_h_011");
        assert.deepStrictEqual(
          sesP1.quotaSnapshots.map((q) => q.snapshotId),
          ["qta_hub_ldg_1"],
        );
        assert.ok(sesP1.nextCursor !== undefined);

        const sesP1TextRun = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a", "--output", "text"],
          cwd,
          env,
        });
        assert.equal(
          await runCli(sesP1TextRun.runtime),
          0,
          sesP1TextRun.stderr(),
        );
        assert.ok(
          sesP1TextRun
            .stdout()
            .includes("in=0 cached=0 cacheWrite=0 out=0 reasoning=0 total=0"),
        );
        assert.ok(
          sesP1TextRun
            .stdout()
            .includes("cost=0 USD (harness_reported_actual)"),
        );
        assert.ok(sesP1TextRun.stdout().includes("incomplete=false"));
        assert.ok(sesP1TextRun.stdout().includes("out=unknown"));
        assert.ok(
          sesP1TextRun
            .stdout()
            .includes("0.02 EUR (harness_reported_estimate)"),
        );
        assert.ok(
          sesP1TextRun.stdout().includes("QuotaSnapshot qta_hub_ldg_1"),
        );
        assert.ok(
          sesP1TextRun.stdout().includes(`NextCursor: ${sesP1.nextCursor}`),
        );

        const sesP2Run = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a", "--cursor", sesP1.nextCursor],
          cwd,
          env,
        });
        assert.equal(await runCli(sesP2Run.runtime), 0, sesP2Run.stderr());
        const sesP2 = ledgerPageResponseSchema.parse(
          JSON.parse(sesP2Run.stdout()).data,
        );
        assert.deepStrictEqual(
          sesP2.items.map((item) => item.ledgerId),
          ["ldg_h_051", "ldg_h_052", "ldg_h_053", "ldg_h_054", "ldg_h_055"],
        );
        assert.deepStrictEqual(
          sesP2.quotaSnapshots.map((q) => q.snapshotId),
          ["qta_hub_ldg_2"],
        );
        assert.equal(sesP2.nextCursor, undefined);

        const sesP2TextRun = createCaptureRuntime({
          args: [
            "ledger",
            "ses_hub_ldg_a",
            "--cursor",
            sesP1.nextCursor,
            "--output",
            "text",
          ],
          cwd,
          env,
        });
        assert.equal(await runCli(sesP2TextRun.runtime), 0);
        assert.ok(sesP2TextRun.stdout().includes("tokens=unknown"));
        assert.ok(
          sesP2TextRun
            .stdout()
            .includes("0.001 USD (harness_reported_unknown)"),
        );
        assert.equal(sesP2TextRun.stdout().includes("NextCursor:"), false);

        // 2. Turn-scoped pagination, empty turn, and custom --limit.
        const turn1P1Run = createCaptureRuntime({
          args: ["ledger", "trn_hub_ldg_1"],
          cwd,
          env,
        });
        assert.equal(await runCli(turn1P1Run.runtime), 0, turn1P1Run.stderr());
        const turn1P1 = ledgerPageResponseSchema.parse(
          JSON.parse(turn1P1Run.stdout()).data,
        );
        assert.equal(turn1P1.turnId, "trn_hub_ldg_1");
        assert.equal(turn1P1.items.length, 50);
        assert.ok(turn1P1.nextCursor !== undefined);

        const turn1P2Run = createCaptureRuntime({
          args: ["ledger", "trn_hub_ldg_1", "--cursor", turn1P1.nextCursor],
          cwd,
          env,
        });
        assert.equal(await runCli(turn1P2Run.runtime), 0);
        const turn1P2 = ledgerPageResponseSchema.parse(
          JSON.parse(turn1P2Run.stdout()).data,
        );
        assert.deepStrictEqual(
          turn1P2.items.map((item) => item.ledgerId),
          ["ldg_h_051", "ldg_h_052"],
        );
        assert.deepStrictEqual(turn1P2.quotaSnapshots, []);

        const emptyTurnRun = createCaptureRuntime({
          args: ["ledger", "trn_hub_ldg_2_empty"],
          cwd,
          env,
        });
        assert.equal(await runCli(emptyTurnRun.runtime), 0);
        const emptyTurn = ledgerPageResponseSchema.parse(
          JSON.parse(emptyTurnRun.stdout()).data,
        );
        assert.equal(emptyTurn.sessionId, "ses_hub_ldg_a");
        assert.equal(emptyTurn.turnId, "trn_hub_ldg_2_empty");
        assert.deepStrictEqual(emptyTurn.items, []);
        assert.deepStrictEqual(emptyTurn.quotaSnapshots, []);
        assert.equal(emptyTurn.nextCursor, undefined);

        const customTurn3Run = createCaptureRuntime({
          args: ["ledger", "trn_hub_ldg_3", "--limit", "2"],
          cwd,
          env,
        });
        assert.equal(await runCli(customTurn3Run.runtime), 0);
        const customTurn3 = ledgerPageResponseSchema.parse(
          JSON.parse(customTurn3Run.stdout()).data,
        );
        assert.deepStrictEqual(
          customTurn3.items.map((item) => item.ledgerId),
          ["ldg_h_053", "ldg_h_054"],
        );
        assert.ok(customTurn3.nextCursor !== undefined);

        // 2b. Verify bidirectional prefix-hint fallback in star-hub ledger.
        const trnPrefixSesRun = createCaptureRuntime({
          args: ["ledger", "trn_hub_custom_ses"],
          cwd,
          env,
        });
        assert.equal(await runCli(trnPrefixSesRun.runtime), 0);
        const trnPrefixSesPage = ledgerPageResponseSchema.parse(
          JSON.parse(trnPrefixSesRun.stdout()).data,
        );
        assert.equal(trnPrefixSesPage.sessionId, "trn_hub_custom_ses");
        assert.equal(trnPrefixSesPage.turnId, undefined);
        assert.equal(trnPrefixSesPage.items[0]?.ledgerId, "ldg_h_prefix_ses");

        const nonPrefixTurnRun = createCaptureRuntime({
          args: ["ledger", "custom_hub_turn_1"],
          cwd,
          env,
        });
        assert.equal(await runCli(nonPrefixTurnRun.runtime), 0);
        const nonPrefixTurnPage = ledgerPageResponseSchema.parse(
          JSON.parse(nonPrefixTurnRun.stdout()).data,
        );
        assert.equal(nonPrefixTurnPage.sessionId, "ses_hub_ldg_b");
        assert.equal(nonPrefixTurnPage.turnId, "custom_hub_turn_1");
        assert.equal(
          nonPrefixTurnPage.items[0]?.ledgerId,
          "ldg_h_non_prefix_turn",
        );

        // 3. Unknown targets, invalid/cross-scope cursors, limit 0 (exit 2) vs 1001 (exit 1), auth, and STAR_MANAGED.
        for (const missingId of ["ses_missing", "trn_missing"]) {
          const missingRun = createCaptureRuntime({
            args: ["ledger", missingId, "--cursor", "invalid_cursor"],
            cwd,
            env,
          });
          assert.equal(await runCli(missingRun.runtime), 1);
          assert.equal(JSON.parse(missingRun.stderr()).variant, "notFound");
        }

        const nonCanonicalCursor = `${sesP1.nextCursor}=`;
        for (const [targetId, badCursor] of [
          ["ses_hub_ldg_a", "bad-cursor"],
          ["ses_hub_ldg_a", nonCanonicalCursor],
          ["ses_hub_ldg_b", sesP1.nextCursor],
          ["trn_hub_ldg_1", sesP1.nextCursor],
          ["trn_hub_ldg_3", turn1P1.nextCursor],
          ["ses_hub_ldg_a", turn1P1.nextCursor],
        ] as const) {
          const badCursorRun = createCaptureRuntime({
            args: ["ledger", targetId, "--cursor", badCursor],
            cwd,
            env,
          });
          assert.equal(await runCli(badCursorRun.runtime), 1);
          const errBody = JSON.parse(badCursorRun.stderr());
          assert.equal(errBody.variant, "requestFailed");
          assert.equal(errBody.data.code, "BAD_REQUEST");
        }

        for (const badLimit of ["0", "-1", "abc"]) {
          const badLimitRun = createCaptureRuntime({
            args: ["ledger", "ses_hub_ldg_a", "--limit", badLimit],
            cwd,
            env,
          });
          assert.equal(await runCli(badLimitRun.runtime), 2);
        }
        const overLimitRun = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a", "--limit", "1001"],
          cwd,
          env,
        });
        assert.equal(await runCli(overLimitRun.runtime), 1);
        assert.equal(
          JSON.parse(overLimitRun.stderr()).data.code,
          "BAD_REQUEST",
        );

        const ingestAuthRun = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a", "--token", TEST_INGEST_TOKEN],
          cwd,
          env,
        });
        assert.equal(await runCli(ingestAuthRun.runtime), 1);
        assert.equal(JSON.parse(ingestAuthRun.stderr()).data.code, "FORBIDDEN");

        const managedRun = createCaptureRuntime({
          args: ["ledger", "ses_hub_ldg_a", "--output", "text"],
          cwd,
          env: { ...env, STAR_MANAGED: "1" },
        });
        assert.equal(await runCli(managedRun.runtime), 1);
        assert.equal(managedRun.stdout(), "");
        const managedErr = JSON.parse(managedRun.stderr());
        assert.equal(managedErr.outputMode, "structured");
        assert.equal(managedErr.variant, "managedForbidden");
      } finally {
        await hub.stop();
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );
});
