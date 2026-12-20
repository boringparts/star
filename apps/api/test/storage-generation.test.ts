import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
} from "@star/protocol";

import { createHubApp } from "../src/runtime.ts";
import {
  HubStorage,
  HubStorageError,
  inspectHubStorageGeneration,
} from "../src/storage.ts";
import { buildTestBatch } from "./support/archive-facts.ts";

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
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
        result[rel] = sha256(readFileSync(full));
      } else if (st.isSymbolicLink()) {
        result[rel] = "<symlink>";
      }
    }
  };
  walk(rootDir);
  return result;
}

function createLegacyHubSqlite(
  dbPath: string,
  options?: { readonly leaveUncheckpointedWal?: boolean },
): { readonly attachmentBytes: Buffer; readonly attachmentHash: string } {
  const attachmentBytes = Buffer.from(
    "star-020-legacy-inline-attachment-\u0000\u00ff-bytes",
    "binary",
  );
  const attachmentHash = sha256(attachmentBytes);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE hub_blobs (
      blob_hash TEXT PRIMARY KEY,
      raw_byte_length INTEGER NOT NULL,
      raw_sha256 TEXT NOT NULL,
      compression TEXT NOT NULL,
      stored_byte_length INTEGER NOT NULL,
      encoding TEXT NOT NULL,
      content BLOB NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE hub_attachments (
      attachment_id TEXT PRIMARY KEY,
      fact_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT,
      delivery TEXT NOT NULL,
      media_type TEXT,
      original_name TEXT,
      byte_length INTEGER,
      sha256 TEXT,
      relative_export_path TEXT,
      blob_hash TEXT REFERENCES hub_blobs(blob_hash),
      external_uri TEXT,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE hub_nodes (node_id TEXT PRIMARY KEY, last_heartbeat_at TEXT NOT NULL) STRICT;
    CREATE TABLE hub_sessions (session_id TEXT PRIMARY KEY, node_id TEXT NOT NULL) STRICT;
  `);
  db.prepare(
    `INSERT INTO hub_blobs (
      blob_hash, raw_byte_length, raw_sha256, compression, stored_byte_length, encoding, content, created_at
    ) VALUES (?, ?, ?, 'none', ?, 'binary', ?, '2026-01-01T00:00:00.000Z')`,
  ).run(
    attachmentHash,
    attachmentBytes.byteLength,
    attachmentHash,
    attachmentBytes.byteLength,
    attachmentBytes,
  );
  db.prepare(
    `INSERT INTO hub_attachments (
      attachment_id, fact_hash, session_id, turn_id, delivery, media_type,
      original_name, byte_length, sha256, blob_hash, created_at
    ) VALUES ('att_legacy_1', 'fh_1', 'ses_legacy_1', 'trn_legacy_1', 'inline_bytes', 'application/octet-stream', 'legacy.bin', ?, ?, ?, '2026-01-01T00:00:00.000Z')`,
  ).run(attachmentBytes.byteLength, attachmentHash, attachmentHash);
  db.prepare(
    "INSERT INTO hub_nodes (node_id, last_heartbeat_at) VALUES ('node-020', '2026-01-01T00:00:00.000Z')",
  ).run();
  db.prepare(
    "INSERT INTO hub_sessions (session_id, node_id) VALUES ('ses_legacy_1', 'node-020')",
  ).run();

  if (options?.leaveUncheckpointedWal) {
    const mainBytes = readFileSync(dbPath);
    const walPath = `${dbPath}-wal`;
    const walBytes = existsSync(walPath) ? readFileSync(walPath) : undefined;
    db.close();
    if (walBytes !== undefined && walBytes.byteLength > 0) {
      writeFileSync(dbPath, mainBytes);
      writeFileSync(walPath, walBytes);
      rmSync(`${dbPath}-shm`, { force: true });
    }
    return { attachmentBytes, attachmentHash };
  }
  db.close();
  return { attachmentBytes, attachmentHash };
}

function createGen2HubSqlite(
  dbPath: string,
  options?: { readonly leaveUncheckpointedWal?: boolean },
): void {
  const attachmentBytes = Buffer.from(
    "star-dev-v2-inline-attachment-\u0000\u00fe-bytes",
    "binary",
  );
  const attachmentHash = sha256(attachmentBytes);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA user_version = 2;
    CREATE TABLE hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    INSERT INTO hub_meta (key, value) VALUES
      ('storage_generation', '2'),
      ('archive_protocol_version', '2'),
      ('initialized_at', '2026-12-20T00:00:00.000Z');
    CREATE TABLE hub_blobs (
      blob_hash TEXT PRIMARY KEY,
      raw_byte_length INTEGER NOT NULL,
      raw_sha256 TEXT NOT NULL,
      compression TEXT NOT NULL,
      stored_byte_length INTEGER NOT NULL,
      encoding TEXT NOT NULL,
      content BLOB NOT NULL,
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE hub_attachments (
      attachment_id TEXT PRIMARY KEY,
      fact_hash TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT,
      delivery TEXT NOT NULL,
      media_type TEXT,
      original_name TEXT,
      byte_length INTEGER,
      sha256 TEXT,
      relative_export_path TEXT,
      blob_hash TEXT REFERENCES hub_blobs(blob_hash),
      external_uri TEXT,
      created_at TEXT NOT NULL
    ) STRICT;
  `);
  db.prepare(
    `INSERT INTO hub_blobs (
      blob_hash, raw_byte_length, raw_sha256, compression, stored_byte_length, encoding, content, created_at
    ) VALUES (?, ?, ?, 'none', ?, 'binary', ?, '2026-12-20T00:00:00.000Z')`,
  ).run(
    attachmentHash,
    attachmentBytes.byteLength,
    attachmentHash,
    attachmentBytes.byteLength,
    attachmentBytes,
  );
  db.prepare(
    `INSERT INTO hub_attachments (
      attachment_id, fact_hash, session_id, turn_id, delivery, media_type,
      original_name, byte_length, sha256, blob_hash, created_at
    ) VALUES ('att_dev_v2', 'fh_dev_v2', 'ses_dev_v2', 'trn_dev_v2', 'inline_bytes', 'application/octet-stream', 'dev2.bin', ?, ?, ?, '2026-12-20T00:00:00.000Z')`,
  ).run(attachmentBytes.byteLength, attachmentHash, attachmentHash);

  if (options?.leaveUncheckpointedWal) {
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

async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("Unexpected server address")));
        return;
      }
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

void describe("Hub storage generation isolation", () => {
  void it("initializes hub_meta and user_version 3 on fresh DBs and preserves archived data across restarts", () => {
    const dir = path.join(
      tmpdir(),
      `star-hub-gen3-fresh-${String(process.pid)}-${String(Date.now())}`,
    );
    const dbPath = path.join(dir, "hub-v3.sqlite");
    try {
      assert.deepEqual(inspectHubStorageGeneration(dbPath), {
        status: "fresh",
      });
      assert.equal(existsSync(dir), false);

      const attBytes = Buffer.from("v3-attachment-payload-bytes", "utf8");
      const attHash = sha256(attBytes);
      const now = "2026-12-20T00:00:00.000Z";

      const storage1 = new HubStorage({ dbPath });
      const sessionPayload = {
        sessionId: "ses_v3_1",
        nodeId: "node-v3",
        lifecycle: "open" as const,
        summaryStatus: "idle" as const,
        executionTarget: { harness: "mcode" as const, model: "acme/m1" },
        effortSelection: "harness_default" as const,
        workspace: {
          mode: "inherit" as const,
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub" as const,
        archiveHubUrl: "http://127.0.0.1:4310",
        nativeContextRecoverable: true,
        turnCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      const outcome = storage1.ingestBatch(
        buildTestBatch({
          nodeId: "node-v3",
          sentAt: now,
          blobs: [
            {
              blobHash: attHash,
              byteLength: attBytes.byteLength,
              encoding: "base64",
              contentBase64: attBytes.toString("base64"),
            },
          ],
          attachments: [
            {
              attachmentId: "att_v3_1",
              sessionId: "ses_v3_1",
              turnId: "trn_v3_1",
              delivery: "inline_bytes",
              mediaType: "text/plain",
              originalName: "note.txt",
              byteLength: attBytes.byteLength,
              sha256: attHash,
              blobHash: attHash,
            },
          ],
          sessions: [
            {
              factHash: sha256(JSON.stringify(sessionPayload)),
              session: sessionPayload,
            },
          ],
        }),
      );
      assert.equal(outcome.ok, true);
      if (outcome.ok) {
        assert.equal(outcome.ack.conflicts.length, 0);
      }
      storage1.close();

      // Verify generation metadata read-only.
      assert.deepEqual(inspectHubStorageGeneration(dbPath), {
        status: "current_v3",
      });
      const probe = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const metaRows = probe
          .prepare("SELECT key, value FROM hub_meta ORDER BY key")
          .all() as { key: string; value: string }[];
        const meta = new Map(metaRows.map((r) => [r.key, r.value]));
        assert.equal(meta.get("storage_generation"), "3");
        assert.equal(meta.get("archive_protocol_version"), "3");
        assert.ok(meta.get("initialized_at"));
        const userVersionRow = probe.prepare("PRAGMA user_version").get() as {
          user_version: number;
        };
        assert.equal(userVersionRow.user_version, 3);
      } finally {
        probe.close();
      }

      // Restart against the same generation-3 DB and read back archived session and attachment.
      const storage2 = new HubStorage({ dbPath });
      try {
        const session = storage2.getSessionDetail("ses_v3_1");
        assert.equal(session?.session.sessionId, "ses_v3_1");
        const att = storage2.getAttachmentContent("att_v3_1");
        assert.ok(att?.bytes !== undefined);
        assert.deepEqual(Buffer.from(att.bytes), attBytes);
      } finally {
        storage2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it("refuses 0.2.0 Hub DBs (with inline attachments and optional WAL), invalid paths, orphan WAL/SHM, and mismatched generations with zero writes", () => {
    const root = path.join(
      tmpdir(),
      `star-hub-gen-legacy-${String(process.pid)}-${String(Date.now())}`,
    );
    try {
      // 1. Cleanly closed 0.2.0 Hub DB with inline attachment
      const legacyDir = path.join(root, "legacy");
      mkdirSync(legacyDir, { recursive: true });
      const legacyDb = path.join(legacyDir, "hub.sqlite");
      createLegacyHubSqlite(legacyDb, { leaveUncheckpointedWal: false });
      const legacySnap = snapshotDir(legacyDir);

      assert.throws(
        () => inspectHubStorageGeneration(legacyDb),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "LEGACY_HUB_STORAGE_UNSUPPORTED" &&
          err.message.includes("0.2.0") &&
          err.message.includes("Upgrade order:"),
      );
      assert.deepEqual(snapshotDir(legacyDir), legacySnap);

      assert.throws(
        () => new HubStorage({ dbPath: legacyDb }),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "LEGACY_HUB_STORAGE_UNSUPPORTED",
      );
      assert.deepEqual(snapshotDir(legacyDir), legacySnap);

      // 2. Uncheckpointed 0.2.0 Hub DB with -wal and no -shm
      const walDir = path.join(root, "legacy-wal");
      mkdirSync(walDir, { recursive: true });
      const walDb = path.join(walDir, "hub.sqlite");
      createLegacyHubSqlite(walDb, { leaveUncheckpointedWal: true });
      const walSnap = snapshotDir(walDir);

      assert.throws(
        () => new HubStorage({ dbPath: walDb }),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "LEGACY_HUB_STORAGE_UNSUPPORTED",
      );
      assert.deepEqual(snapshotDir(walDir), walSnap);

      // 2b. Development v2 Hub DB (cleanly closed & uncheckpointed WAL)
      for (const leaveWal of [false, true]) {
        const dev2Dir = path.join(root, `dev2-${leaveWal ? "wal" : "clean"}`);
        mkdirSync(dev2Dir, { recursive: true });
        const dev2Db = path.join(dev2Dir, "hub-v2.sqlite");
        createGen2HubSqlite(dev2Db, { leaveUncheckpointedWal: leaveWal });
        const dev2Snap = snapshotDir(dev2Dir);

        assert.throws(
          () => new HubStorage({ dbPath: dev2Db }),
          (err: unknown) =>
            err instanceof HubStorageError &&
            err.code === "LEGACY_HUB_STORAGE_UNSUPPORTED" &&
            err.message.includes("development v2") &&
            err.message.includes("Upgrade order:"),
        );
        assert.deepEqual(snapshotDir(dev2Dir), dev2Snap);
      }

      // 3. Symlink and directory paths rejected
      const symPath = path.join(root, "hub-link.sqlite");
      symlinkSync(legacyDb, symPath);
      assert.throws(
        () => inspectHubStorageGeneration(symPath),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_INVALID_PATH",
      );
      assert.throws(
        () => inspectHubStorageGeneration(legacyDir),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_INVALID_PATH",
      );

      // 4. Orphan -wal / -shm with missing or 0-byte db file
      const orphanDir = path.join(root, "orphan");
      mkdirSync(orphanDir, { recursive: true });
      const orphanDb = path.join(orphanDir, "hub-v3.sqlite");
      writeFileSync(`${orphanDb}-wal`, "orphan-wal");
      assert.throws(
        () => inspectHubStorageGeneration(orphanDb),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_INCOMPLETE_WAL",
      );
      writeFileSync(orphanDb, "");
      assert.throws(
        () => inspectHubStorageGeneration(orphanDb),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_INCOMPLETE_WAL",
      );

      // 5. Future / unknown hub_meta generation and non-SQLite garbage
      const futureDir = path.join(root, "future");
      mkdirSync(futureDir, { recursive: true });
      const futureDb = path.join(futureDir, "hub.sqlite");
      const rawFuture = new DatabaseSync(futureDb);
      rawFuture.exec(`
        CREATE TABLE hub_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        INSERT INTO hub_meta (key, value) VALUES ('storage_generation', '99'), ('archive_protocol_version', '3');
      `);
      rawFuture.close();
      const futureSnap = snapshotDir(futureDir);
      assert.throws(
        () => inspectHubStorageGeneration(futureDb),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_GENERATION_MISMATCH",
      );
      assert.deepEqual(snapshotDir(futureDir), futureSnap);

      const garbageDb = path.join(futureDir, "garbage.sqlite");
      writeFileSync(garbageDb, "not-a-sqlite-file");
      assert.throws(
        () => inspectHubStorageGeneration(garbageDb),
        (err: unknown) =>
          err instanceof HubStorageError &&
          err.code === "HUB_STORAGE_GENERATION_MISMATCH",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("fails Hub server startup before listening on legacy 0.2.0 DB and starts cleanly on fresh DB", async () => {
    const root = path.join(
      tmpdir(),
      `star-hub-server-gen-${String(process.pid)}-${String(Date.now())}`,
    );
    const serverEntry = new URL("../src/server.ts", import.meta.url).pathname;
    try {
      const legacyDir = path.join(root, "legacy");
      mkdirSync(legacyDir, { recursive: true });
      const legacyDb = path.join(legacyDir, "hub.sqlite");
      createLegacyHubSqlite(legacyDb, { leaveUncheckpointedWal: false });
      const beforeSnap = snapshotDir(legacyDir);

      const port = await findFreePort();
      const badRun = spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          serverEntry,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOST: "127.0.0.1",
            PORT: String(port),
            STAR_HUB_DB_PATH: legacyDb,
            STAR_HUB_INGEST_TOKEN: "ingest-tok-123",
            STAR_HUB_READ_TOKEN: "read-tok-456",
          },
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      assert.equal(badRun.status, 1);
      assert.match(badRun.stderr, /LEGACY_HUB_STORAGE_UNSUPPORTED/u);
      assert.match(badRun.stderr, /Upgrade order:/u);
      assert.deepEqual(snapshotDir(legacyDir), beforeSnap);

      // Fresh DB starts cleanly and handles SIGTERM.
      const freshDb = path.join(root, "fresh", "hub-v3.sqlite");
      const freshPort = await findFreePort();
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          serverEntry,
        ],
        {
          env: {
            PATH: process.env.PATH,
            HOST: "127.0.0.1",
            PORT: String(freshPort),
            STAR_HUB_DB_PATH: freshDb,
            STAR_HUB_INGEST_TOKEN: "ingest-tok-123",
            STAR_HUB_READ_TOKEN: "read-tok-456",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      try {
        const deadline = Date.now() + 8_000;
        let ready = false;
        while (Date.now() < deadline) {
          try {
            const res = await fetch(
              `http://127.0.0.1:${String(freshPort)}/healthz`,
            );
            if (res.ok) {
              ready = true;
              break;
            }
          } catch {
            // Keep polling.
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(ready, true);
        assert.deepEqual(inspectHubStorageGeneration(freshDb), {
          status: "current_v3",
        });
      } finally {
        child.kill("SIGTERM");
        await new Promise<void>((resolve) =>
          child.once("exit", () => resolve()),
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("rejects POST /api/v2/ingest/batch with X-Star-Archive-Protocol != 3 before ingestBatch", async () => {
    const dir = path.join(
      tmpdir(),
      `star-hub-ingest-proto-${String(process.pid)}-${String(Date.now())}`,
    );
    const dbPath = path.join(dir, "hub-v3.sqlite");
    const storage = new HubStorage({ dbPath });
    try {
      const app = createHubApp({
        storage,
        ingestToken: "ingest-tok-proto",
        readToken: "read-tok-proto",
      });
      const now = "2026-12-20T00:00:00.000Z";
      const sessionPayload = {
        sessionId: "ses_old_proto",
        nodeId: "node-old",
        lifecycle: "open" as const,
        summaryStatus: "idle" as const,
        executionTarget: { harness: "mcode" as const, model: "acme/m1" },
        effortSelection: "harness_default" as const,
        workspace: {
          mode: "inherit" as const,
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub" as const,
        archiveHubUrl: "http://127.0.0.1:4310",
        nativeContextRecoverable: true,
        turnCount: 0,
        createdAt: now,
        updatedAt: now,
      };
      const batch = buildTestBatch({
        nodeId: "node-old",
        sentAt: now,
        sessions: [
          {
            factHash: sha256(JSON.stringify(sessionPayload)),
            session: sessionPayload,
          },
        ],
      });

      for (const badVersion of ["1", "2", "4"]) {
        const res = await app.request("/api/v2/ingest/batch", {
          method: "POST",
          headers: {
            authorization: "Bearer ingest-tok-proto",
            "content-type": "application/json",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: badVersion,
          },
          body: JSON.stringify(batch),
        });
        assert.equal(res.status, 400);
        assert.equal(
          res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
        const body = (await res.json()) as { readonly code: string };
        assert.equal(body.code, "PROTOCOL_INCOMPATIBLE");
        assert.equal(storage.getSessionDetail("ses_old_proto"), undefined);
      }
    } finally {
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
