import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { fakeHarnessBinPath } from "../support/test-harness.ts";

function makeWorkspace(dir: string): {
  readonly mode: "inherit";
  readonly requestedCwd: string;
  readonly effectiveCwd: string;
  readonly repoRoot: string;
  readonly dirty: {
    readonly staged: boolean;
    readonly unstaged: boolean;
    readonly untrackedProtected: boolean;
    readonly ignoredOnly: boolean;
  };
  readonly keepWorktree: false;
  readonly worktreeRetained: false;
} {
  return {
    mode: "inherit",
    requestedCwd: dir,
    effectiveCwd: dir,
    repoRoot: dir,
    dirty: {
      staged: false,
      unstaged: false,
      untrackedProtected: false,
      ignoredOnly: false,
    },
    keepWorktree: false,
    worktreeRetained: false,
  };
}

void describe("Capacity protection and mid-turn transcript gap degradation", () => {
  void it("rejects new turns below threshold without SQLite writes, allows read/close/sync, and auto-recovers when space returns", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-cap-unit-"));
    const freeBytesFile = path.join(dir, "free-bytes.txt");
    writeFileSync(freeBytesFile, "50000\n", "utf8");

    const storage = new StarStorage({
      dbPath: path.join(dir, "star.db"),
      stateDir: dir,
      nodeId: "node-cap-1",
      minFreeDiskBytes: 10_000,
      testFreeBytesFile: freeBytesFile,
    });

    try {
      const openSession = storage.acceptInvoke({
        sessionId: "ses_cap_hub",
        requestHash: "req_cap_1",
        requestedTarget: { harness: "fake", model: "acme/shared-model" },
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
      writeFileSync(freeBytesFile, "4000\n", "utf8");
      const statsBlocked = storage.getStorageAndOutboxStats();
      assert.equal(statsBlocked.storage.capacityBlocked, true);
      assert.equal(statsBlocked.storage.availableDiskBytes, 4000);

      const rejectedInvoke = storage.acceptInvoke({
        sessionId: "ses_cap_blocked",
        requestHash: "req_cap_blocked",
        requestedTarget: { harness: "fake", model: "acme/shared-model" },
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
      assert.equal(
        storage.listSessions({ allRepos: true, includeClosed: false }).length,
        1,
      );
      const pendingBatch = storage.readPendingOutboxBatch({
        targetHubUrl: "http://hub.example.test",
      });
      assert.ok(pendingBatch !== undefined && pendingBatch.sentRows.length > 0);

      // Restore capacity -> new sends accepted immediately.
      writeFileSync(freeBytesFile, "50000\n", "utf8");
      const recoveredSend = storage.acceptSend({
        sessionId: "ses_cap_hub",
        requestHash: "req_send_ok",
        prompt: "recovered",
      });
      assert.equal(recoveredSend.kind, "accepted");

      storage.settleTurn({
        turnId: recoveredSend.turn.turnId,
        status: "completed",
        resultText: "all good",
        nativeContextRecoverable: true,
      });
      const closed = storage.closeSession("ses_cap_hub");
      assert.equal(closed.kind, "closed");
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("degrades mid-turn transcript writes into missing_gap when capacity exhausts in-flight without failing completed turn or tool calls", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-cap-inflight-"));
    const freeBytesFile = path.join(dir, "free-bytes.txt");
    const gateFile = path.join(dir, "continue-turn.flag");
    const fakeCfgPath = path.join(dir, "fake.json");
    writeFileSync(freeBytesFile, "50000\n", "utf8");
    writeFileSync(
      fakeCfgPath,
      JSON.stringify({
        harnessVersion: "fake-1.0.0",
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
            events: [
              {
                method: "tool/event",
                event: {
                  kind: "tool_call",
                  toolCallId: "tc_big",
                  toolName: "shell",
                  status: "completed",
                  completeness: "complete",
                  outputText: "large-tool-output-".repeat(500),
                },
              },
              {
                method: "item/event",
                event: {
                  kind: "transcript_item",
                  itemKind: "assistant_message",
                  role: "final",
                  contentText: "large-assistant-output-".repeat(500),
                  completeness: "complete",
                },
              },
            ],
            resultText: "final-result-body-".repeat(500),
          },
        ],
      }),
      "utf8",
    );

    const storage = new StarStorage({
      dbPath: path.join(dir, "star.db"),
      stateDir: dir,
      nodeId: "node-inflight-cap",
      minFreeDiskBytes: 10_000,
      testFreeBytesFile: freeBytesFile,
    });
    const coordinator = new DaemonCoordinator({
      storage,
      daemonEnv: {
        ...process.env,
        STAR_TEST_FAKE_HARNESS: fakeHarnessBinPath,
        STAR_TEST_FAKE_HARNESS_CONFIG: fakeCfgPath,
        STAR_MIN_FREE_BYTES: "10000",
        STAR_TEST_FREE_BYTES_FILE: freeBytesFile,
      },
      dbInitMs: 1,
    });

    try {
      const invoked = await coordinator.invoke({
        harness: "fake",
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
      writeFileSync(freeBytesFile, "500\n", "utf8");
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
      // Missing result body must NOT be stored/reported as complete.
      assert.equal(settledTurn.resultText, undefined);

      const detail = coordinator.getTurnDetail(settledTurn.turnId);
      assert.ok(detail !== undefined);
      const tc = detail.toolCalls.find((c) => c.toolCallId === "tc_big");
      assert.ok(tc !== undefined);
      assert.equal(tc.status, "completed");
      assert.equal(tc.completeness, "missing_gap");

      assert.ok(
        detail.transcriptEntries.some(
          (e) => e.kind === "gap" && e.completeness === "missing_gap",
        ),
      );
      assert.equal(
        detail.transcriptEntries.some(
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
        harness: "fake",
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

      writeFileSync(freeBytesFile, "50000\n", "utf8");
      const reopened = await coordinator.invoke({
        harness: "fake",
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
});
