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
import { StarStorage } from "../../src/storage/sqlite.ts";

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

function createLegacyStarSqlite(
  dbPath: string,
  leaveUncheckpointedWal = false,
): void {
  const db = new DatabaseSync(dbPath);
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

void describe("node state generation isolation", () => {
  void it("uses LOCAL_IPC_PROTOCOL_VERSION 4 and defaults state dir to <xdgData>/star-v2", () => {
    assert.equal(LOCAL_IPC_PROTOCOL_VERSION, 4);

    const withXdg = resolveStarPaths(
      { XDG_DATA_HOME: "/tmp/custom-xdg-data" },
      "/home/tester",
      "linux",
      1000,
    );
    assert.equal(withXdg.stateDir, "/tmp/custom-xdg-data/star-v2");
    assert.equal(
      withXdg.worktreesDir,
      "/tmp/custom-xdg-data/star-v2/worktrees",
    );

    const withoutXdg = resolveStarPaths({}, "/home/tester", "linux", 1000);
    assert.equal(withoutXdg.stateDir, "/home/tester/.local/share/star-v2");
  });

  void it("writes schemaVersion 2 and storage_generation 2 on fresh node state and allows clean restart", () => {
    const dir = path.join(
      tmpdir(),
      `star-gen2-fresh-${String(process.pid)}-${String(Date.now())}`,
    );
    try {
      assert.deepEqual(inspectStateDirGeneration(dir), { status: "fresh" });
      assert.equal(existsSync(dir), false);

      mkdirSync(dir, { recursive: true });
      const anchor = ensureNodeIdentityAnchor(dir, "node-gen2");
      assert.equal(anchor.kind, "ok");
      if (anchor.kind === "ok") {
        assert.equal(anchor.identity.schemaVersion, 2);
      }

      const config = ensurePersistedNodeId(dir, "node-gen2");
      assert.equal(config.kind, "ok");
      if (config.kind === "ok") {
        assert.equal(config.config.schemaVersion, 2);
      }

      const dbPath = path.join(dir, "star.sqlite");
      const storage1 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-gen2",
      });
      storage1.close();

      const rawProbe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = rawProbe
          .prepare("SELECT key, value FROM node_meta ORDER BY key")
          .all() as { key: string; value: string }[];
        const meta = new Map(rows.map((r) => [r.key, r.value]));
        assert.equal(meta.get("storage_generation"), "2");
        assert.equal(meta.get("schema_version"), "2");
      } finally {
        rawProbe.close();
      }

      assert.equal(inspectStateDirGeneration(dir).status, "current_v2");

      // Reopening current generation succeeds and reads back nodeId.
      const storage2 = new StarStorage({
        dbPath,
        stateDir: dir,
        nodeId: "node-gen2",
      });
      assert.equal(storage2.nodeId, "node-gen2");
      assert.equal(storage2.wasNodeInitializedBeforeOpen, true);
      storage2.close();

      assert.equal(readNodeIdentityAnchor(dir).kind, "ok");
      assert.equal(readNodeConfig(dir).kind, "ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("detects every 0.2.0 legacy marker read-only without creating files or changing bytes", () => {
    const root = path.join(
      tmpdir(),
      `star-gen-legacy-${String(process.pid)}-${String(Date.now())}`,
    );
    try {
      // 1. node-identity.json schemaVersion: 1
      const idDir = path.join(root, "legacy-id");
      mkdirSync(idDir, { recursive: true });
      writeFileSync(
        path.join(idDir, "node-identity.json"),
        JSON.stringify({
          schemaVersion: 1,
          nodeId: "old-node",
          initializedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const idSnap = snapshotDir(idDir);
      const idRes = inspectStateDirGeneration(idDir);
      assert.equal(idRes.status, "legacy_v1");
      assert.deepEqual(snapshotDir(idDir), idSnap);

      // 2. config.json schemaVersion: 1
      const cfgDir = path.join(root, "legacy-cfg");
      mkdirSync(cfgDir, { recursive: true });
      writeFileSync(
        path.join(cfgDir, "config.json"),
        JSON.stringify({
          schemaVersion: 1,
          defaultHubUrl: null,
          hubs: {},
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const cfgSnap = snapshotDir(cfgDir);
      const cfgRes = inspectStateDirGeneration(cfgDir);
      assert.equal(cfgRes.status, "legacy_v1");
      assert.deepEqual(snapshotDir(cfgDir), cfgSnap);

      // 3. star.sqlite missing storage_generation = '2' (cleanly closed WAL DB, no -wal/-shm)
      const dbDir = path.join(root, "legacy-db");
      mkdirSync(dbDir, { recursive: true });
      createLegacyStarSqlite(path.join(dbDir, "star.sqlite"), false);
      const dbSnap = snapshotDir(dbDir);
      const dbRes = inspectStateDirGeneration(dbDir);
      assert.equal(dbRes.status, "legacy_v1");
      assert.deepEqual(snapshotDir(dbDir), dbSnap);

      // 4. star.sqlite with uncheckpointed -wal and no -shm
      const walDir = path.join(root, "legacy-db-wal");
      mkdirSync(walDir, { recursive: true });
      createLegacyStarSqlite(path.join(walDir, "star.sqlite"), true);
      const walSnap = snapshotDir(walDir);
      const walRes = inspectStateDirGeneration(walDir);
      assert.equal(walRes.status, "legacy_v1");
      assert.deepEqual(snapshotDir(walDir), walSnap);

      // 5. worktrees/.star-worktree-owner.json schemaVersion: 1
      const wtStateDir = path.join(root, "legacy-wt");
      mkdirSync(path.join(wtStateDir, "worktrees"), { recursive: true });
      writeFileSync(
        path.join(wtStateDir, "worktrees", ".star-worktree-owner.json"),
        JSON.stringify({
          schemaVersion: 1,
          stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
          stateDirRealpath: wtStateDir,
          nodeId: "old-node",
          createdAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      const wtSnap = snapshotDir(wtStateDir);
      const wtRes = inspectStateDirGeneration(wtStateDir);
      assert.equal(wtRes.status, "legacy_v1");
      assert.deepEqual(snapshotDir(wtStateDir), wtSnap);

      // 6. Future / unknown storage_generation in star.sqlite -> generation_mismatch
      const futureDir = path.join(root, "future-db");
      mkdirSync(futureDir, { recursive: true });
      const futureDb = new DatabaseSync(path.join(futureDir, "star.sqlite"));
      futureDb.exec(`
        CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO node_meta (key, value) VALUES ('storage_generation', '99');
      `);
      futureDb.close();
      const futureSnap = snapshotDir(futureDir);
      const futureRes = inspectStateDirGeneration(futureDir);
      assert.equal(futureRes.status, "generation_mismatch");
      assert.deepEqual(snapshotDir(futureDir), futureSnap);

      // 7. Symlinked legacy marker is not followed blindly
      const symDir = path.join(root, "sym-dir");
      mkdirSync(symDir, { recursive: true });
      symlinkSync(
        path.join(idDir, "node-identity.json"),
        path.join(symDir, "node-identity.json"),
      );
      const symRes = inspectStateDirGeneration(symDir);
      assert.equal(symRes.status, "fresh");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("blocks StarStorage, RPC probes, configureNode, and daemon entry on legacy 0.2.0 state with zero side effects", async () => {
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
          schemaVersion: 1,
          nodeId: "legacy-node-020",
          initializedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      writeFileSync(
        path.join(legacyDir, "config.json"),
        JSON.stringify({
          schemaVersion: 1,
          nodeId: "legacy-node-020",
          defaultHubUrl: "http://127.0.0.1:4310",
          hubs: {
            "http://127.0.0.1:4310": {
              ingestToken: "legacy-tok",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          },
          updatedAt: "2026-01-01T00:00:00.000Z",
        }),
      );
      createLegacyStarSqlite(path.join(legacyDir, "star.sqlite"), false);
      writeFileSync(
        path.join(legacyDir, "worktrees", ".star-worktree-owner.json"),
        JSON.stringify({
          schemaVersion: 1,
          stateDirRealpathHash: "0123456789abcdef0123456789abcdef",
          stateDirRealpath: legacyDir,
          nodeId: "legacy-node-020",
          createdAt: "2026-01-01T00:00:00.000Z",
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
            nodeId: "legacy-node-020",
          }),
        (err: unknown) =>
          err instanceof StateGenerationError &&
          err.code === LEGACY_STATE_DIR_UNSUPPORTED &&
          err.category === "node_conflict" &&
          err.message.includes("0.2.0") &&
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

  void it("rejects a running 0.2.0 daemon (protocolVersion 3) with PROTOCOL_INCOMPATIBLE without replacing it", async () => {
    const root = path.join(
      tmpdir(),
      `star-gen-v3-ipc-${String(process.pid)}-${String(Date.now())}`,
    );
    mkdirSync(root, { recursive: true });
    const legacyDir = path.join(root, "legacy-v3-state");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(
      path.join(legacyDir, "node-identity.json"),
      JSON.stringify({
        schemaVersion: 1,
        nodeId: "running-v3-node",
        initializedAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    const sockPath = path.join(root, "v3.sock");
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
            protocolVersion: 3,
            pid: process.pid,
            nodeId: "running-v3-node",
            daemonInstanceId: "dmn_v3_running",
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
  });
});
