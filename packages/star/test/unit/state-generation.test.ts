import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { LOCAL_IPC_PROTOCOL_VERSION } from "@star/protocol";

import { executeConfigureNode } from "../../src/client/configure-node.ts";
import { StarClientError } from "../../src/client/errors.ts";
import {
  DaemonRpcError,
  ensureDaemonClient,
  inspectNodeInitialization,
  probeDaemonStatus,
  stopRunningDaemon,
} from "../../src/rpc/ensure-daemon.ts";
import {
  ensureNodeIdentityAnchor,
  ensurePersistedNodeId,
  readNodeConfig,
  readNodeIdentityAnchor,
} from "../../src/shared/node-config.ts";
import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  inspectStateDirGeneration,
  LEGACY_STATE_DIR_UNSUPPORTED,
  STATE_DIR_GENERATION_MISMATCH,
  StateGenerationError,
  UPGRADE_ORDER_HINT,
} from "../../src/shared/state-generation.ts";
import { inspectWorktreesDirOwnership } from "../../src/shared/worktree-owner.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  createStarTicketsClient,
  isStarTicketsError,
} from "../../src/tickets/index.ts";

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function snapshotDir(rootDir: string): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).toSorted(
      (a, b) => a.name.localeCompare(b.name),
    )) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      const st = lstatSync(full);
      if (st.isDirectory()) {
        result[rel] = "<dir>";
        walk(full);
      } else if (st.isFile()) {
        result[rel] = sha256File(full);
      } else if (st.isSymbolicLink()) {
        result[rel] = "<symlink>";
      }
    }
  };
  walk(rootDir);
  return result;
}

function finalizeOptionalWal(
  db: DatabaseSync,
  dbPath: string,
  leaveUncheckpointedWal: boolean,
): void {
  if (leaveUncheckpointedWal) {
    // Capture WAL bytes before close() checkpoints them, then restore main+WAL without -shm.
    const mainBytes = readFileSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walBytes = existsSync(walPath) ? readFileSync(walPath) : undefined;
    db.close();
    if (walBytes !== undefined && walBytes.byteLength > 0) {
      writeFileSync(dbPath, mainBytes);
      writeFileSync(walPath, walBytes);
      rmSync(`${dbPath}-shm`, { force: true });
    }
    return;
  }
  db.close();
}

function createLegacyStarSqlite(
  dbPath: string,
  generation: "1" | "2" = "1",
  leaveUncheckpointedWal = false,
): void {
  const db = new DatabaseSync(dbPath);
  if (generation === "1") {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO node_meta (key, value) VALUES ('schema_version', '1');
      INSERT INTO node_meta (key, value) VALUES ('node_id', 'legacy-node-020');
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        node_id TEXT NOT NULL
      ) STRICT;
      INSERT INTO sessions (session_id, node_id) VALUES ('ses_legacy_1', 'legacy-node-020');
    `);
  } else {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO node_meta (key, value) VALUES ('storage_generation', '2');
      INSERT INTO node_meta (key, value) VALUES ('schema_version', '2');
      INSERT INTO node_meta (key, value) VALUES ('node_id', 'dev-v2-node');
      CREATE TABLE outbox (
        outbox_seq INTEGER PRIMARY KEY AUTOINCREMENT,
        target_hub_url TEXT NOT NULL,
        fact_kind TEXT NOT NULL,
        fact_id TEXT NOT NULL,
        fact_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO outbox (target_hub_url, fact_kind, fact_id, fact_hash, payload_json, created_at)
      VALUES ('http://127.0.0.1:4310', 'session_state', 'fct_dev2_1', 'hash_dev2', '{}', '2026-12-20T00:00:00.000Z');
      CREATE TABLE hub_acked_blobs (
        target_hub_url TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        acked_at TEXT NOT NULL,
        PRIMARY KEY (target_hub_url, blob_hash)
      ) STRICT;
      INSERT INTO hub_acked_blobs VALUES ('http://127.0.0.1:4310', 'blob_dev2_1', '2026-12-20T00:00:00.000Z');
    `);
  }
  finalizeOptionalWal(db, dbPath, leaveUncheckpointedWal);
}

function createGen2TicketsSqlite(
  dbPath: string,
  leaveUncheckpointedWal = false,
): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE tickets_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT INTO tickets_meta (key, value) VALUES ('storage_generation', '2');
    INSERT INTO tickets_meta (key, value) VALUES ('schema_version', '1');
    CREATE TABLE ticket_graphs (
      ticket_graph_id TEXT PRIMARY KEY,
      latest_tickets_dir TEXT NOT NULL,
      latest_completed_statuses_json TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    INSERT INTO ticket_graphs VALUES ('tg_dev2', 'issues', '["resolved"]', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
  `);
  finalizeOptionalWal(db, dbPath, leaveUncheckpointedWal);
}

function createSampleValidProject(projectDir: string): {
  readonly configPath: string;
  readonly ticketPath: string;
} {
  const issuesDir = path.join(projectDir, "issues");
  mkdirSync(issuesDir, { recursive: true });
  const configPath = path.join(projectDir, "star-tickets.json");
  writeFileSync(
    configPath,
    `${JSON.stringify(
      {
        format: "star-ticket-graph",
        schemaVersion: 1,
        ticketGraphId: "tg_valid_project",
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const ticketPath = path.join(issuesDir, "01-sample.md");
  writeFileSync(
    ticketPath,
    `---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Sample ticket\n\nBody.\n`,
    "utf8",
  );
  return { configPath, ticketPath };
}

function makeSampleDiagnostics(nodeId: string, observedAt: string) {
  return {
    nodeId,
    pid: 1234,
    startedAt: observedAt,
    observedAt,
    observedCwd: "/repo",
    tracingEnabled: false,
    workerPool: { hits: 0, misses: 0, evictions: 0, managedProcesses: [] },
    phaseTimingsMs: {},
    storage: { dbBytes: 128, blobBytes: 0, capacityBlocked: false },
    outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
    harnesses: [],
    transcriptGapsCount: 0,
  };
}

void describe("node state generation isolation", () => {
  void it("uses LOCAL_IPC_PROTOCOL_VERSION 5 and defaults state dir to <xdgData>/star-v3", () => {
    assert.equal(LOCAL_IPC_PROTOCOL_VERSION, 5);

    const withXdg = resolveStarPaths(
      { XDG_DATA_HOME: "/tmp/custom-xdg-data" },
      "/home/tester",
      "linux",
      1000,
    );
    assert.equal(withXdg.stateDir, "/tmp/custom-xdg-data/star-v3");
    assert.equal(
      withXdg.worktreesDir,
      "/tmp/custom-xdg-data/star-v3/worktrees",
    );

    const withoutXdg = resolveStarPaths({}, "/home/tester", "linux", 1000);
    assert.equal(withoutXdg.stateDir, "/home/tester/.local/share/star-v3");
  });

  void it("writes schemaVersion 3, storage_generation 3, and PRAGMA user_version 3 on fresh node state and tickets.sqlite", async () => {
    const root = path.join(
      tmpdir(),
      `star-gen3-fresh-${String(process.pid)}-${String(Date.now())}`,
    );
    const dir = path.join(root, "state");
    const projectDir = path.join(root, "project");
    try {
      assert.deepEqual(inspectStateDirGeneration(dir), { status: "fresh" });
      assert.equal(existsSync(dir), false);

      mkdirSync(dir, { recursive: true });
      const anchor = ensureNodeIdentityAnchor(dir, "node-gen3");
      assert.equal(anchor.kind, "ok");
      if (anchor.kind === "ok") {
        assert.equal(anchor.identity.schemaVersion, 3);
      }

      const config = ensurePersistedNodeId(dir, "node-gen3");
      assert.equal(config.kind, "ok");
      if (config.kind === "ok") {
        assert.equal(config.config.schemaVersion, 3);
      }

      const dbPath = path.join(dir, "star.sqlite");
      const storage1 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-gen3",
      });
      storage1.close();

      const rawProbe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = rawProbe
          .prepare("SELECT key, value FROM node_meta ORDER BY key")
          .all() as { key: string; value: string }[];
        const meta = new Map(rows.map((r) => [r.key, r.value]));
        assert.equal(meta.get("storage_generation"), "3");
        assert.equal(meta.get("schema_version"), "3");
        const uv = rawProbe.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        assert.equal(uv.user_version, 3);
      } finally {
        rawProbe.close();
      }

      // Initialize a local ticket graph into the same fresh gen 3 state dir.
      mkdirSync(projectDir, { recursive: true });
      const ticketsClient = createStarTicketsClient({
        cwd: projectDir,
        stateDir: dir,
        env: { PATH: process.env.PATH, HOME: root },
      });
      await ticketsClient.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const ticketsProbe = new DatabaseSync(path.join(dir, "tickets.sqlite"), {
        readOnly: true,
      });
      try {
        const rows = ticketsProbe
          .prepare("SELECT key, value FROM tickets_meta ORDER BY key")
          .all() as { key: string; value: string }[];
        const meta = new Map(rows.map((r) => [r.key, r.value]));
        assert.equal(meta.get("storage_generation"), "3");
        assert.equal(meta.get("schema_version"), "2");
        const uv = ticketsProbe.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        assert.equal(uv.user_version, 3);
      } finally {
        ticketsProbe.close();
      }

      assert.equal(inspectStateDirGeneration(dir).status, "current_v3");

      // Reopening current generation succeeds and reads back nodeId.
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-gen3",
      });
      assert.equal(storage2.nodeId, "node-gen3");
      assert.equal(storage2.wasNodeInitializedBeforeOpen, true);
      storage2.close();

      assert.equal(readNodeIdentityAnchor(dir).kind, "ok");
      assert.equal(readNodeConfig(dir).kind, "ok");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("detects every 0.2.0 (gen 1) and 9ee7329 (gen 2) marker including tickets.sqlite-only, last-diagnostics.json, and unknown versions read-only", () => {
    const root = path.join(
      tmpdir(),
      `star-gen-legacy-${String(process.pid)}-${String(Date.now())}`,
    );
    try {
      // 1. node-identity.json schemaVersion 1 & 2
      for (const ver of [1, 2] as const) {
        const idDir = path.join(root, `legacy-id-v${String(ver)}`);
        mkdirSync(idDir, { recursive: true });
        writeFileSync(
          path.join(idDir, "node-identity.json"),
          JSON.stringify({
            schemaVersion: ver,
            nodeId: "old-node",
            initializedAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        const snap = snapshotDir(idDir);
        assert.equal(
          inspectStateDirGeneration(idDir).status,
          "legacy_unsupported",
        );
        assert.deepEqual(snapshotDir(idDir), snap);
      }

      // 2. config.json schemaVersion 1 & 2
      for (const ver of [1, 2] as const) {
        const cfgDir = path.join(root, `legacy-cfg-v${String(ver)}`);
        mkdirSync(cfgDir, { recursive: true });
        writeFileSync(
          path.join(cfgDir, "config.json"),
          JSON.stringify(
            ver === 1
              ? {
                  schemaVersion: 1,
                  defaultHubUrl: null,
                  hubs: {},
                  updatedAt: "2026-01-01T00:00:00.000Z",
                }
              : {
                  schemaVersion: 2,
                  hub: null,
                  paused: false,
                  updatedAt: "2026-12-20T00:00:00.000Z",
                },
          ),
        );
        const snap = snapshotDir(cfgDir);
        assert.equal(
          inspectStateDirGeneration(cfgDir).status,
          "legacy_unsupported",
        );
        assert.deepEqual(snapshotDir(cfgDir), snap);
      }

      // 3. last-diagnostics.json unversioned (0.2.0) & schemaVersion 2 (9ee7329)
      const diagUnverDir = path.join(root, "legacy-diag-unver");
      mkdirSync(diagUnverDir, { recursive: true });
      writeFileSync(
        path.join(diagUnverDir, "last-diagnostics.json"),
        JSON.stringify(
          makeSampleDiagnostics("old-node", "2026-01-01T00:00:00.000Z"),
        ),
      );
      const diagUnverSnap = snapshotDir(diagUnverDir);
      assert.equal(
        inspectStateDirGeneration(diagUnverDir).status,
        "legacy_unsupported",
      );
      assert.deepEqual(snapshotDir(diagUnverDir), diagUnverSnap);

      const diagV2Dir = path.join(root, "legacy-diag-v2");
      mkdirSync(diagV2Dir, { recursive: true });
      writeFileSync(
        path.join(diagV2Dir, "last-diagnostics.json"),
        JSON.stringify({
          schemaVersion: 2,
          nodeId: "dev-v2-node",
          byCwd: {},
        }),
      );
      const diagV2Snap = snapshotDir(diagV2Dir);
      assert.equal(
        inspectStateDirGeneration(diagV2Dir).status,
        "legacy_unsupported",
      );
      assert.deepEqual(snapshotDir(diagV2Dir), diagV2Snap);

      // 4. star.sqlite gen 1 & gen 2 (cleanly closed & uncheckpointed -wal without -shm)
      for (const gen of ["1", "2"] as const) {
        for (const withWal of [false, true]) {
          const dbDir = path.join(
            root,
            `legacy-db-gen${gen}-${withWal ? "wal" : "clean"}`,
          );
          mkdirSync(dbDir, { recursive: true });
          createLegacyStarSqlite(path.join(dbDir, "star.sqlite"), gen, withWal);
          const snap = snapshotDir(dbDir);
          assert.equal(
            inspectStateDirGeneration(dbDir).status,
            "legacy_unsupported",
          );
          assert.deepEqual(snapshotDir(dbDir), snap);
        }
      }

      // 5. tickets.sqlite-only gen 2 state dir (cleanly closed & uncheckpointed -wal without -shm)
      for (const withWal of [false, true]) {
        const tDir = path.join(
          root,
          `legacy-tickets-only-${withWal ? "wal" : "clean"}`,
        );
        mkdirSync(tDir, { recursive: true });
        createGen2TicketsSqlite(path.join(tDir, "tickets.sqlite"), withWal);
        const snap = snapshotDir(tDir);
        assert.equal(
          inspectStateDirGeneration(tDir).status,
          "legacy_unsupported",
        );
        assert.deepEqual(snapshotDir(tDir), snap);
      }

      // 6. worktrees/.star-worktree-owner.json schemaVersion 1 & 2 (both stateDir probe and ownership check)
      for (const ver of [1, 2] as const) {
        const wtStateDir = path.join(root, `legacy-wt-v${String(ver)}`);
        const wtDir = path.join(wtStateDir, "worktrees");
        mkdirSync(wtDir, { recursive: true });
        writeFileSync(
          path.join(wtDir, ".star-worktree-owner.json"),
          JSON.stringify({
            schemaVersion: ver,
            stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
            stateDirRealpath: wtStateDir,
            nodeId: "old-node",
            createdAt: "2026-01-01T00:00:00.000Z",
          }),
        );
        const snap = snapshotDir(wtStateDir);
        assert.equal(
          inspectStateDirGeneration(wtStateDir).status,
          "legacy_unsupported",
        );
        const own = inspectWorktreesDirOwnership({
          worktreesDir: wtDir,
          ownership: { stateDir: wtStateDir, nodeId: "new-node" },
        });
        assert.equal(own.status, "conflict");
        if (own.status === "conflict") {
          assert.equal(own.code, LEGACY_STATE_DIR_UNSUPPORTED);
        }
        assert.deepEqual(snapshotDir(wtStateDir), snap);
      }

      // 7. Unknown high schemaVersion on JSON markers and SQLite -> generation_mismatch
      const futureJsonDir = path.join(root, "future-json");
      mkdirSync(futureJsonDir, { recursive: true });
      writeFileSync(
        path.join(futureJsonDir, "config.json"),
        JSON.stringify({ schemaVersion: 99 }),
      );
      const futureJsonSnap = snapshotDir(futureJsonDir);
      assert.equal(
        inspectStateDirGeneration(futureJsonDir).status,
        "generation_mismatch",
      );
      assert.deepEqual(snapshotDir(futureJsonDir), futureJsonSnap);

      const badTypeJsonDir = path.join(root, "bad-type-json");
      mkdirSync(badTypeJsonDir, { recursive: true });
      writeFileSync(
        path.join(badTypeJsonDir, "node-identity.json"),
        JSON.stringify({ schemaVersion: "3" }),
      );
      assert.equal(
        inspectStateDirGeneration(badTypeJsonDir).status,
        "generation_mismatch",
      );

      const futureDir = path.join(root, "future-db");
      mkdirSync(futureDir, { recursive: true });
      const futureDb = new DatabaseSync(path.join(futureDir, "star.sqlite"));
      futureDb.exec(`
        CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO node_meta (key, value) VALUES ('storage_generation', '99');
      `);
      futureDb.close();
      const futureSnap = snapshotDir(futureDir);
      assert.equal(
        inspectStateDirGeneration(futureDir).status,
        "generation_mismatch",
      );
      assert.deepEqual(snapshotDir(futureDir), futureSnap);

      const futureTicketsDir = path.join(root, "future-tickets");
      mkdirSync(futureTicketsDir, { recursive: true });
      const futureTicketsDb = new DatabaseSync(
        path.join(futureTicketsDir, "tickets.sqlite"),
      );
      futureTicketsDb.exec(`
        CREATE TABLE tickets_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO tickets_meta (key, value) VALUES ('storage_generation', '99'), ('schema_version', '2');
      `);
      futureTicketsDb.close();
      const futureTicketsSnap = snapshotDir(futureTicketsDir);
      assert.equal(
        inspectStateDirGeneration(futureTicketsDir).status,
        "generation_mismatch",
      );
      assert.deepEqual(snapshotDir(futureTicketsDir), futureTicketsSnap);

      // 8. Symlinked legacy marker is not followed blindly
      const symDir = path.join(root, "sym-dir");
      mkdirSync(symDir, { recursive: true });
      symlinkSync(
        path.join(root, "legacy-id-v2", "node-identity.json"),
        path.join(symDir, "node-identity.json"),
      );
      assert.equal(inspectStateDirGeneration(symDir).status, "fresh");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("blocks ticket history/write operations before touching project Markdown on legacy gen 2 tickets.sqlite-only dir, while check/list keep reading", async () => {
    const root = path.join(
      tmpdir(),
      `star-gen-tickets-guard-${String(process.pid)}-${String(Date.now())}`,
    );
    const legacyStateDir = path.join(root, "legacy-tickets-only");
    const newProjectDir = path.join(root, "new-project");
    const existingProjectDir = path.join(root, "existing-project");
    try {
      mkdirSync(legacyStateDir, { recursive: true });
      createGen2TicketsSqlite(path.join(legacyStateDir, "tickets.sqlite"));
      const stateSnap = snapshotDir(legacyStateDir);

      mkdirSync(newProjectDir, { recursive: true });
      const existing = createSampleValidProject(existingProjectDir);
      const projectSnap = snapshotDir(existingProjectDir);

      const env = {
        PATH: process.env.PATH,
        HOME: root,
        STAR_STATE_DIR: legacyStateDir,
      };
      const newClient = createStarTicketsClient({ cwd: newProjectDir, env });
      const existingClient = createStarTicketsClient({
        cwd: existingProjectDir,
        env,
      });

      // Pure project read-only operations ignore stateDir and still read valid project Markdown.
      const checkRes = await existingClient.checkGraph();
      assert.equal(checkRes.ok, true);
      const listRes = await existingClient.listTickets();
      assert.equal(listRes.items.length, 1);
      assert.equal(listRes.items[0]?.id, "01");

      // init aborts BEFORE writing star-tickets.json.
      await assert.rejects(
        newClient.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        }),
        (err: unknown) =>
          isStarTicketsError(err) &&
          err.category === "state_conflict" &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED,
      );
      assert.equal(
        existsSync(path.join(newProjectDir, "star-tickets.json")),
        false,
      );

      // status / deps / sync / history abort BEFORE modifying Markdown or swallowing into historyGap.
      await assert.rejects(
        existingClient.updateTicketStatus({
          ticketIds: ["01"],
          status: "resolved",
        }),
        (err: unknown) =>
          isStarTicketsError(err) &&
          err.category === "state_conflict" &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED,
      );
      await assert.rejects(
        existingClient.updateTicketDeps({
          ticketId: "01",
          blockedBy: [],
        }),
        (err: unknown) =>
          isStarTicketsError(err) &&
          err.category === "state_conflict" &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED,
      );
      await assert.rejects(
        existingClient.syncGraph(),
        (err: unknown) =>
          isStarTicketsError(err) &&
          err.category === "state_conflict" &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED,
      );
      await assert.rejects(
        existingClient.listHistory(),
        (err: unknown) =>
          isStarTicketsError(err) &&
          err.category === "state_conflict" &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED,
      );

      assert.deepEqual(snapshotDir(existingProjectDir), projectSnap);
      assert.deepEqual(snapshotDir(legacyStateDir), stateSnap);
      assert.match(readFileSync(existing.ticketPath, "utf8"), /status: "open"/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("blocks StarStorage, RPC probes, configureNode, and daemon entry on legacy gen 2 state with zero side effects", async () => {
    const root = path.join(
      tmpdir(),
      `star-gen-block-${String(process.pid)}-${String(Date.now())}`,
    );
    try {
      const legacyDir = path.join(root, "legacy-state");
      mkdirSync(path.join(legacyDir, "worktrees", "repo-1", "ses_old"), {
        recursive: true,
      });
      writeFileSync(
        path.join(legacyDir, "node-identity.json"),
        JSON.stringify({
          schemaVersion: 2,
          nodeId: "dev-v2-node",
          initializedAt: "2026-12-20T00:00:00.000Z",
        }),
      );
      writeFileSync(
        path.join(legacyDir, "config.json"),
        JSON.stringify({
          schemaVersion: 2,
          nodeId: "dev-v2-node",
          hub: {
            url: "http://127.0.0.1:4310",
            ingestToken: "dev-v2-tok",
            updatedAt: "2026-12-20T00:00:00.000Z",
          },
          paused: false,
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
      );
      writeFileSync(
        path.join(legacyDir, "last-diagnostics.json"),
        JSON.stringify({
          schemaVersion: 2,
          nodeId: "dev-v2-node",
          byCwd: {},
        }),
      );
      createLegacyStarSqlite(path.join(legacyDir, "star.sqlite"), "2", false);
      createGen2TicketsSqlite(path.join(legacyDir, "tickets.sqlite"), false);
      writeFileSync(
        path.join(legacyDir, "worktrees", ".star-worktree-owner.json"),
        JSON.stringify({
          schemaVersion: 2,
          stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
          stateDirRealpath: legacyDir,
          nodeId: "dev-v2-node",
          createdAt: "2026-12-20T00:00:00.000Z",
        }),
      );

      const beforeSnap = snapshotDir(legacyDir);
      const sockPath = path.join(root, "d.sock");
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        STAR_STATE_DIR: legacyDir,
        STAR_SOCKET_PATH: sockPath,
      };

      // StarStorage constructor
      assert.throws(
        () =>
          new StarStorage({
            dbPath: path.join(legacyDir, "star.sqlite"),
            stateDir: legacyDir,
            nodeId: "dev-v2-node",
          }),
        (err: unknown) =>
          err instanceof StateGenerationError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict" &&
          err.message.includes("development v2") &&
          err.message.includes(UPGRADE_ORDER_HINT),
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // inspectNodeInitialization
      assert.throws(
        () => inspectNodeInitialization({ env }),
        (err: unknown) =>
          err instanceof DaemonRpcError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict",
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // probeDaemonStatus
      await assert.rejects(
        probeDaemonStatus({ env }),
        (err: unknown) =>
          err instanceof DaemonRpcError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict",
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // ensureDaemonClient
      await assert.rejects(
        ensureDaemonClient({ env }),
        (err: unknown) =>
          err instanceof DaemonRpcError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict",
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // stopRunningDaemon
      await assert.rejects(
        stopRunningDaemon({ env }),
        (err: unknown) =>
          err instanceof DaemonRpcError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict",
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // executeConfigureNode
      await assert.rejects(
        executeConfigureNode({
          input: { noHub: true },
          env,
          mapRpcError: (error) => {
            if (error instanceof DaemonRpcError) {
              return new StarClientError({
                category: error.category,
                code: error.code,
                message: error.message,
                retryable: false,
              });
            }
            throw error;
          },
        }),
        (err: unknown) =>
          err instanceof StarClientError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict",
      );
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // Direct daemon/entry.ts startup
      const entryPath = new URL("../../src/daemon/entry.ts", import.meta.url)
        .pathname;
      const run = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          entryPath,
        ],
        {
          env,
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      assert.equal(run.status, 1);
      assert.match(run.stderr, new RegExp(LEGACY_STATE_DIR_UNSUPPORTED));
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // Future generation error code check
      const futureDir = path.join(root, "future-state");
      mkdirSync(futureDir, { recursive: true });
      const futureDb = new DatabaseSync(path.join(futureDir, "star.sqlite"));
      futureDb.exec(`
        CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO node_meta (key, value) VALUES ('storage_generation', '99');
      `);
      futureDb.close();
      assert.throws(
        () =>
          new StarStorage({
            dbPath: path.join(futureDir, "star.sqlite"),
            stateDir: futureDir,
            nodeId: "future-node",
          }),
        (err: unknown) =>
          err instanceof StateGenerationError &&
          err.code === STATE_DIR_GENERATION_MISMATCH,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("rejects running 0.2.0 (protocolVersion 3) and 9ee7329 (protocolVersion 4) daemons with PROTOCOL_INCOMPATIBLE without replacing them", async () => {
    for (const legacyProtocol of [3, 4] as const) {
      const root = path.join(
        tmpdir(),
        `star-gen-ipc-v${String(legacyProtocol)}-${String(process.pid)}-${String(Date.now())}`,
      );
      mkdirSync(root, { recursive: true });
      const legacyDir = path.join(root, "legacy-state");
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(
        path.join(legacyDir, "node-identity.json"),
        JSON.stringify({
          schemaVersion: legacyProtocol === 3 ? 1 : 2,
          nodeId: "running-legacy-node",
          initializedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const sockPath = path.join(root, "old.sock");
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        STAR_STATE_DIR: legacyDir,
        STAR_SOCKET_PATH: sockPath,
      };
      const paths = resolveStarPaths(env, root);

      const server = http.createServer((req, res) => {
        if (req.url === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: legacyProtocol,
              pid: process.pid,
              nodeId: "running-legacy-node",
              daemonInstanceId: "dmn_legacy_running",
              stateDirRealpathHash: paths.stateDirRealpathHash,
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      try {
        await assert.rejects(
          probeDaemonStatus({ env }),
          (err: unknown) =>
            err instanceof DaemonRpcError &&
            err.code === "PROTOCOL_INCOMPATIBLE" &&
            err.category === "node_conflict",
        );
        await assert.rejects(
          ensureDaemonClient({ env }),
          (err: unknown) =>
            err instanceof DaemonRpcError &&
            err.code === "PROTOCOL_INCOMPATIBLE" &&
            err.category === "node_conflict",
        );
        assert.equal(server.listening, true);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
