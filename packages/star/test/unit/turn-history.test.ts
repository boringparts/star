import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { ArchiveFact } from "@star/protocol";

import { StarStorage } from "../../src/storage/sqlite.ts";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function createTempStorage(options?: {
  readonly nodeId?: string;
  readonly daemonVersion?: string;
}): {
  readonly dir: string;
  readonly storage: StarStorage;
} {
  const dir = mkdtempSync(path.join(tmpdir(), "star-turn-history-unit-"));
  const storage = new StarStorage({
    dbPath: path.join(dir, "star.db"),
    stateDir: dir,
    nodeId: options?.nodeId ?? "node-turn-history",
    ...(options?.daemonVersion !== undefined
      ? { daemonVersion: options.daemonVersion }
      : {}),
  });
  return { dir, storage };
}

void describe("StarStorage turn_observation daemonVersion, blob hashes, origin filtering, and idempotency", () => {
  void it("persists daemonVersion, emits promptBlobHash and resultBlobHash, strips non-matching dispatchOrigin, and avoids duplicate observations on replay", () => {
    const hubUrl = "http://127.0.0.1:4416";
    const { dir, storage } = createTempStorage({ daemonVersion: "0.2.0" });
    try {
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: dir,
        effectiveCwd: dir,
        repoRoot: dir,
        keepWorktree: false,
        worktreeRetained: false,
      };
      const prompt = "Check turn history invariants";
      const result = "Invariants verified";

      // 1. Local-only origin must be preserved locally on Turn, but stripped from Hub turn_observation facts.
      const accepted = storage.acceptInvoke({
        requestId: "req_th_1",
        requestHash: sha256Hex("req_th_1"),
        requestedTarget: { harness: "mcode", model: "acme/model-1" },
        effortSelection: "harness_default",
        workspace,
        prompt,
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
        dispatchOrigin: {
          sessionId: "ses_local_parent",
          turnId: "trn_local_parent",
          archiveMode: "local_only",
        },
      });
      assert.equal(accepted.kind, "accepted");
      assert.equal(accepted.turn.daemonVersion, "0.2.0");
      assert.deepStrictEqual(accepted.turn.dispatchOrigin, {
        sessionId: "ses_local_parent",
        turnId: "trn_local_parent",
      });

      // Replay with same requestId produces no extra turn or observation.
      const replay = storage.acceptInvoke({
        requestId: "req_th_1",
        requestHash: sha256Hex("req_th_1"),
        requestedTarget: { harness: "mcode", model: "acme/model-1" },
        effortSelection: "harness_default",
        workspace,
        prompt,
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(replay.kind, "replay");
      assert.equal(replay.turn.turnId, accepted.turn.turnId);
      assert.equal(replay.turn.daemonVersion, "0.2.0");

      // Idempotency conflict produces no extra turn or observation.
      const conflict = storage.acceptInvoke({
        requestId: "req_th_1",
        requestHash: sha256Hex("different-request"),
        requestedTarget: { harness: "mcode", model: "acme/model-1" },
        effortSelection: "harness_default",
        workspace,
        prompt: "different prompt",
        archiveMode: "hub",
        archiveHubUrl: hubUrl,
      });
      assert.equal(conflict.kind, "conflict");

      // Settle turn with result.
      storage.settleTurn({
        turnId: accepted.turn.turnId,
        status: "completed",
        resultText: result,
        observedTarget: {
          provider: "acme",
          model: "acme/model-1",
          harnessVersion: "2.3.4",
          nativeSessionId: "nat_1",
        },
        nativeContextRecoverable: true,
      });

      // listTurnsPage also exposes daemonVersion.
      const listed = storage.listTurnsPage({
        sessionId: accepted.session.sessionId,
      });
      assert.equal(listed.ok, true);
      assert.equal(listed.items.length, 1);
      assert.equal(listed.items[0]?.daemonVersion, "0.2.0");

      // Same-hub origin must be kept in turn_observation.
      const secondTurn = storage.acceptSend({
        sessionId: accepted.session.sessionId,
        requestId: "req_th_2",
        requestHash: sha256Hex("req_th_2"),
        prompt: "second turn prompt",
        dispatchOrigin: {
          sessionId: "ses_hub_parent",
          turnId: "trn_hub_parent",
          archiveMode: "hub",
          archiveHubUrl: hubUrl,
        },
      });
      assert.equal(secondTurn.kind, "accepted");
      assert.equal(secondTurn.turn.daemonVersion, "0.2.0");

      // Cross-hub origin must be stripped from turn_observation.
      storage.settleTurn({
        turnId: secondTurn.turn.turnId,
        status: "failed",
        error: { code: "harness_error", message: "boom" },
      });
      const thirdTurn = storage.acceptSend({
        sessionId: accepted.session.sessionId,
        requestId: "req_th_3",
        requestHash: sha256Hex("req_th_3"),
        prompt: "third turn prompt",
        dispatchOrigin: {
          sessionId: "ses_other_hub_parent",
          turnId: "trn_other_hub_parent",
          archiveMode: "hub",
          archiveHubUrl: "http://127.0.0.1:9999",
        },
      });
      assert.equal(thirdTurn.kind, "accepted");

      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: hubUrl,
        maxItems: 200,
      });
      assert.ok(batch !== undefined);

      const t1Facts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
          f.factType === "turn_observation" &&
          f.subject.turnId === accepted.turn.turnId,
      );
      assert.equal(t1Facts.length, 2);
      assert.equal(t1Facts[0]?.payload.status, "running");
      assert.equal(t1Facts[0]?.payload.daemonVersion, "0.2.0");
      assert.equal(t1Facts[0]?.payload.promptBlobHash, sha256Hex(prompt));
      assert.equal(t1Facts[0]?.payload.resultBlobHash, undefined);
      assert.equal(t1Facts[0]?.payload.dispatchOrigin, undefined);

      assert.equal(t1Facts[1]?.payload.status, "completed");
      assert.equal(t1Facts[1]?.payload.daemonVersion, "0.2.0");
      assert.equal(t1Facts[1]?.payload.promptBlobHash, sha256Hex(prompt));
      assert.equal(t1Facts[1]?.payload.resultBlobHash, sha256Hex(result));
      assert.equal(t1Facts[1]?.payload.dispatchOrigin, undefined);

      // No argv, credentials, env dumps, or raw harness response copies.
      for (const fact of t1Facts) {
        const keys = Object.keys(fact.payload);
        assert.equal(keys.includes("argv"), false);
        assert.equal(keys.includes("env"), false);
        assert.equal(keys.includes("credentials"), false);
        assert.equal(keys.includes("rawResponse"), false);
      }

      const t2Facts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
          f.factType === "turn_observation" &&
          f.subject.turnId === secondTurn.turn.turnId,
      );
      assert.equal(t2Facts.length, 2);
      assert.deepStrictEqual(t2Facts[0]?.payload.dispatchOrigin, {
        sessionId: "ses_hub_parent",
        turnId: "trn_hub_parent",
      });

      const t3Facts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
          f.factType === "turn_observation" &&
          f.subject.turnId === thirdTurn.turn.turnId,
      );
      assert.equal(t3Facts.length, 1);
      assert.equal(t3Facts[0]?.payload.dispatchOrigin, undefined);
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
