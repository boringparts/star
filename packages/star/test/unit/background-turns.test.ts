import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, type TestContext } from "node:test";

import { StarStorage } from "../../src/storage/sqlite.ts";

const hubUrl = "http://127.0.0.1:4416";

function startTurn(t: TestContext) {
  const stateDir = mkdtempSync(path.join(tmpdir(), "star-background-"));
  const options = {
    stateDir,
    dbPath: path.join(stateDir, "star.sqlite"),
    nodeId: "node-background",
    daemonVersion: "0.2.1",
  };
  const storage = new StarStorage(options);
  t.after(() => {
    storage.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const accepted = storage.acceptInvoke({
    requestHash: "background",
    requestedTarget: { harness: "opencode", model: "provider/model" },
    effortSelection: "harness_default",
    workspace: {
      mode: "inherit",
      requestedCwd: stateDir,
      effectiveCwd: stateDir,
      keepWorktree: false,
      worktreeRetained: false,
    },
    prompt: "Run command",
    archiveMode: "hub",
    archiveHubUrl: hubUrl,
  });
  assert.equal(accepted.kind, "accepted");
  const { sessionId, turnId } = accepted.turn;
  storage.attachTurnWorkerProcess(turnId, 1001, 1001, { startTicks: 321 });
  storage.markTurnDispatchConfirmed(turnId, "native-prompt");
  const outcome = {
    turnId,
    status: "completed",
    observedTarget: { nativeSessionId: "original", harnessVersion: "2.7.0" },
    resultText: "waiting",
    nativeContextRecoverable: true,
  } as const;
  return { storage, options, sessionId, turnId, outcome };
}

void it("delivers the original reply while preserving worker ownership for a linked background turn without another prompt", (t) => {
  const { storage, sessionId, turnId, outcome } = startTurn(t);
  const { session, turn, backgroundTurn } = storage.settleTurn(outcome, {
    startBackgroundTurn: true,
  });
  assert.equal(turn.resultText, "waiting");
  assert.equal(turn.replyDeliveryStatus, "delivered");
  assert.equal(session.summaryStatus, "running");
  assert.ok(backgroundTurn);
  assert.equal(session.latestTurnId, backgroundTurn.turnId);
  assert.equal(backgroundTurn.backgroundOfTurnId, turnId);
  assert.equal(backgroundTurn.turnSeq, 2);
  assert.equal(backgroundTurn.startedAt, turn.endedAt);
  assert.equal(backgroundTurn.promptText, undefined);
  assert.equal(backgroundTurn.dispatchOrigin, undefined);
  assert.deepEqual(backgroundTurn.observedTarget, outcome.observedTarget);
  const parent = storage.getTurnOwnership(turnId);
  assert.ok(parent);
  const { promptText: _prompt, nativeTurnId: _native, ...worker } = parent;
  assert.deepEqual(storage.getTurnOwnership(backgroundTurn.turnId), {
    ...worker,
    status: "running",
    turnId: backgroundTurn.turnId,
    turnSeq: 2,
  });
  const replay = storage.settleTurn(outcome, { startBackgroundTurn: true });
  assert.equal(replay.changed, false);
  assert.equal(replay.backgroundTurn, undefined);
  assert.equal(replay.session.turnCount, 2);
  const turns = storage.listTurnsPage({ sessionId });
  assert.ok(turns.ok);
  assert.equal(turns.items[1]?.backgroundOfTurnId, turnId);
  assert.equal(turns.items[1]?.hasPromptText, false);
  const transcript = storage.listTranscriptPage({
    scope: "session",
    sessionId,
  });
  assert.ok(transcript.ok);
  assert.equal(
    transcript.page.items.filter((e) => e.kind === "user_prompt").length,
    1,
  );
  const batch = storage.readPendingOutboxBatch({ targetHubUrl: hubUrl });
  const observation = batch?.request.facts.find(
    (f) =>
      f.factType === "turn_observation" &&
      f.subject.turnId === backgroundTurn.turnId,
  );
  assert.equal(observation?.factType, "turn_observation");
  assert.equal(Object.hasOwn(observation.payload, "backgroundOfTurnId"), false);
  assert.equal(observation.payload.promptBlobHash, undefined);
  const milestone = batch?.request.facts.find(
    (f) =>
      f.factType === "milestone" && f.subject.turnId === backgroundTurn.turnId,
  );
  assert.equal(milestone?.factType, "milestone");
  assert.ok(milestone.payload.summary.includes(turnId));
  storage.settleTurn({
    ...outcome,
    turnId: backgroundTurn.turnId,
    resultText: "ready",
  });
  assert.deepEqual(storage.getTurn(turnId), turn);
  assert.equal(storage.getSession(sessionId)?.summaryStatus, "idle");
  const next = storage.acceptSend({
    sessionId,
    requestHash: "again",
    prompt: "Next",
  });
  assert.equal(next.kind, "accepted");
  assert.equal(next.turn.turnSeq, 3);
});

void it("keeps the original worker active on a failed handoff and can retry on a pre-existing generation 3 database", (t) => {
  const { storage, options, sessionId, turnId, outcome } = startTurn(t);
  storage.close();
  const db = new DatabaseSync(options.dbPath);
  try {
    db.exec(`
      ALTER TABLE turns DROP COLUMN background_of_turn_id;
      CREATE TRIGGER no_space BEFORE INSERT ON turns BEGIN
        SELECT RAISE(ABORT, 'SQLITE_FULL: database or disk is full');
      END;
    `);
    const reopened = new StarStorage(options);
    try {
      const settle = () =>
        reopened.settleTurn(outcome, { startBackgroundTurn: true });
      assert.throws(settle, /SQLITE_FULL/u);
      assert.equal(reopened.getActiveTurnForSession(sessionId)?.turnId, turnId);
      assert.equal(reopened.getTurn(turnId)?.replyDeliveryStatus, "pending");
      db.exec("DROP TRIGGER no_space");
      const result = settle();
      assert.equal(result.backgroundTurn?.backgroundOfTurnId, turnId);
      assert.equal(result.session.turnCount, 2);
      assert.equal(result.turn.resultText, "waiting");
    } finally {
      reopened.close();
    }
  } finally {
    db.close();
  }
});
