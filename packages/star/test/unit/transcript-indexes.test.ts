import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";

import { StarStorage } from "../../src/storage/sqlite.ts";

function startTurn(storage: StarStorage, stateDir: string, prompt: string) {
  const result = storage.acceptInvoke({
    requestHash: prompt,
    requestedTarget: { harness: "fake", model: "demo" },
    effortSelection: "harness_default",
    workspace: {
      mode: "inherit",
      requestedCwd: stateDir,
      effectiveCwd: stateDir,
      keepWorktree: false,
      worktreeRetained: false,
    },
    prompt,
    archiveMode: "local_only",
  });
  assert.equal(result.kind, "accepted");
  return result.turn;
}

void it("folds repeated deltas and checks gaps without scanning unrelated history or deleting shared content", (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "star-fold-"));
  const dbPath = path.join(stateDir, "star.sqlite");
  const storage = new StarStorage({ stateDir, dbPath, nodeId: "node-fold" });
  const db = new DatabaseSync(dbPath, { readOnly: true });
  t.after(() => {
    db.close();
    storage.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const other = startTurn(storage, stateDir, "A");
  const current = startTurn(storage, stateDir, "B");
  const item = {
    sessionId: current.sessionId,
    turnId: current.turnId,
    source: "harness",
    harness: "fake",
    kind: "assistant_message",
    nativeItemId: "msg",
  } as const;
  for (const contentText of ["A", "C", "C"]) {
    storage.appendTranscriptEntry({
      ...item,
      role: "delta",
      contentText,
      completeness: "unknown",
    });
  }

  // Inspect SQLite's plans for the statements the storage API actually executes.
  const prepared = t.mock.method(DatabaseSync.prototype, "prepare");
  const final = storage.appendTranscriptEntry({
    ...item,
    role: "final",
    contentText: "ACC",
    completeness: "complete",
  });
  assert.equal(final.collapsed, true);
  assert.equal(storage.getTranscriptRecord(final.entryId)?.contentText, "ACC");
  assert.equal(storage.getTurn(other.turnId)?.promptText, "A");
  storage.markTurnDispatchUncertain({
    turnId: item.turnId,
    unknownReason: "adapter_stream_disconnected",
    unknownDetail: "stream closed",
  });
  assert.equal(
    storage.getSessionStatus(item.sessionId)?.transcriptGapsCount,
    1,
  );
  const stats = storage.getStorageAndOutboxStats(null);
  assert.equal(stats.storage.blobBytes, 5);
  assert.equal(stats.transcriptGapsCount, 1);

  const statements = prepared.mock.calls.map((call) =>
    call.arguments[0].trim(),
  );
  prepared.mock.restore();
  const prune = statements.find((sql) =>
    sql.startsWith("DELETE FROM transcript_blobs"),
  );
  assert.ok(prune);
  const plan = db
    .prepare("EXPLAIN QUERY PLAN " + prune)
    .all("C")
    .map((row) => row.detail)
    .join("\n");
  assert.doesNotMatch(plan, /\bSCAN\b/u);
  const gapQueries = statements.filter(
    (sql) => sql.startsWith("SELECT") && sql.includes("missing_gap"),
  );
  assert.equal(gapQueries.length, 3);
  for (const sql of gapQueries) {
    const detail = db.prepare("EXPLAIN QUERY PLAN " + sql).get()?.detail;
    assert.match(
      String(detail),
      sql.includes("?")
        ? /^SEARCH .* USING .*INDEX idx_transcript_gap_/u
        : /^SCAN .* USING .*INDEX idx_transcript_gap_/u,
    );
  }
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

void it("can read an existing database when a new index exhausts SQLite pages and retries on reopen", (t) => {
  const stateDir = mkdtempSync(path.join(tmpdir(), "star-upgrade-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const dbPath = path.join(stateDir, "star.sqlite");
  const options = { stateDir, dbPath, nodeId: "node-upgrade" };
  const original = new StarStorage(options);
  const { turnId } = startTurn(original, stateDir, "before upgrade");
  original.close();
  const db = new DatabaseSync(dbPath);
  db.exec("DROP INDEX idx_transcript_blob; VACUUM");
  db.close();
  const plan = () => {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = reader
        .prepare(
          "EXPLAIN QUERY PLAN SELECT 1 FROM transcript_entries WHERE blob_hash = ?",
        )
        .get();
      return String(row?.detail);
    } finally {
      reader.close();
    }
  };

  // max_page_count is connection-local. Limit the next opener to the allocated pages.
  t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      this.exec("PRAGMA max_page_count = 1");
      this.exec(sql);
    },
    { times: 1 },
  );
  const degraded = new StarStorage(options);
  assert.equal(degraded.getTurn(turnId)?.promptText, "before upgrade");
  degraded.close();
  assert.match(plan(), /^SCAN /u);

  const upgraded = new StarStorage(options);
  assert.equal(upgraded.getTurn(turnId)?.promptText, "before upgrade");
  upgraded.close();
  assert.match(plan(), /^SEARCH /u);
});
