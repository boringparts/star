import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildSafeAttachmentExportPath,
  type ArchiveFact,
} from "@star/protocol";

import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { OutboxSyncer } from "../../src/sync/outbox-syncer.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";

function makeWorkspace(dir: string): {
  readonly mode: "inherit";
  readonly requestedCwd: string;
  readonly effectiveCwd: string;
  readonly repoRoot: string;
  readonly keepWorktree: false;
  readonly worktreeRetained: false;
} {
  return {
    mode: "inherit",
    requestedCwd: dir,
    effectiveCwd: dir,
    repoRoot: dir,
    keepWorktree: false,
    worktreeRetained: false,
  };
}

void describe("Capacity protection and mid-turn transcript gap degradation", () => {
  void it("rejects new turns below threshold without SQLite writes, allows read/close/sync, and auto-recovers when space returns", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-cap-unit-"));
    let availableFreeBytes = 50_000;

    const storage = new StarStorage({
      dbPath: path.join(dir, "star.db"),
      stateDir: dir,
      nodeId: "node-cap-1",
      minFreeDiskBytes: 10_000,
      getAvailableDiskBytes: () => availableFreeBytes,
    });

    try {
      const openSession = storage.acceptInvoke({
        sessionId: "ses_cap_hub",
        requestHash: "req_cap_1",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "initial turn",
        archiveMode: "hub",
        archiveHubUrl: "http://hub.example.test",
      });
      assert.equal(openSession.kind, "accepted");
      storage.settleTurn({
        turnId: openSession.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_1" },
        resultText: "ok",
        nativeContextRecoverable: true,
      });

      // Drop simulated free bytes below 10_000 threshold.
      availableFreeBytes = 4000;
      const statsBlocked = storage.getStorageAndOutboxStats();
      assert.equal(statsBlocked.storage.capacityBlocked, true);
      assert.equal(statsBlocked.storage.availableDiskBytes, 4000);

      const rejectedInvoke = storage.acceptInvoke({
        sessionId: "ses_cap_blocked",
        requestHash: "req_cap_blocked",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "should reject",
        archiveMode: "local_only",
      });
      assert.equal(rejectedInvoke.kind, "insufficient_disk");
      assert.equal(storage.getSession("ses_cap_blocked"), undefined);

      const rejectedSend = storage.acceptSend({
        sessionId: "ses_cap_hub",
        requestHash: "req_send_blocked",
        prompt: "send should reject",
      });
      assert.equal(rejectedSend.kind, "insufficient_disk");
      assert.equal(storage.getSession("ses_cap_hub")?.turnCount, 1);

      // Reads & outbox batch reading continue working during capacity block.
      const listed = storage.listSessionsPage({
        allRepos: true,
        includeClosed: false,
        limit: 1000,
      });
      assert.equal(listed.ok, true);
      if (listed.ok) {
        assert.equal(listed.items.length, 1);
      }
      const pendingBatch = storage.readPendingOutboxBatch({
        targetHubUrl: "http://hub.example.test",
      });
      assert.ok(pendingBatch !== undefined && pendingBatch.sentRows.length > 0);

      // Restore capacity -> new sends accepted immediately.
      availableFreeBytes = 50_000;
      const recoveredSend = storage.acceptSend({
        sessionId: "ses_cap_hub",
        requestHash: "req_send_ok",
        prompt: "recovered",
      });
      assert.equal(recoveredSend.kind, "accepted");

      // Drop capacity again while a turn is active -> interrupt still works and prior reply remains intact.
      availableFreeBytes = 4000;
      const priorTurn = storage.getTurn(openSession.turn.turnId);
      assert.equal(priorTurn?.replyDeliveryStatus, "delivered");
      assert.equal(priorTurn?.resultText, "ok");
      const interruptedWhileFull = storage.markTurnStopping(
        recoveredSend.turn.turnId,
      );
      assert.equal(interruptedWhileFull?.status, "stopping");
      assert.equal(interruptedWhileFull?.replyDeliveryStatus, "pending");
      const settledInterrupted = storage.settleTurn({
        turnId: recoveredSend.turn.turnId,
        status: "interrupted",
        error: { code: "interrupted", message: "Interrupted under low disk." },
        nativeContextRecoverable: true,
      });
      assert.equal(settledInterrupted.turn.status, "interrupted");
      assert.equal(
        settledInterrupted.turn.replyDeliveryStatus,
        "no_reply_body",
      );
      const closed = storage.closeSession("ses_cap_hub");
      assert.equal(closed.kind, "closed");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("degrades mid-turn transcript writes into missing_gap when capacity exhausts in-flight without failing completed turn or tool calls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-cap-inflight-"));
    const binDir = path.join(dir, "bin");
    const homeDir = path.join(dir, "home");
    mkdirSync(homeDir, { recursive: true });
    let availableFreeBytes = 50_000;
    const gateFile = path.join(dir, "continue-turn.flag");
    const fakeCfgPath = path.join(dir, "fake.json");
    installFakeAcpBinaries({ binDir, configPath: fakeCfgPath });
    writeFileSync(
      fakeCfgPath,
      JSON.stringify({
        harnessVersion: "0.8.8",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["medium"],
            defaultEffort: "medium",
            enabled: true,
          },
        ],
        turns: [
          {
            matchPrompt: "inflight-exhaust",
            waitForFileBeforeTurnStart: gateFile,
            updates: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "tc_big",
                name: "shell",
                kind: "execute",
                status: "completed",
                rawOutput: "large-tool-output-".repeat(500),
              },
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "msg_big",
                content: {
                  type: "text",
                  text: "large-assistant-output-".repeat(500),
                },
              },
            ],
            emitResultAsDelta: false,
            resultText: "final-result-body-".repeat(500),
          },
        ],
      }),
      "utf8",
    );

    const sanitizedPath = buildIsolatedPathWithoutHarnesses(
      process.env.PATH,
      new Set(["codex", "opencode", "agy", "mcode"]),
      dir,
    );
    const storage = new StarStorage({
      dbPath: path.join(dir, "star.db"),
      stateDir: dir,
      nodeId: "node-inflight-cap",
      minFreeDiskBytes: 10_000,
      getAvailableDiskBytes: () => availableFreeBytes,
    });
    const coordinator = new DaemonCoordinator({
      storage,
      daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        PATH: [binDir, ...(sanitizedPath ? [sanitizedPath] : [])].join(
          path.delimiter,
        ),
        STAR_FAKE_ACP_CONFIG: fakeCfgPath,
        STAR_MIN_FREE_BYTES: "10000",
      }),
      dbInitMs: 1,
    });

    try {
      const invoked = await coordinator.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: dir,
        prompt: "inflight-exhaust",
      });
      assert.equal(invoked.ok, true);
      if (!invoked.ok) {
        return;
      }

      // Simulate disk exhausting AFTER turn acceptance while turn is running!
      availableFreeBytes = 500;
      writeFileSync(gateFile, "go\n", "utf8");

      const waited = await coordinator.waitForTurns({
        targets: [invoked.body.turn.turnId],
        mode: "all",
        timeoutMs: 10_000,
      });
      assert.equal(waited.ok, true);
      if (!waited.ok) {
        return;
      }

      const settledTurn = waited.body.turns[0]!;
      assert.equal(settledTurn.status, "completed");
      assert.equal(settledTurn.hasTranscriptGap, true);
      // ADR-0022: below soft minFreeDiskBytes, incremental transcript entries degrade
      // to gaps while the final reply body is prioritized and preserved.
      assert.equal(settledTurn.replyDeliveryStatus, "delivered");
      assert.equal(
        settledTurn.resultText,
        "large-assistant-output-".repeat(500),
      );
      assert.ok(
        settledTurn.observationGaps?.some((g) => g.scope === "transcript"),
      );

      const turnTools = coordinator.listTurnToolCallsChecked(
        settledTurn.turnId,
        {},
      );
      assert.equal(turnTools.ok, true);
      if (!turnTools.ok) return;
      const tc = turnTools.body.items.find((c) => c.toolCallId === "tc_big");
      assert.ok(tc !== undefined);
      assert.equal(tc.status, "completed");
      assert.equal(tc.completeness, "missing_gap");

      const turnTx = coordinator.listTurnTranscriptChecked(
        settledTurn.turnId,
        {},
      );
      assert.equal(turnTx.ok, true);
      if (!turnTx.ok) return;
      assert.ok(
        turnTx.body.items.some(
          (e) => e.kind === "gap" && e.completeness === "missing_gap",
        ),
      );
      assert.equal(
        turnTx.body.items.some(
          (e) =>
            e.kind === "assistant_message" && e.completeness === "complete",
        ),
        false,
      );

      const diagnostics = await coordinator.getDiagnostics({ cwd: dir });
      assert.equal(diagnostics.storage.capacityBlocked, true);
      assert.ok(diagnostics.transcriptGapsCount >= 1);

      // While still blocked, new invoke returns 507 CAPACITY_EXCEEDED.
      const rejected = await coordinator.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: dir,
        prompt: "inflight-exhaust",
      });
      assert.equal(rejected.ok, false);
      if (!rejected.ok) {
        assert.equal(rejected.error.status, 507);
        assert.equal(rejected.error.body.code, "CAPACITY_EXCEEDED");
      }

      // Close continues working while capacityBlocked, and restoring free bytes reopens invoke.
      const closed = await coordinator.closeSession(
        invoked.body.session.sessionId,
        {
          force: false,
          keepWorktree: false,
        },
      );
      assert.equal(closed.ok, true);

      availableFreeBytes = 50_000;
      const reopened = await coordinator.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: dir,
        prompt: "inflight-exhaust",
      });
      assert.equal(reopened.ok, true);
      if (reopened.ok) {
        await coordinator.waitForTurns({
          targets: [reopened.body.turn.turnId],
          mode: "all",
          timeoutMs: 10_000,
        });
        await coordinator.closeSession(reopened.body.session.sessionId, {
          force: false,
          keepWorktree: false,
        });
      }
    } finally {
      await coordinator.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("degrades cleanly on real SQLITE_FULL triggers across in-flight writes and settleTurn, and flushes deferred gaps and settlements on recovery", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-sqlite-full-"));
    const binDir = path.join(dir, "bin");
    const homeDir = path.join(dir, "home");
    mkdirSync(homeDir, { recursive: true });
    const dbPath = path.join(dir, "star.db");
    const gateFile = path.join(dir, "go.flag");
    const fakeCfgPath = path.join(dir, "fake.json");
    installFakeAcpBinaries({ binDir, configPath: fakeCfgPath });
    writeFileSync(
      fakeCfgPath,
      JSON.stringify({
        harnessVersion: "0.9.0",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            supportedEfforts: ["medium"],
            defaultEffort: "medium",
            enabled: true,
          },
        ],
        turns: [
          {
            matchPrompt: "trigger-sqlite-full",
            waitForFileBeforeTurnStart: gateFile,
            updates: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "tc_full_1",
                name: "shell",
                kind: "execute",
                status: "completed",
                rawOutput: "tool-output-should-degrade",
              },
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "msg_full",
                content: {
                  type: "text",
                  text: "assistant-output-should-degrade",
                },
              },
            ],
            usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
            emitResultAsDelta: false,
            resultText: "final-result-should-degrade",
          },
        ],
      }),
      "utf8",
    );

    const sanitizedFullPath = buildIsolatedPathWithoutHarnesses(
      process.env.PATH,
      new Set(["codex", "opencode", "agy", "mcode"]),
      dir,
    );
    const storage = new StarStorage({
      dbPath,
      stateDir: dir,
      nodeId: "node-sqlite-full",
      minFreeDiskBytes: 0,
    });
    const coordinator = new DaemonCoordinator({
      storage,
      daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        PATH: [binDir, ...(sanitizedFullPath ? [sanitizedFullPath] : [])].join(
          path.delimiter,
        ),
        STAR_FAKE_ACP_CONFIG: fakeCfgPath,
      }),
      dbInitMs: 1,
    });

    const installFullTriggers = (includeTurnUpdate: boolean) => {
      const raw = new DatabaseSync(dbPath);
      try {
        for (const [name, table] of [
          ["tr_full_blobs", "transcript_blobs"],
          ["tr_full_entries", "transcript_entries"],
          ["tr_full_tools", "tool_calls"],
          ["tr_full_usage", "usage_ledger"],
          ["tr_full_milestones", "milestones"],
        ] as const) {
          raw.exec(
            `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;`,
          );
        }
        if (includeTurnUpdate) {
          raw.exec(
            `CREATE TRIGGER IF NOT EXISTS tr_full_turns_upd BEFORE UPDATE ON turns BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;`,
          );
        }
      } finally {
        raw.close();
      }
    };

    const dropFullTriggers = () => {
      const raw = new DatabaseSync(dbPath);
      try {
        for (const name of [
          "tr_full_blobs",
          "tr_full_entries",
          "tr_full_tools",
          "tr_full_usage",
          "tr_full_milestones",
          "tr_full_turns_upd",
        ]) {
          raw.exec(`DROP TRIGGER IF EXISTS ${name};`);
        }
      } finally {
        raw.close();
      }
    };

    try {
      // Case 1: Triggers block all transcript/tool/usage/milestone writes during turn + result blob on settle.
      const inv1 = await coordinator.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: dir,
        prompt: "trigger-sqlite-full",
      });
      assert.equal(inv1.ok, true);
      if (!inv1.ok) return;

      installFullTriggers(false);
      writeFileSync(gateFile, "go\n", "utf8");

      const wait1 = await coordinator.waitForTurns({
        targets: [inv1.body.turn.turnId],
        mode: "all",
        timeoutMs: 10_000,
      });
      assert.equal(wait1.ok, true);
      if (!wait1.ok) return;
      assert.equal(wait1.body.turns[0]?.status, "completed");
      assert.equal(wait1.body.turns[0]?.replyDeliveryStatus, "delivery_failed");
      assert.equal(wait1.body.turns[0]?.hasTranscriptGap, true);
      assert.equal(wait1.body.turns[0]?.resultText, undefined);
      assert.ok(
        wait1.body.turns[0]?.observationGaps?.some(
          (g) => g.scope === "reply" && g.code === "reply_write_failed",
        ),
      );

      dropFullTriggers();
      storage.flushDeferredGapsIfSpaceAvailable();

      const turn1Status = storage.getTurnStatus(inv1.body.turn.turnId);
      assert.ok(turn1Status !== undefined);
      assert.equal(turn1Status.turn.hasTranscriptGap, true);
      const tx1 = storage.listTranscriptPage({
        scope: "turn",
        sessionId: inv1.body.session.sessionId,
        turnId: inv1.body.turn.turnId,
      });
      assert.equal(tx1.ok, true);
      if (!tx1.ok) return;
      assert.ok(
        tx1.page.items.some(
          (e) => e.kind === "gap" && e.completeness === "missing_gap",
        ),
      );
      const milestones1 = storage.getMilestones(
        inv1.body.session.sessionId,
        {},
      );
      assert.ok(
        milestones1.some(
          (m) =>
            m.kind === "transcript.gap_detected" &&
            m.completeness === "missing_gap",
        ),
      );

      // Case 2: Even UPDATE turns throws SQLITE_FULL at settleTurn -> deferred settlement still resolves waiter & flushes on recovery.
      rmSync(gateFile, { force: true });
      const inv2 = await coordinator.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: dir,
        prompt: "trigger-sqlite-full",
      });
      assert.equal(inv2.ok, true);
      if (!inv2.ok) return;

      installFullTriggers(true);
      writeFileSync(gateFile, "go\n", "utf8");

      const wait2 = await coordinator.waitForTurns({
        targets: [inv2.body.turn.turnId],
        mode: "all",
        timeoutMs: 10_000,
      });
      assert.equal(wait2.ok, true);
      if (!wait2.ok) return;
      assert.equal(wait2.body.turns[0]?.status, "completed");
      assert.equal(wait2.body.turns[0]?.replyDeliveryStatus, "delivery_failed");
      assert.equal(wait2.body.turns[0]?.hasTranscriptGap, true);
      assert.ok(
        wait2.body.turns[0]?.observationGaps?.some(
          (g) => g.scope === "reply" && g.code === "reply_write_failed",
        ),
      );

      dropFullTriggers();
      storage.flushDeferredGapsIfSpaceAvailable();
      const settledAfterFlush = storage.getTurnStatus(inv2.body.turn.turnId);
      assert.equal(settledAfterFlush?.turn.status, "completed");
      assert.equal(
        settledAfterFlush?.turn.replyDeliveryStatus,
        "delivery_failed",
      );
      assert.equal(settledAfterFlush?.turn.hasTranscriptGap, true);
      const tx2 = storage.listTranscriptPage({
        scope: "turn",
        sessionId: inv2.body.session.sessionId,
        turnId: inv2.body.turn.turnId,
      });
      assert.equal(tx2.ok, true);
      if (!tx2.ok) return;
      assert.ok(
        tx2.page.items.some(
          (e) => e.kind === "gap" && e.completeness === "missing_gap",
        ),
      );
    } finally {
      await coordinator.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("maintains strictly monotonic updated_at, single-enqueue per acceptInvoke/acceptSend tx, and @star/protocol attachment export paths", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-storage-invariants-"));
    const dbPath = path.join(dir, "star.db");
    const storage = new StarStorage({
      dbPath,
      stateDir: dir,
      nodeId: "node-invariants",
    });

    try {
      const hubUrl = "http://hub.invariants.test";
      const inv = storage.acceptInvoke({
        sessionId: "ses_inv_single",
        requestHash: "req_inv_single",
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default",
        workspace: makeWorkspace(dir),
        prompt: "hello",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(inv.kind, "accepted");

      const rawDb = new DatabaseSync(dbPath);
      try {
        const invokeSessionRows = rawDb
          .prepare(
            "SELECT COUNT(*) AS cnt FROM outbox WHERE session_id = ? AND fact_kind = 'session_state'",
          )
          .get("ses_inv_single") as { readonly cnt: number };
        assert.equal(
          invokeSessionRows.cnt,
          1,
          "acceptInvoke must enqueue session once per tx",
        );
      } finally {
        rawDb.close();
      }

      const attEntry = storage.appendTranscriptEntry({
        sessionId: "ses_inv_single",
        turnId: inv.turn.turnId,
        source: "harness",
        harness: "mcode",
        kind: "attachment",
        role: "standalone",
        completeness: "complete",
        attachment: {
          attachmentId: ".att_dot_id",
          delivery: "inline_bytes",
          mediaType: "image/png",
          originalName: ".hidden.png",
          bytes: new Uint8Array([1, 2, 3]),
        },
      });
      assert.equal(attEntry.attachmentId, ".att_dot_id");
      const attContent = storage.getAttachmentContent(".att_dot_id");
      assert.equal(
        attContent?.attachment.relativeExportPath,
        buildSafeAttachmentExportPath(".att_dot_id", ".hidden.png"),
      );
      assert.equal(
        attContent?.attachment.relativeExportPath?.startsWith("attachments/."),
        false,
      );

      storage.settleTurn({
        turnId: inv.turn.turnId,
        status: "completed",
        observedTarget: { nativeSessionId: "nat_inv_1" },
        resultText: "done",
        nativeContextRecoverable: true,
      });

      const send2 = storage.acceptSend({
        sessionId: "ses_inv_single",
        requestHash: "req_send_single",
        prompt: "turn 2",
      });
      assert.equal(send2.kind, "accepted");
      const rawDb2 = new DatabaseSync(dbPath);
      try {
        const sendTurnRows = rawDb2
          .prepare(
            "SELECT COUNT(*) AS cnt FROM outbox WHERE fact_kind = 'turn_observation' AND object_id = ?",
          )
          .get(send2.turn.turnId) as { readonly cnt: number };
        assert.equal(
          sendTurnRows.cnt,
          1,
          "acceptSend must enqueue turn once per tx",
        );
      } finally {
        rawDb2.close();
      }
      storage.settleTurn({
        turnId: send2.turn.turnId,
        status: "completed",
        resultText: "done 2",
        nativeContextRecoverable: true,
      });

      const closed = storage.closeSession("ses_inv_single");
      assert.equal(closed.kind, "closed");
      if (closed.kind !== "closed") return;
      const closedUpdatedMs = Date.parse(closed.session.updatedAt);

      const patched = storage.updateSessionWorkspace("ses_inv_single", {
        worktreeRetained: false,
        reclamation: {
          reclaimedAt: "2026-12-13T04:00:00.000Z",
          commitHash: "abc1234",
          preservedGitRef: "refs/heads/main",
        },
      });
      assert.ok(patched !== undefined);
      assert.deepStrictEqual(patched.workspace.reclamation, {
        reclaimedAt: "2026-12-13T04:00:00.000Z",
        commitHash: "abc1234",
        preservedGitRef: "refs/heads/main",
      });
      assert.ok(
        Date.parse(patched.updatedAt) > closedUpdatedMs,
        `Expected strictly monotonic updatedAt after close (${patched.updatedAt} > ${closed.session.updatedAt})`,
      );
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it(
    "persists target_divergence_json across SQLITE_FULL deferred settlement flush and syncs to Hub without 409 conflicts",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "star-defer-div-"));
      const dbPath = path.join(dir, "star.sqlite");
      const hubDbPath = path.join(dir, "hub.sqlite");
      const ingestToken = "cap-div-ingest-token";
      const readToken = "cap-div-read-token";

      const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const hubProc = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", hubEntry],
        {
          env: {
            ...process.env,
            PORT: "0",
            HOST: "127.0.0.1",
            STAR_HUB_DB_PATH: hubDbPath,
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_READ_TOKEN: readToken,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let hubUrl = "";
      try {
        hubUrl = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Hub start timeout")),
            10_000,
          );
          const rl = createInterface({ input: hubProc.stdout });
          rl.on("line", (line) => {
            const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(
              line,
            );
            if (match?.[1] !== undefined) {
              clearTimeout(timer);
              rl.close();
              resolve(match[1]);
            }
          });
        });

        const storage = new StarStorage({
          dbPath,
          stateDir: dir,
          nodeId: "node-defer-div",
          minFreeDiskBytes: 1000,
          getAvailableDiskBytes: () => 100_000,
        });
        const makeSyncer = (targetStorage: StarStorage) =>
          new OutboxSyncer({
            storage: targetStorage,
            getArchiveConfig: () => ({
              ok: true,
              archiveMode: "hub",
              archiveHubUrl: hubUrl,
            }),
            resolveHubAuth: (url) =>
              url === hubUrl
                ? { token: ingestToken, source: "ephemeral" }
                : { token: null, source: "none" },
            heartbeatIntervalMs: 60_000,
          });
        try {
          const accepted = storage.acceptInvoke({
            sessionId: "ses_defer_div",
            requestHash: "req_defer_div",
            requestedTarget: {
              harness: "mcode",
              model: "acme/shared-model",
              effort: "high",
            },
            effortSelection: "explicit",
            workspace: makeWorkspace(dir),
            prompt: "diverge under full disk",
            archiveMode: "hub",
            archiveHubUrl: hubUrl,
          });
          assert.equal(accepted.kind, "accepted");
          if (accepted.kind !== "accepted") return;

          const divergence = {
            requested: {
              harness: "mcode" as const,
              model: "acme/shared-model",
              effort: "high",
            },
            observed: {
              harnessVersion: "0.8.8",
              provider: "fallback-acme",
              model: "acme/fallback-model",
              effort: "low",
              nativeSessionId: "nat_defer_1",
            },
            reason: "model_and_effort_changed" as const,
          };

          // Install SQLITE_FULL triggers across deferred-settlement paths so settleTurn enters #pendingDeferredSettlements.
          const rawTrig = new DatabaseSync(dbPath);
          try {
            for (const [name, tbl] of [
              ["tr_div_blobs", "transcript_blobs"],
              ["tr_div_entries", "transcript_entries"],
              ["tr_div_milestones", "milestones"],
              ["tr_div_turns_upd", "turns"],
            ] as const) {
              if (tbl === "turns") {
                rawTrig.exec(
                  `CREATE TRIGGER IF NOT EXISTS ${name} BEFORE UPDATE OF status ON ${tbl} BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;`,
                );
              } else {
                rawTrig.exec(
                  `CREATE TRIGGER IF NOT EXISTS ${name}_ins BEFORE INSERT ON ${tbl} BEGIN SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full'); END;`,
                );
              }
            }
          } finally {
            rawTrig.close();
          }

          storage.settleTurn({
            turnId: accepted.turn.turnId,
            status: "completed",
            observedTarget: divergence.observed,
            targetDivergence: divergence,
            resultText: "done",
            nativeContextRecoverable: true,
          });

          // Drop triggers -> flushDeferredGapsIfSpaceAvailable MUST persist target_divergence_json & enqueue turn!
          const rawDrop = new DatabaseSync(dbPath);
          try {
            for (const name of [
              "tr_div_blobs_ins",
              "tr_div_entries_ins",
              "tr_div_milestones_ins",
              "tr_div_turns_upd",
            ]) {
              rawDrop.exec(`DROP TRIGGER IF EXISTS ${name};`);
            }
          } finally {
            rawDrop.close();
          }

          storage.flushDeferredGapsIfSpaceAvailable();

          // Local SQLite & storage.getTurn() MUST retain targetDivergence after #pendingDeferredSettlements.clear().
          assert.deepStrictEqual(
            storage.getTurn(accepted.turn.turnId)?.targetDivergence,
            divergence,
          );
          storage.close();

          // Reopen fresh StarStorage (no in-memory deferred maps) -> sync flushed turn & replay batch to Hub: ZERO 409 conflict!
          const reopenedStorage = new StarStorage({
            dbPath,
            stateDir: dir,
            nodeId: "node-defer-div",
            minFreeDiskBytes: 1000,
            getAvailableDiskBytes: () => 100_000,
          });
          try {
            const persistedTurn = reopenedStorage.getTurn(accepted.turn.turnId);
            assert.deepStrictEqual(persistedTurn?.targetDivergence, divergence);

            const batchSnapshot = reopenedStorage.readPendingOutboxBatch({
              targetHubUrl: hubUrl,
            });
            assert.ok(batchSnapshot !== undefined);
            const flushedTurnEntry = batchSnapshot.request.facts
              .filter(
                (
                  t,
                ): t is Extract<
                  (typeof batchSnapshot.request.facts)[number],
                  { factType: "turn_observation" }
                > =>
                  t.factType === "turn_observation" &&
                  t.subject.turnId === accepted.turn.turnId,
              )
              .at(-1);
            assert.ok(flushedTurnEntry !== undefined);
            assert.strictEqual(flushedTurnEntry.payload.status, "completed");
            assert.deepStrictEqual(
              flushedTurnEntry.payload.targetDivergence,
              divergence,
            );

            const syncer = makeSyncer(reopenedStorage);
            await syncer.flushOnce({
              includeTelemetry: false,
              respectBackoff: false,
            });
            await syncer.stop();

            const outboxStats =
              reopenedStorage.getStorageAndOutboxStats().outbox;
            assert.equal(outboxStats.pendingCount, 0);
            assert.equal(outboxStats.lastSyncError, undefined);

            const reingestRes = await fetch(`${hubUrl}/api/v2/ingest/batch`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${ingestToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(batchSnapshot.request),
            });
            assert.equal(reingestRes.status, 200);
            const reingestBody = (await reingestRes.json()) as {
              readonly conflicts: readonly unknown[];
            };
            assert.deepStrictEqual(reingestBody.conflicts, []);

            const hubTurnRes = await fetch(
              `${hubUrl}/api/v2/turns/${encodeURIComponent(accepted.turn.turnId)}`,
              { headers: { authorization: `Bearer ${readToken}` } },
            );
            assert.equal(hubTurnRes.status, 200);
            const hubTurnBody = (await hubTurnRes.json()) as {
              readonly turn: { readonly targetDivergence?: unknown };
            };
            assert.deepStrictEqual(
              hubTurnBody.turn.targetDivergence,
              divergence,
            );
          } finally {
            reopenedStorage.close();
          }
        } finally {
          storage.close();
        }
      } finally {
        hubProc.kill("SIGTERM");
        await new Promise((r) => hubProc.once("close", r));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "monotonically preserves confirmed targetDivergence across fallback failed settleTurn without targetDivergence, deferred SQLITE_FULL flush, and idempotent Hub replay",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "star-mono-div-unit-"));
      const dbPath = path.join(dir, "star.sqlite");
      const hubDbPath = path.join(dir, "hub.sqlite");
      const ingestToken = "mono-div-ingest-token";
      const readToken = "mono-div-read-token";

      const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const hubProc = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", hubEntry],
        {
          env: {
            ...process.env,
            PORT: "0",
            HOST: "127.0.0.1",
            STAR_HUB_DB_PATH: hubDbPath,
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_READ_TOKEN: readToken,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      try {
        const hubUrl = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("Hub start timeout")),
            10_000,
          );
          const rl = createInterface({ input: hubProc.stdout });
          rl.on("line", (line) => {
            const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(
              line,
            );
            if (match?.[1] !== undefined) {
              clearTimeout(timer);
              rl.close();
              resolve(match[1]);
            }
          });
        });

        const storage = new StarStorage({
          dbPath,
          stateDir: dir,
          nodeId: "node-mono-div-unit",
          minFreeDiskBytes: 1000,
          getAvailableDiskBytes: () => 100_000,
        });
        const divergence = {
          requested: {
            harness: "opencode" as const,
            model: "acme/primary",
            effort: "high" as const,
          },
          observed: {
            harnessVersion: "2.4.5",
            provider: "fallback",
            model: "fallback/alt",
            effort: "low",
          },
          reason: "model_and_effort_changed" as const,
        };
        const makeSyncer = (targetStorage: StarStorage) =>
          new OutboxSyncer({
            storage: targetStorage,
            getArchiveConfig: () => ({
              ok: true,
              archiveMode: "hub",
              archiveHubUrl: hubUrl,
            }),
            resolveHubAuth: (url) =>
              url === hubUrl
                ? { token: ingestToken, source: "ephemeral" }
                : { token: null, source: "none" },
            heartbeatIntervalMs: 60_000,
          });

        try {
          // 1. Normal settlement branch omitting targetDivergence (simulating defensive .catch / reverted observed target):
          const turnNormal = storage.acceptInvoke({
            sessionId: "ses_mono_normal_1",
            requestId: "req_mono_normal_1",
            requestHash: "hash-mono-normal-1",
            requestedTarget: {
              harness: "opencode",
              model: "acme/primary",
              effort: "high",
            },
            effortSelection: "explicit",
            workspace: {
              mode: "inherit",
              requestedCwd: dir,
              effectiveCwd: dir,
              keepWorktree: false,
              worktreeRetained: false,
            },
            prompt: "normal monotonic settle",
            archiveMode: "hub",
            archiveHubUrl: hubUrl,
          });
          if (turnNormal.kind !== "accepted") {
            assert.fail(`Expected accepted turnNormal, got ${turnNormal.kind}`);
          }
          storage.updateObservedTarget(
            turnNormal.session.sessionId,
            turnNormal.turn.turnId,
            divergence.observed,
            divergence,
          );
          const settledNormal = storage.settleTurn({
            turnId: turnNormal.turn.turnId,
            status: "failed",
            observedTarget: {
              harnessVersion: "2.4.5",
              provider: "acme",
              model: "acme/primary",
              effort: "high",
            },
            error: {
              code: "unknown",
              message:
                "simulated exception settlement without targetDivergence",
            },
            nativeContextRecoverable: false,
          });
          assert.deepStrictEqual(
            settledNormal.turn.targetDivergence,
            divergence,
          );
          assert.deepStrictEqual(
            storage.getTurn(turnNormal.turn.turnId)?.targetDivergence,
            divergence,
          );

          // 2. Deferred SQLITE_FULL settlement branch omitting targetDivergence -> #projectTurn -> flushDeferredGapsIfSpaceAvailable:
          const turnDeferred = storage.acceptInvoke({
            sessionId: "ses_mono_deferred_1",
            requestId: "req_mono_deferred_1",
            requestHash: "hash-mono-deferred-1",
            requestedTarget: {
              harness: "opencode",
              model: "acme/primary",
              effort: "high",
            },
            effortSelection: "explicit",
            workspace: {
              mode: "inherit",
              requestedCwd: dir,
              effectiveCwd: dir,
              keepWorktree: false,
              worktreeRetained: false,
            },
            prompt: "deferred monotonic settle",
            archiveMode: "hub",
            archiveHubUrl: hubUrl,
          });
          if (turnDeferred.kind !== "accepted") {
            assert.fail(
              `Expected accepted turnDeferred, got ${turnDeferred.kind}`,
            );
          }
          storage.updateObservedTarget(
            turnDeferred.session.sessionId,
            turnDeferred.turn.turnId,
            divergence.observed,
            divergence,
          );

          const rawDb = new DatabaseSync(dbPath);
          try {
            rawDb.exec(`
              CREATE TRIGGER block_mono_te BEFORE INSERT ON transcript_entries
              BEGIN SELECT RAISE(ABORT, 'database or disk is full (SQLITE_FULL)'); END;
              CREATE TRIGGER block_mono_blobs BEFORE INSERT ON transcript_blobs
              BEGIN SELECT RAISE(ABORT, 'database or disk is full (SQLITE_FULL)'); END;
              CREATE TRIGGER block_mono_ms BEFORE INSERT ON milestones
              BEGIN SELECT RAISE(ABORT, 'database or disk is full (SQLITE_FULL)'); END;
              CREATE TRIGGER block_mono_turn_status BEFORE UPDATE OF status ON turns
              BEGIN SELECT RAISE(ABORT, 'database or disk is full (SQLITE_FULL)'); END;
            `);
          } finally {
            rawDb.close();
          }

          const deferredSettle = storage.settleTurn({
            turnId: turnDeferred.turn.turnId,
            status: "failed",
            observedTarget: {
              harnessVersion: "2.4.5",
              provider: "acme",
              model: "acme/primary",
              effort: "high",
            },
            error: {
              code: "unknown",
              message: "simulated SQLITE_FULL catch settlement",
            },
            nativeContextRecoverable: false,
          });
          assert.deepStrictEqual(
            deferredSettle.turn.targetDivergence,
            divergence,
          );
          assert.deepStrictEqual(
            storage.getTurn(turnDeferred.turn.turnId)?.targetDivergence,
            divergence,
          );

          const dropDb = new DatabaseSync(dbPath);
          try {
            dropDb.exec(`
              DROP TRIGGER block_mono_te;
              DROP TRIGGER block_mono_blobs;
              DROP TRIGGER block_mono_ms;
              DROP TRIGGER block_mono_turn_status;
            `);
          } finally {
            dropDb.close();
          }

          storage.flushDeferredGapsIfSpaceAvailable();
          storage.close();

          const reopened = new StarStorage({
            dbPath,
            stateDir: dir,
            nodeId: "node-mono-div-unit",
            minFreeDiskBytes: 1000,
            getAvailableDiskBytes: () => 100_000,
          });
          try {
            assert.deepStrictEqual(
              reopened.getTurn(turnNormal.turn.turnId)?.targetDivergence,
              divergence,
            );
            assert.deepStrictEqual(
              reopened.getTurn(turnDeferred.turn.turnId)?.targetDivergence,
              divergence,
            );

            const batchSnapshot = reopened.readPendingOutboxBatch({
              targetHubUrl: hubUrl,
            });
            if (batchSnapshot === undefined) {
              assert.fail("Expected pending outbox batch snapshot");
            }
            for (const tid of [
              turnNormal.turn.turnId,
              turnDeferred.turn.turnId,
            ]) {
              const turnSnapshots: Extract<
                ArchiveFact,
                { factType: "turn_observation" }
              >[] = batchSnapshot.request.facts.filter(
                (
                  t,
                ): t is Extract<
                  ArchiveFact,
                  { factType: "turn_observation" }
                > =>
                  t.factType === "turn_observation" && t.subject.turnId === tid,
              );
              const firstDivergedIdx = turnSnapshots.findIndex(
                (item) => item.payload.targetDivergence !== undefined,
              );
              assert.ok(turnSnapshots.length >= 2);
              assert.ok(firstDivergedIdx >= 0);
              assert.equal(turnSnapshots.at(-1)?.payload.status, "failed");
              assert.ok(
                turnSnapshots
                  .slice(firstDivergedIdx)
                  .every((item) => item.payload.targetDivergence !== undefined),
              );
            }

            // Deliver via OutboxSyncer, then replay identical batch directly: zero 409 conflicts!
            const syncer = makeSyncer(reopened);
            await syncer.flushOnce({
              includeTelemetry: false,
              respectBackoff: false,
            });
            await syncer.stop();
            const outboxStats = reopened.getStorageAndOutboxStats().outbox;
            assert.equal(outboxStats.lastSyncError, undefined);
            assert.equal(outboxStats.pendingCount, 0);

            const replayRes = await fetch(`${hubUrl}/api/v2/ingest/batch`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${ingestToken}`,
                "content-type": "application/json",
              },
              body: JSON.stringify(batchSnapshot.request),
            });
            assert.equal(replayRes.status, 200);
            const replayBody = (await replayRes.json()) as {
              readonly conflicts: readonly unknown[];
            };
            assert.deepStrictEqual(replayBody.conflicts, []);

            for (const tid of [
              turnNormal.turn.turnId,
              turnDeferred.turn.turnId,
            ]) {
              const hubRes = await fetch(
                `${hubUrl}/api/v2/turns/${encodeURIComponent(tid)}`,
                { headers: { authorization: `Bearer ${readToken}` } },
              );
              assert.equal(hubRes.status, 200);
              const hubBody = (await hubRes.json()) as {
                readonly turn: { readonly targetDivergence?: unknown };
              };
              assert.deepStrictEqual(hubBody.turn.targetDivergence, divergence);
            }
          } finally {
            reopened.close();
          }
        } finally {
          storage.close();
        }
      } finally {
        hubProc.kill("SIGTERM");
        await new Promise((r) => hubProc.once("close", r));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
