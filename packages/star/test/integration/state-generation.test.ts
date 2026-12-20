import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildIsolatedPathWithoutHarnesses } from "../support/codex-test-env.ts";
import { installFakeAcpBinaries } from "../support/fake-acp-harness.ts";
import { runSourceCliCommand } from "../support/test-harness.ts";

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, "README.md"), "# temp repo\n", "utf8");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Star Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Star Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [
    ["init", "-b", "main"],
    ["add", "README.md"],
    ["commit", "-m", "initial commit"],
  ] as const) {
    const res = spawnSync("git", args, { cwd: repoDir, env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }
}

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

async function startBuiltHub(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly url: string;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const child: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        PATH: process.env.PATH,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const url = await new Promise<string>((resolve, reject) => {
    const rl = createInterface({ input: child.stdout! });
    const timer = setTimeout(
      () => reject(new Error(`Hub startup timeout: ${stderr}`)),
      15_000,
    );
    child.once("close", (code) => {
      clearTimeout(timer);
      rl.close();
      reject(new Error(`Hub exited (${String(code)}): ${stderr}`));
    });
    rl.on("line", (line) => {
      const match = /listening on (http:\/\/[^\s]+)/iu.exec(line);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(match[1]);
      }
    });
  });
  return {
    url,
    stop: async () => {
      if (child.exitCode !== null) {
        return;
      }
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
      });
    },
  };
}

function seedLegacyNodeDir(stateDir: string, hubUrl: string): void {
  mkdirSync(path.join(stateDir, "worktrees", "repo-abc", "ses_legacy_020"), {
    recursive: true,
  });
  writeFileSync(
    path.join(stateDir, "node-identity.json"),
    JSON.stringify({
      schemaVersion: 1,
      nodeId: "legacy-node-020",
      initializedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      schemaVersion: 1,
      nodeId: "legacy-node-020",
      defaultHubUrl: hubUrl,
      hubs: {
        [hubUrl]: {
          ingestToken: "old-ingest-tok",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
      },
      updatedAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  writeFileSync(
    path.join(stateDir, "worktrees", ".star-worktree-owner.json"),
    JSON.stringify({
      schemaVersion: 1,
      stateDirRealpathHash: "0".repeat(32),
      stateDirRealpath: stateDir,
      nodeId: "legacy-node-020",
      createdAt: "2026-01-01T00:00:00.000Z",
    }),
  );
  const db = new DatabaseSync(path.join(stateDir, "star.sqlite"));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO node_meta (key, value) VALUES ('schema_version', '1'), ('node_id', 'legacy-node-020');
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, node_id TEXT NOT NULL) STRICT;
      INSERT INTO sessions (session_id, node_id) VALUES ('ses_legacy_020', 'legacy-node-020');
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
      VALUES ('${hubUrl}', 'session', 'ses_legacy_020', 'legacyhash', '{}', '2026-01-01T00:00:00.000Z');
    `);
  } finally {
    db.close();
  }
}

function seedDevV2NodeDir(stateDir: string, hubUrl: string): void {
  mkdirSync(path.join(stateDir, "worktrees", "repo-dev", "ses_dev_v2"), {
    recursive: true,
  });
  writeFileSync(
    path.join(stateDir, "node-identity.json"),
    JSON.stringify({
      schemaVersion: 2,
      nodeId: "dev-v2-node",
      initializedAt: "2026-12-20T00:00:00.000Z",
    }),
  );
  writeFileSync(
    path.join(stateDir, "config.json"),
    JSON.stringify({
      schemaVersion: 2,
      nodeId: "dev-v2-node",
      hub: {
        url: hubUrl,
        ingestToken: "dev-v2-ingest-tok",
        updatedAt: "2026-12-20T00:00:00.000Z",
      },
      paused: false,
      updatedAt: "2026-12-20T00:00:00.000Z",
    }),
  );
  writeFileSync(
    path.join(stateDir, "last-diagnostics.json"),
    JSON.stringify({
      schemaVersion: 2,
      nodeId: "dev-v2-node",
      byCwd: {},
    }),
  );
  writeFileSync(
    path.join(stateDir, "worktrees", ".star-worktree-owner.json"),
    JSON.stringify({
      schemaVersion: 2,
      stateDirRealpathHash: "a".repeat(32),
      stateDirRealpath: stateDir,
      nodeId: "dev-v2-node",
      createdAt: "2026-12-20T00:00:00.000Z",
    }),
  );
  const db = new DatabaseSync(path.join(stateDir, "star.sqlite"));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE node_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO node_meta (key, value) VALUES ('storage_generation', '2'), ('schema_version', '2'), ('node_id', 'dev-v2-node');
      CREATE TABLE sessions (session_id TEXT PRIMARY KEY, node_id TEXT NOT NULL) STRICT;
      INSERT INTO sessions (session_id, node_id) VALUES ('ses_dev_v2', 'dev-v2-node');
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
      VALUES ('${hubUrl}', 'session_state', 'fct_dev_v2', 'devv2hash', '{}', '2026-12-20T00:00:00.000Z');
      CREATE TABLE hub_acked_blobs (
        target_hub_url TEXT NOT NULL,
        blob_hash TEXT NOT NULL,
        acked_at TEXT NOT NULL,
        PRIMARY KEY (target_hub_url, blob_hash)
      ) STRICT;
      INSERT INTO hub_acked_blobs VALUES ('${hubUrl}', 'blob_dev_v2', '2026-12-20T00:00:00.000Z');
    `);
  } finally {
    db.close();
  }
  const tdb = new DatabaseSync(path.join(stateDir, "tickets.sqlite"));
  try {
    tdb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE tickets_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
      INSERT INTO tickets_meta (key, value) VALUES ('storage_generation', '2'), ('schema_version', '1');
      CREATE TABLE ticket_graphs (
        ticket_graph_id TEXT PRIMARY KEY,
        latest_tickets_dir TEXT NOT NULL,
        latest_completed_statuses_json TEXT NOT NULL,
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      INSERT INTO ticket_graphs VALUES ('tg_dev_v2', 'issues', '["resolved"]', '2026-12-20T00:00:00.000Z', '2026-12-20T00:00:00.000Z');
    `);
  } finally {
    tdb.close();
  }
}

void describe("Public CLI & Hub generation isolation journey", () => {
  void it(
    "defaults to <xdgData>/star-v3, reads/archives valid project tickets, restarts cleanly, and blocks both 0.2.0 and 9ee7329 state dirs without side effects",
    { timeout: 60_000 },
    async () => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-gen-journey-"));
      const xdgDataDir = path.join(rootDir, "xdg");
      const legacyStateDir = path.join(xdgDataDir, "star");
      const devV2StateDir = path.join(xdgDataDir, "star-v2");
      const freshDefaultStateDir = path.join(xdgDataDir, "star-v3");
      const repoDir = path.join(rootDir, "repo");
      const homeDir = path.join(rootDir, "home");
      const binDir = path.join(rootDir, "bin");
      const fakeCfgPath = path.join(rootDir, "fake-acp.json");
      const sockDir = mkdtempSync(path.join(tmpdir(), "sg-"));
      const sockPath = path.join(sockDir, "d.sock");
      const hubDbPath = path.join(rootDir, "hub-data", "hub-v3.sqlite");
      const ingestToken = "gen3-ingest-token-123";
      const readToken = "gen3-read-token-456";

      let hub = await startBuiltHub({
        dbPath: hubDbPath,
        ingestToken,
        readToken,
      });

      const baseEnv: Record<string, string | undefined> = {
        PATH: [
          binDir,
          buildIsolatedPathWithoutHarnesses(
            process.env.PATH,
            new Set(["codex", "opencode", "agy", "mcode"]),
            rootDir,
          ),
        ]
          .filter(Boolean)
          .join(path.delimiter),
        HOME: homeDir,
        XDG_DATA_HOME: xdgDataDir,
        TMPDIR: process.env.TMPDIR,
        STAR_SOCKET_PATH: sockPath,
        STAR_FAKE_ACP_CONFIG: fakeCfgPath,
        STAR_DISABLE_AGY_QUOTA: "1",
        STAR_HUB_SYNC_INTERVAL_MS: "200",
        MINIMAX_DATA_DIR: path.join(rootDir, "minimax-data"),
      };

      try {
        mkdirSync(homeDir, { recursive: true });
        initTempGitRepo(repoDir);
        installFakeAcpBinaries({ binDir, configPath: fakeCfgPath });
        writeFileSync(
          fakeCfgPath,
          JSON.stringify({
            models: [{ model: "acme/m1", displayName: "M1", enabled: true }],
            turns: [
              { matchPromptIncludes: "hello gen3", resultText: "gen3-ok" },
            ],
          }),
        );

        // Seed a valid existing project ticket graph (schemaVersion 1) in the repo.
        mkdirSync(path.join(repoDir, "issues"), { recursive: true });
        writeFileSync(
          path.join(repoDir, "star-tickets.json"),
          `${JSON.stringify(
            {
              format: "star-ticket-graph",
              schemaVersion: 1,
              ticketGraphId: "tg_existing_proj",
              ticketsDir: "issues",
              completedStatuses: ["resolved"],
            },
            null,
            2,
          )}\n`,
          "utf8",
        );
        const ticketFile = path.join(repoDir, "issues", "01-existing.md");
        writeFileSync(
          ticketFile,
          `---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Existing ticket\n`,
          "utf8",
        );

        seedLegacyNodeDir(legacyStateDir, hub.url);
        seedDevV2NodeDir(devV2StateDir, hub.url);
        const legacySnapshot = snapshotDir(legacyStateDir);
        const devV2Snapshot = snapshotDir(devV2StateDir);

        // 1. Default invocation without STAR_STATE_DIR uses <xdgData>/star-v3.
        const setupRes = await runSourceCliCommand({
          args: [
            "setup",
            "--node-name",
            "node-gen3-e2e",
            "--hub-url",
            hub.url,
            "--token-stdin",
          ],
          cwd: repoDir,
          env: baseEnv,
          stdin: `${ingestToken}\n`,
        });
        assert.equal(setupRes.exitCode, 0, setupRes.stderr);
        assert.equal(
          existsSync(path.join(freshDefaultStateDir, "config.json")),
          true,
        );
        assert.deepEqual(snapshotDir(legacyStateDir), legacySnapshot);
        assert.deepEqual(snapshotDir(devV2StateDir), devV2Snapshot);

        // 2. Existing valid project Markdown is directly readable, updatable, and archivable in gen 3.
        const syncRes = await runSourceCliCommand({
          args: ["tickets", "sync"],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(syncRes.exitCode, 0, syncRes.stderr);
        const statusUpdateRes = await runSourceCliCommand({
          args: ["tickets", "status", "01", "--status", "resolved"],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(statusUpdateRes.exitCode, 0, statusUpdateRes.stderr);

        // 3. Dispatch a turn on fresh state dir and verify archival to fresh Hub.
        const invokeRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/m1",
            "--workspace",
            "inherit",
            "-p",
            "hello gen3",
          ],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(invokeRes.exitCode, 0, invokeRes.stderr);
        const invokeDoc = JSON.parse(invokeRes.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly status: string;
          };
        };
        const sessionId = invokeDoc.data.sessionId;
        assert.equal(invokeDoc.data.status, "completed");

        const authHeaders = { authorization: `Bearer ${readToken}` };
        const waitDeadline = Date.now() + 10_000;
        let archived = false;
        while (Date.now() < waitDeadline) {
          const [sesRes, tgRes] = await Promise.all([
            fetch(
              `${hub.url}/api/v2/sessions/${encodeURIComponent(sessionId)}`,
              { headers: authHeaders },
            ),
            fetch(`${hub.url}/api/v2/ticket-graphs`, { headers: authHeaders }),
          ]);
          if (sesRes.status === 200 && tgRes.status === 200) {
            const tgBody = (await tgRes.json()) as {
              readonly items: readonly { readonly ticketGraphId: string }[];
            };
            if (
              tgBody.items.some((g) => g.ticketGraphId === "tg_existing_proj")
            ) {
              archived = true;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(
          archived,
          true,
          "Expected gen3 session and ticket graph to archive to Hub",
        );

        // Legacy sessions and outboxes must never be sent into the new Hub.
        for (const oldId of ["ses_legacy_020", "ses_dev_v2"]) {
          const oldCheck = await fetch(`${hub.url}/api/v2/sessions/${oldId}`, {
            headers: authHeaders,
          });
          assert.equal(oldCheck.status, 404);
        }

        // 4. Stop daemon, restart Hub against same hub-v3.sqlite, read back gen3 records.
        const stopRes = await runSourceCliCommand({
          args: ["daemon", "stop"],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(stopRes.exitCode, 0, stopRes.stderr);

        await hub.stop();
        hub = await startBuiltHub({
          dbPath: hubDbPath,
          ingestToken,
          readToken,
        });

        const afterRestartHub = await fetch(
          `${hub.url}/api/v2/sessions/${encodeURIComponent(sessionId)}`,
          { headers: authHeaders },
        );
        assert.equal(afterRestartHub.status, 200);

        const afterRestartNode = await runSourceCliCommand({
          args: ["status", sessionId],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(afterRestartNode.exitCode, 0, afterRestartNode.stderr);
        const statusDoc = JSON.parse(afterRestartNode.stdout) as {
          readonly data: {
            readonly sessionId?: string;
            readonly session?: { readonly sessionId: string };
          };
        };
        assert.equal(
          statusDoc.data.session?.sessionId ?? statusDoc.data.sessionId,
          sessionId,
        );

        const stopRes2 = await runSourceCliCommand({
          args: ["daemon", "stop"],
          cwd: repoDir,
          env: baseEnv,
        });
        assert.equal(stopRes2.exitCode, 0, stopRes2.stderr);

        // 5. Explicit STAR_STATE_DIR pointing to 0.2.0 or 9ee7329 fails before write/reclaim/send,
        // while pure project read-only tickets check/list still work.
        const ticketSnapshotBeforeLegacy = sha256File(ticketFile);
        for (const [targetDir, snap] of [
          [legacyStateDir, legacySnapshot],
          [devV2StateDir, devV2Snapshot],
        ] as const) {
          const oldEnv = {
            ...baseEnv,
            STAR_STATE_DIR: targetDir,
            STAR_SOCKET_PATH: path.join(sockDir, "old.sock"),
          };
          for (const args of [
            ["tickets", "check"],
            ["tickets", "list"],
          ]) {
            const readRes = await runSourceCliCommand({
              args,
              cwd: repoDir,
              env: oldEnv,
            });
            assert.equal(
              readRes.exitCode,
              0,
              `Expected ${args.join(" ")} to read valid project tickets: ${readRes.stderr}`,
            );
          }
          for (const args of [
            ["daemon", "status"],
            ["setup", "--no-hub"],
            ["send", "ses_legacy_020", "-p", "should-fail"],
            ["tickets", "status", "01", "--status", "open"],
            ["tickets", "deps", "01", "--clear"],
            ["tickets", "sync"],
            ["tickets", "history"],
          ]) {
            const res = await runSourceCliCommand({
              args,
              cwd: repoDir,
              env: oldEnv,
            });
            assert.equal(
              res.exitCode,
              1,
              `Expected exit 1 for ${args.join(" ")}`,
            );
            assert.match(res.stderr, /LEGACY_STATE_DIR_UNSUPPORTED/u);
            assert.match(res.stderr, /Upgrade order:/u);
            assert.deepEqual(snapshotDir(targetDir), snap);
          }
        }
        assert.equal(sha256File(ticketFile), ticketSnapshotBeforeLegacy);
        assert.deepEqual(snapshotDir(legacyStateDir), legacySnapshot);
        assert.deepEqual(snapshotDir(devV2StateDir), devV2Snapshot);
      } finally {
        await runSourceCliCommand({
          args: ["daemon", "stop"],
          cwd: repoDir,
          env: baseEnv,
        }).catch(() => undefined);
        await hub.stop();
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      }
    },
  );
});
