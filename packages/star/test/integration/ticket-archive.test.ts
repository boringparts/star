import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubGraphTicketsPageResponseSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
} from "@star/protocol";

import { createStarClient } from "../../src/client/index.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { createStarTicketsClient } from "../../src/tickets/index.ts";
import {
  assertHubProtocolV2,
  createHubReadClient,
} from "../support/hub-api-helper.ts";
import { withIsolatedTestEnv } from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);

const STAR_CLI_ENTRY = fileURLToPath(
  new URL("../../src/cli.ts", import.meta.url),
);
const TICKETS_SDK_ENTRY = new URL("../../src/tickets/index.ts", import.meta.url)
  .href;

const INGEST_TOKEN = "tok_ingest_ticket20_secret";
const READ_TOKEN = "tok_read_ticket20_secret";

async function startBuiltHubServer(options: {
  readonly dbPath: string;
  readonly ingestToken: string;
  readonly readToken: string;
}): Promise<{
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: "0",
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: options.ingestToken,
        STAR_HUB_READ_TOKEN: options.readToken,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });
  const baseUrl = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Hub startup timeout: ${stderrBuf}`));
    }, 15_000);
    if (server.stdout === null) {
      clearTimeout(timer);
      reject(new Error("Missing stdout on Hub child process"));
      return;
    }
    const rl = createInterface({ input: server.stdout });
    rl.on("line", (line) => {
      const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
      if (match?.[1] !== undefined) {
        clearTimeout(timer);
        rl.close();
        resolve(match[1]);
      }
    });
    server.once("exit", (code, signal) => {
      clearTimeout(timer);
      reject(
        new Error(
          `Hub exited prematurely (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
        ),
      );
    });
  });
  return {
    baseUrl,
    stop: async () => {
      server.stdout?.destroy();
      server.stderr?.destroy();
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            server.kill("SIGKILL");
            resolve();
          }, 3_000);
          server.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

async function runNodeCli(options: {
  readonly entry: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  try {
    const res = await execFileAsync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        options.entry,
        ...options.args,
      ],
      {
        cwd: options.cwd,
        env: { ...options.env },
        timeout: 30_000,
      },
    );
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as {
      readonly code?: unknown;
      readonly stdout?: unknown;
      readonly stderr?: unknown;
    };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const lastErrorMsg =
    lastError instanceof Error
      ? lastError.message
      : lastError !== undefined
        ? JSON.stringify(lastError)
        : undefined;
  throw new Error(
    `Timed out waiting for ${label}${lastErrorMsg !== undefined ? `: ${lastErrorMsg}` : ""}`,
  );
}

void describe("ticket 20: headless daily ticket write archiving without sessions or harnesses", () => {
  void it("archives writes from two repos via CLI and SDK, isolates conflicts/offline/401/500/protocol mismatch, excludes dependency reads and pre-check/queries, and reads back offline via star-hub", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "star-t20-"));
    const stateDir = path.join(root, "state-v2");
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const emptyBin = path.join(root, "empty-bin");
    const socketPath = path.join(root, "s.sock");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(emptyBin, { recursive: true });

    const realHub = await startBuiltHubServer({
      dbPath: path.join(root, "hub-v3.sqlite"),
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    type FaultMode =
      | "ok"
      | "offline"
      | "unauthorized"
      | "server_error"
      | "missing_protocol_header"
      | "legacy_protocol_v1";
    let faultMode: FaultMode = "ok";
    let externalFetchHit = false;

    const hubProxy = http.createServer(async (req, res) => {
      if (faultMode === "offline") {
        req.socket.destroy();
        return;
      }
      if (faultMode === "unauthorized") {
        res.writeHead(401, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end(
          JSON.stringify({ code: "UNAUTHORIZED", message: "Token rejected." }),
        );
        return;
      }
      if (faultMode === "server_error") {
        res.writeHead(500, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end(
          JSON.stringify({ code: "INTERNAL_ERROR", message: "Hub down." }),
        );
        return;
      }
      if (faultMode === "missing_protocol_header") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ackedBlobs: [],
            acked: [],
            unconfirmed: [],
            conflicts: [],
          }),
        );
        return;
      }
      if (faultMode === "legacy_protocol_v1") {
        res.writeHead(200, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: "1",
        });
        res.end(
          JSON.stringify({
            ackedBlobs: [],
            acked: [],
            unconfirmed: [],
            conflicts: [],
          }),
        );
        return;
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBytes = Buffer.concat(chunks);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string" && k.toLowerCase() !== "host") {
          headers.set(k, v);
        }
      }
      const upstream = await fetch(`${realHub.baseUrl}${req.url ?? "/"}`, {
        method: req.method ?? "GET",
        headers,
        ...(bodyBytes.byteLength > 0 && req.method !== "GET"
          ? { body: bodyBytes }
          : {}),
      });
      res.writeHead(
        upstream.status,
        Object.fromEntries(upstream.headers.entries()),
      );
      res.end(Buffer.from(await upstream.arrayBuffer()));
    });

    const decoyServer = http.createServer((_req, res) => {
      externalFetchHit = true;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("SHOULD_NOT_BE_FETCHED");
    });

    await new Promise<void>((resolve) =>
      hubProxy.listen(0, "127.0.0.1", resolve),
    );
    await new Promise<void>((resolve) =>
      decoyServer.listen(0, "127.0.0.1", resolve),
    );

    const proxyAddr = hubProxy.address();
    const decoyAddr = decoyServer.address();
    assert.ok(proxyAddr !== null && typeof proxyAddr !== "string");
    assert.ok(decoyAddr !== null && typeof decoyAddr !== "string");
    const hubUrl = `http://127.0.0.1:${String(proxyAddr.port)}`;
    const decoyRefUrl = `http://127.0.0.1:${String(decoyAddr.port)}/never-fetch`;
    const otherHubUrl = `http://127.0.0.1:${String(decoyAddr.port)}`;

    // No harnesses installed: PATH points only to emptyBin.
    const baseEnv: Record<string, string> = {
      HOME: root,
      PATH: emptyBin,
      STAR_STATE_DIR: stateDir,
      STAR_SOCKET_PATH: socketPath,
      STAR_HUB_SYNC_INTERVAL_MS: "100",
      SECRET_SENTINEL_ENV: "ENV_SECRET_DO_NOT_ARCHIVE",
      STAR_HUB_READ_URL: otherHubUrl,
      STAR_HUB_READ_TOKEN: "READ_TOKEN_MUST_NOT_AFFECT_INGEST",
    };

    const starClient = createStarClient({ cwd: repoA, env: baseEnv });
    const sdkA = createStarTicketsClient({ cwd: repoA, env: baseEnv });
    const sdkB = createStarTicketsClient({ cwd: repoB, env: baseEnv });
    let gapClient: ReturnType<typeof createStarClient> | undefined;

    try {
      // --- AC4a: Unconfigured reporting stays strictly local (no star.sqlite, no daemon) ---
      const repoAIssues = path.join(repoA, "issues");
      const repoBIssues = path.join(repoB, "issues");
      mkdirSync(repoAIssues, { recursive: true });
      mkdirSync(repoBIssues, { recursive: true });
      const localInit = await sdkA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const graphA = localInit.ticketGraphId;
      writeFileSync(
        path.join(repoAIssues, "08.md"),
        '---\nid: "08"\nstatus: "open"\nblocked_by: []\n---\n\n# Prerequisite 08 (local-only, never uploaded)\nLOCAL_ONLY_08_BODY\n',
        "utf8",
      );
      await sdkA.updateTicketStatus({
        ticketIds: ["08"],
        status: "in_progress",
      });
      assert.equal(existsSync(path.join(stateDir, "star.sqlite")), false);
      assert.equal(
        existsSync(path.join(stateDir, "node-identity.json")),
        false,
      );

      // --- Configure node ingest once (no graph registration, no harnesses) ---
      await starClient.configureNode({
        nodeName: "node-t20",
        hubUrl,
        ingestToken: INGEST_TOKEN,
      });

      // --- AC4b: Terminal STAR_HUB_INGEST_URL conflict keeps write local with explicit notice, no backfill ---
      writeFileSync(
        path.join(repoAIssues, "90.md"),
        '---\nid: "90"\nstatus: "open"\nblocked_by: []\n---\n\n# Conflicted local ticket 90\nNEVER_BACKFILL_90\n',
        "utf8",
      );
      const conflictEnv = {
        ...baseEnv,
        STAR_HUB_INGEST_URL: otherHubUrl,
      };
      const conflictRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "status",
          "90",
          "--status",
          "in_progress",
          "--output",
          "structured",
        ],
        cwd: repoA,
        env: conflictEnv,
      });
      assert.equal(conflictRes.code, 0, conflictRes.stderr);
      const conflictParsed = JSON.parse(conflictRes.stdout) as {
        data: {
          archiveNotice?: {
            code: string;
            queued: boolean;
            callerHubUrl?: string;
            nodeHubUrl?: string;
          };
          archiveStatus?: { state: string; queued: boolean };
        };
      };
      assert.equal(
        conflictParsed.data.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(conflictParsed.data.archiveNotice?.queued, false);
      assert.equal(
        conflictParsed.data.archiveNotice?.callerHubUrl,
        otherHubUrl,
      );
      assert.equal(conflictParsed.data.archiveNotice?.nodeHubUrl, hubUrl);
      assert.equal(conflictParsed.data.archiveStatus?.queued, false);

      // Also verify --no-hub pause keeps writes local-only without queueing.
      await starClient.configureNode({ noHub: true });
      writeFileSync(
        path.join(repoAIssues, "91.md"),
        '---\nid: "91"\nstatus: "open"\nblocked_by: []\n---\n\n# Paused local ticket 91\nPAUSED_ONLY_91\n',
        "utf8",
      );
      const pausedWrite = await sdkA.updateTicketStatus({
        ticketIds: ["91"],
        status: "in_progress",
      });
      assert.equal(pausedWrite.archiveStatus, undefined);
      await starClient.configureNode({ hubUrl, ingestToken: INGEST_TOKEN });

      // --- AC1 & AC2: Repo B init + status (CLI) + Repo A deps/status (SDK) share node setting ---
      // Repo B init via CLI (must NOT backfill repoA's local 08, conflicted 90, or paused 91!)
      const repoBInitRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "init",
          "--tickets-dir",
          "issues",
          "--completed-status",
          "done",
        ],
        cwd: repoB,
        env: baseEnv,
      });
      assert.equal(repoBInitRes.code, 0, repoBInitRes.stderr);
      const repoBInit = JSON.parse(repoBInitRes.stdout) as {
        data: {
          ticketGraphId: string;
          archiveStatus?: { state: string; queued: boolean; factId?: string };
        };
      };
      const graphB = repoBInit.data.ticketGraphId;
      assert.equal(repoBInit.data.archiveStatus?.state, "queued");
      assert.equal(repoBInit.data.archiveStatus?.queued, true);
      assert.equal(repoBInitRes.stderr.includes("ExperimentalWarning"), false);

      // Repo B ticket with verbatim unreachable URL & missing file path
      const repoBBody = `# Repo B Ticket\nExternal: ${decoyRefUrl}\nMissingFile: ./does-not-exist.md\nCommit: deadbeef1234\n`;
      writeFileSync(
        path.join(repoBIssues, "01.md"),
        `---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n${repoBBody}`,
        "utf8",
      );
      const repoBUpdate = await sdkB.updateTicketStatus({
        ticketIds: ["01"],
        status: "in_progress",
      });
      assert.equal(repoBUpdate.archiveStatus?.state, "queued");

      // Repo A updates deps on 07 depending on local-only 08 -> 08 MUST NOT be archived!
      writeFileSync(
        path.join(repoAIssues, "07.md"),
        `---\nid: "07"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 07\nRef: ${decoyRefUrl}\n`,
        "utf8",
      );
      const addDep07 = await sdkA.updateTicketDeps({
        ticketId: "07",
        blockedBy: ["08"],
      });
      assert.equal(addDep07.archiveStatus?.state, "queued");

      const deps07 = await sdkA.updateTicketDeps({
        ticketId: "07",
        blockedBy: [],
      });
      assert.equal(deps07.fileState, "written");
      assert.equal(deps07.archiveStatus?.state, "queued");

      const deps07TextRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: ["tickets", "deps", "07", "--set", "08", "--output", "text"],
        cwd: repoA,
        env: baseEnv,
      });
      assert.equal(deps07TextRes.code, 0, deps07TextRes.stderr);
      assert.equal(
        deps07TextRes.stdout.includes("  07  blocked_by: none -> 08"),
        true,
      );
      assert.equal(deps07TextRes.stdout.includes("Archive: queued"), true);
      assert.equal(deps07TextRes.stdout.includes("factId="), true);
      for (const forbidden of [
        "fileWritten=",
        "fileState=",
        "BeforeBlockedBy:",
        "AfterBlockedBy:",
        "File:",
      ]) {
        assert.equal(deps07TextRes.stdout.includes(forbidden), false);
      }

      // Pure queries and pre-check rejections must create ZERO observations
      await sdkA.checkGraph();
      await sdkA.listTickets();
      await sdkA.listHistory({ ticketGraphId: graphA });
      await assert.rejects(() =>
        sdkA.updateTicketStatus({
          ticketIds: ["07", "999"],
          status: "resolved",
        }),
      );
      await assert.rejects(() =>
        sdkA.updateTicketDeps({ ticketId: "07", blockedBy: ["999"] }),
      );

      const status07TextRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "status",
          "07",
          "--status",
          "in_progress",
          "--output",
          "text",
        ],
        cwd: repoA,
        env: baseEnv,
      });
      assert.equal(status07TextRes.code, 0, status07TextRes.stderr);
      assert.equal(
        status07TextRes.stdout.includes("  07  open -> in_progress"),
        true,
      );
      assert.equal(status07TextRes.stdout.includes("Archive: queued"), true);
      assert.equal(status07TextRes.stdout.includes("factId="), true);
      for (const forbidden of [
        "fileWritten=",
        "fileState=",
        "historyState=",
        "completed=",
        "file=",
      ]) {
        assert.equal(status07TextRes.stdout.includes(forbidden), false);
      }

      // --- AC5: Offline, 401, 500, missing protocol header, legacy v1 header ---
      const faultModes: FaultMode[] = [
        "offline",
        "unauthorized",
        "server_error",
        "missing_protocol_header",
        "legacy_protocol_v1",
      ];
      const faultFactIds: string[] = [];
      for (const [idx, mode] of faultModes.entries()) {
        faultMode = mode;
        const res = await sdkA.updateTicketStatus({
          ticketIds: ["07"],
          status: idx % 2 === 0 ? "review" : "in_progress",
        });
        assert.equal(res.historyRecorded, true);
        assert.equal(res.archiveStatus?.state, "queued");
        assert.equal(res.archiveStatus?.queued, true);
        assert.ok(res.archiveStatus?.factId !== undefined);
        faultFactIds.push(res.archiveStatus.factId);
      }

      // Exercise multi-ticket status with mid-execution write failure (written / failed / not_attempted).
      const p02 = path.join(repoBIssues, "02.md");
      const p03 = path.join(repoBIssues, "03.md");
      const p04 = path.join(repoBIssues, "04.md");
      writeFileSync(
        p02,
        '---\nid: "02"\nstatus: "open"\nblocked_by: []\n---\n\n# Status OK 02\n',
        "utf8",
      );
      writeFileSync(
        p03,
        '---\nid: "03"\nstatus: "open"\nblocked_by: []\n---\n\n# Status Fail 03\n',
        "utf8",
      );
      writeFileSync(
        p04,
        '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Status Skipped 04\n',
        "utf8",
      );
      const isRoot = process.getuid?.() === 0;
      const ticketsDbPath = path.join(stateDir, "tickets.sqlite");
      const starDbPath = path.join(stateDir, "star.sqlite");
      const original03Mode = statSync(p03).mode & 0o777;
      let partialBatchFactId: string | undefined;
      const ownedForCaller = [
        p02,
        p04,
        stateDir,
        socketPath,
        path.join(stateDir, "config.json"),
        path.join(stateDir, "node-identity.json"),
        path.join(stateDir, "daemon.endpoint"),
        ticketsDbPath,
        `${ticketsDbPath}-wal`,
        `${ticketsDbPath}-shm`,
        starDbPath,
        `${starDbPath}-wal`,
        `${starDbPath}-shm`,
      ];
      try {
        chmodSync(root, 0o755);
        chmodSync(repoB, 0o755);
        chmodSync(repoBIssues, 0o755);
        chmodSync(stateDir, 0o755);
        chmodSync(p03, 0o444);
        if (isRoot) {
          for (const target of ownedForCaller) {
            if (existsSync(target)) {
              chownSync(target, 65534, 65534);
            }
          }
        }
        const script = [
          `import { createStarTicketsClient, isStarTicketsError } from ${JSON.stringify(TICKETS_SDK_ENTRY)};`,
          `const client = createStarTicketsClient({ cwd: ${JSON.stringify(repoB)}, env: ${JSON.stringify(baseEnv)} });`,
          "try {",
          '  await client.updateTicketStatus({ ticketIds: ["02", "03", "04"], status: "in_progress" });',
          "  process.stdout.write(JSON.stringify({ ok: true }));",
          "} catch (error) {",
          "  if (isStarTicketsError(error)) {",
          "    process.stdout.write(JSON.stringify({ ok: false, code: error.code, details: error.details }));",
          "  } else { throw error; }",
          "}",
        ].join("\n");
        const raw = execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            "--input-type=module",
            "-e",
            script,
          ],
          {
            cwd: process.cwd(),
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        const outcome = JSON.parse(raw) as {
          readonly ok: boolean;
          readonly code?: string;
          readonly details?: {
            archiveStatus?: {
              state: string;
              queued: boolean;
              factId?: string;
              error?: string;
            };
            items?: { fileState: string }[];
          };
        };
        assert.equal(outcome.ok, false);
        assert.equal(outcome.code, "TICKET_STORAGE_ERROR");
        assert.equal(
          outcome.details?.archiveStatus?.state,
          "queued",
          JSON.stringify(outcome.details?.archiveStatus),
        );
        assert.equal(outcome.details?.archiveStatus?.queued, true);
        partialBatchFactId = outcome.details?.archiveStatus?.factId;
        assert.deepStrictEqual(
          outcome.details?.items?.map((i) => i.fileState),
          ["written", "failed", "not_attempted"],
        );
      } finally {
        chmodSync(p03, original03Mode || 0o644);
        if (isRoot) {
          for (const target of ownedForCaller) {
            if (existsSync(target)) {
              chownSync(target, 0, 0);
            }
          }
        }
      }
      assert.ok(partialBatchFactId !== undefined);
      const p06 = path.join(repoBIssues, "06.md");
      writeFileSync(
        p06,
        '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Write fail 06\n',
        "utf8",
      );
      const original06Mode = statSync(p06).mode & 0o777;
      try {
        chmodSync(p06, 0o444);
        if (isRoot) {
          for (const target of ownedForCaller) {
            if (existsSync(target)) {
              chownSync(target, 65534, 65534);
            }
          }
        }
        // File write failure via CLI text output is clearly distinct from history gaps and queued archive.
        const fileFailRes = spawnSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            STAR_CLI_ENTRY,
            "tickets",
            "status",
            "06",
            "--status",
            "in_progress",
            "--output",
            "text",
          ],
          {
            cwd: repoB,
            env: baseEnv,
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        assert.equal(fileFailRes.status, 1);
        assert.match(fileFailRes.stderr, /TICKET_STORAGE_ERROR/u);
        assert.match(fileFailRes.stderr, /Archive: queued/u);
      } finally {
        chmodSync(p06, original06Mode || 0o644);
        if (isRoot) {
          for (const target of ownedForCaller) {
            if (existsSync(target)) {
              chownSync(target, 0, 0);
            }
          }
        }
      }

      // Distinguish local history gap from queued archive when tickets.sqlite is replaced by a directory?
      // (Avoid chmod issues when running as root; a regular directory at tickets.sqlite triggers TICKET_HISTORY_UNAVAILABLE deterministically!)
      const tempGapState = path.join(root, "state-gap");
      mkdirSync(path.join(tempGapState, "tickets.sqlite"), { recursive: true });
      gapClient = createStarClient({
        cwd: repoB,
        env: {
          ...baseEnv,
          STAR_STATE_DIR: tempGapState,
          STAR_SOCKET_PATH: path.join(root, "gap.sock"),
        },
      });
      await gapClient.configureNode({
        nodeName: "node-gap",
        hubUrl,
        ingestToken: INGEST_TOKEN,
      });
      const gapSdk = createStarTicketsClient({
        cwd: repoB,
        env: {
          ...baseEnv,
          STAR_STATE_DIR: tempGapState,
          STAR_SOCKET_PATH: path.join(root, "gap.sock"),
        },
      });
      writeFileSync(
        path.join(repoBIssues, "10.md"),
        '---\nid: "10"\nstatus: "open"\nblocked_by: []\n---\n\n# History gap test 10\n',
        "utf8",
      );
      const gapRes = await gapSdk.updateTicketStatus({
        ticketIds: ["10"],
        status: "in_progress",
      });
      assert.equal(gapRes.items[0]?.fileWritten, true);
      assert.equal(gapRes.historyRecorded, false);
      assert.ok(gapRes.historyGap !== undefined);
      assert.equal(gapRes.archiveStatus?.state, "queued");
      assert.equal(gapRes.archiveStatus?.queued, true);

      // CLI text output distinguishes local history gap from a queued archive.
      const gapTextRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "status",
          "10",
          "--status",
          "review",
          "--output",
          "text",
        ],
        cwd: repoB,
        env: {
          ...baseEnv,
          STAR_STATE_DIR: tempGapState,
          STAR_SOCKET_PATH: path.join(root, "gap.sock"),
        },
      });
      assert.equal(gapTextRes.code, 0, gapTextRes.stderr);
      assert.equal(
        gapTextRes.stdout.includes("  10  in_progress -> review"),
        true,
      );
      assert.equal(gapTextRes.stdout.includes("HistoryRecorded: false"), true);
      assert.equal(gapTextRes.stdout.includes("HistoryGap:"), true);
      assert.equal(gapTextRes.stdout.includes("Archive: queued"), true);

      // Recover Hub and wait until all queued observations (including node-gap's) are delivered and confirmed!
      faultMode = "ok";
      await waitFor(
        async () => {
          const res = await fetch(
            `${realHub.baseUrl}/api/v2/ticket-history?limit=100`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          if (!res.ok) {
            return undefined;
          }
          const page = hubTicketHistoryPageResponseSchema.parse(
            await res.json(),
          );
          const obsIds = new Set(page.items.map((o) => o.factId));
          const allFaultsArrived = faultFactIds.every((id) => obsIds.has(id));
          if (
            allFaultsArrived &&
            obsIds.has(partialBatchFactId) &&
            gapRes.archiveStatus?.factId !== undefined &&
            obsIds.has(gapRes.archiveStatus.factId)
          ) {
            return page;
          }
          return undefined;
        },
        8_000,
        "all queued ticket observations confirmed on Hub",
      ).catch(async (err) => {
        const res = await fetch(
          `${realHub.baseUrl}/api/v2/ticket-history?limit=100`,
          { headers: { authorization: `Bearer ${READ_TOKEN}` } },
        );
        const page = await res.json();
        const st = await starClient.getDaemonStatus().catch((e) => String(e));
        const gst = await gapClient?.getDaemonStatus().catch((e) => String(e));
        throw new Error(
          `${String(err)}\narrived=${JSON.stringify(page)}\nfaultFactIds=${JSON.stringify(faultFactIds)}\npartialBatchFactId=${String(partialBatchFactId)}\ngapFactId=${String(gapRes.archiveStatus?.factId)}\nstarStatus=${JSON.stringify(st)}\ngapStatus=${JSON.stringify(gst)}`,
        );
      });

      // Stop both source nodes completely before offline readback.
      await gapClient?.stopDaemon().catch(() => {});
      await waitFor(
        async () => {
          const res = await starClient.stopDaemon();
          return res.stopped ? res : undefined;
        },
        10_000,
        "source node daemon stopped cleanly",
      );

      // Verify zero external fetches occurred against decoyRefUrl.
      assert.equal(externalFetchHit, false);

      // --- AC6: Read back offline via Hub API v2 read client after source node stopped ---
      const hubRead = createHubReadClient(realHub.baseUrl, READ_TOKEN);

      const graphsRes = await hubRead.api.v2["ticket-graphs"].$get({
        query: {},
      });
      assertHubProtocolV2(graphsRes);
      assert.equal(graphsRes.status, 200);
      const graphs = hubTicketGraphsPageResponseSchema.parse(
        await graphsRes.json(),
      );
      assert.deepStrictEqual(
        graphs.items.map((g) => g.ticketGraphId).toSorted(),
        [graphA, graphB].toSorted(),
      );

      // Graph A: ticket 07 exists, while local-only 08, conflicted 90, and paused 91 MUST be absent!
      const graphATicketsRes = await hubRead.api.v2["ticket-graphs"][
        ":ticketGraphId"
      ].tickets.$get({
        param: { ticketGraphId: graphA },
        query: {},
      });
      assertHubProtocolV2(graphATicketsRes);
      assert.equal(graphATicketsRes.status, 200);
      const graphATickets = hubGraphTicketsPageResponseSchema.parse(
        await graphATicketsRes.json(),
      );
      assert.deepStrictEqual(
        graphATickets.items.map((i) => i.ticketId),
        ["07"],
      );

      // Paginate Graph A ticket 07 history and verify all 8 versions (1 create + 2 deps + 5 faulted status updates)
      const collected07: {
        statusAfter?: string | undefined;
        content?: string | undefined;
        filePath?: string | undefined;
      }[] = [];
      let cursor: string | undefined;
      for (let i = 0; i < 20; i += 1) {
        const histRes = await hubRead.api.v2["ticket-history"].$get({
          query: {
            ticketGraphId: graphA,
            ticketId: "07",
            includeContent: "true",
            limit: "2",
            ...(cursor !== undefined ? { cursor } : {}),
          },
        });
        assertHubProtocolV2(histRes);
        assert.equal(histRes.status, 200);
        const page = hubTicketHistoryPageResponseSchema.parse(
          await histRes.json(),
        );
        collected07.push(...page.items.flatMap((obs) => obs.items));
        if (page.nextCursor === undefined) {
          break;
        }
        cursor = page.nextCursor;
      }
      assert.equal(collected07.length, 9);
      assert.ok(collected07.every((item) => item.filePath === "issues/07.md"));
      assert.ok(
        collected07[0]?.content?.includes(`Ref: ${decoyRefUrl}`) === true,
      );

      // Graph B partial multi-ticket status observation preserves written / failed / not_attempted
      const batchDetailRes = await hubRead.api.v2["ticket-observations"][
        ":factId"
      ].$get({
        param: { factId: partialBatchFactId },
        query: { includeContent: "true" },
      });
      assertHubProtocolV2(batchDetailRes);
      assert.equal(batchDetailRes.status, 200);
      const batchDetail = hubTicketObservationDetailResponseSchema.parse(
        await batchDetailRes.json(),
      );
      assert.deepStrictEqual(
        batchDetail.items.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
        })),
        [
          {
            ticketId: "02",
            fileState: "written",
            historyState: "recorded",
          },
          {
            ticketId: "03",
            fileState: "failed",
            historyState: "recorded",
          },
          {
            ticketId: "04",
            fileState: "not_attempted",
            historyState: "not_attempted",
          },
        ],
      );
      assert.equal(
        batchDetail.items[0]?.content?.includes("# Status OK 02"),
        true,
      );
      assert.equal(batchDetail.items[1]?.error?.code, "TICKET_STORAGE_ERROR");

      // Local history gap observation recorded as incomplete_gap with historyState=failed
      assert.ok(gapRes.archiveStatus?.factId !== undefined);
      const gapDetailRes = await hubRead.api.v2["ticket-observations"][
        ":factId"
      ].$get({
        param: { factId: gapRes.archiveStatus.factId },
        query: {},
      });
      assertHubProtocolV2(gapDetailRes);
      assert.equal(gapDetailRes.status, 200);
      const gapDetail = hubTicketObservationDetailResponseSchema.parse(
        await gapDetailRes.json(),
      );
      assert.equal(gapDetail.completeness, "incomplete_gap");
      assert.equal(gapDetail.items[0]?.historyState, "failed");
      assert.ok((gapDetail.gaps?.length ?? 0) >= 1);

      // Graph B init observation records only graph definition (partial_write, no manifestTicketIds).
      assert.ok(repoBInit.data.archiveStatus?.factId !== undefined);
      const initDetailRes = await hubRead.api.v2["ticket-observations"][
        ":factId"
      ].$get({
        param: { factId: repoBInit.data.archiveStatus.factId },
        query: {},
      });
      assertHubProtocolV2(initDetailRes);
      assert.equal(initDetailRes.status, 200);
      const initDetail = hubTicketObservationDetailResponseSchema.parse(
        await initDetailRes.json(),
      );
      assert.equal(initDetail.completeness, "partial_write");
      assert.equal(initDetail.manifestTicketIds, undefined);
      assert.deepStrictEqual(initDetail.graphConfig?.completedStatuses, [
        "done",
      ]);

      // Graph B ticket 01 preserves verbatim links without fetching
      const b01HistRes = await hubRead.api.v2["ticket-history"].$get({
        query: {
          ticketGraphId: graphB,
          ticketId: "01",
          includeContent: "true",
        },
      });
      assertHubProtocolV2(b01HistRes);
      assert.equal(b01HistRes.status, 200);
      const b01Hist = hubTicketHistoryPageResponseSchema.parse(
        await b01HistRes.json(),
      );
      assert.ok(
        b01Hist.items[0]?.items[0]?.content?.includes(repoBBody.trim()),
      );

      // Confirm zero duplicates and zero credentials/argv/env leaks across all archived facts
      const allObsRes = await hubRead.api.v2["ticket-history"].$get({
        query: { limit: "100" },
      });
      assertHubProtocolV2(allObsRes);
      assert.equal(allObsRes.status, 200);
      const allObs = hubTicketHistoryPageResponseSchema.parse(
        await allObsRes.json(),
      );
      assert.equal(
        new Set(allObs.items.map((o) => o.factId)).size,
        allObs.items.length,
      );
      for (const obs of allObs.items) {
        const serialized = JSON.stringify(obs);
        assert.equal(serialized.includes(INGEST_TOKEN), false);
        assert.equal(serialized.includes(READ_TOKEN), false);
        assert.equal(serialized.includes("ENV_SECRET_DO_NOT_ARCHIVE"), false);
        assert.equal(serialized.includes("LOCAL_ONLY_08_BODY"), false);
        assert.equal(serialized.includes("NEVER_BACKFILL_90"), false);
        assert.equal(serialized.includes("PAUSED_ONLY_91"), false);
        assert.equal(serialized.includes(STAR_CLI_ENTRY), false);
      }
      assert.equal(
        allObs.items.filter((o) => o.operation === "sync").length,
        0,
      );
    } finally {
      await gapClient?.stopDaemon().catch(() => {});
      chmodSync(repoB, 0o755);
      await starClient.stopDaemon().catch(() => {});
      await new Promise<void>((resolve) => {
        hubProxy.closeAllConnections();
        hubProxy.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        decoyServer.closeAllConnections();
        decoyServer.close(() => resolve());
      });
      await realHub.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("rejects conflicting caller Hub env against running ephemeral_env and local_only daemons without queuing into star.sqlite", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "star-ticket-conflict-"));
    const repo = path.join(root, "repo");
    const stateEph = path.join(root, "state-eph");
    const stateLocal = path.join(root, "state-local");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateEph, { recursive: true });
    mkdirSync(stateLocal, { recursive: true });
    const hubA = await startBuiltHubServer({
      dbPath: path.join(root, "hub-a.sqlite"),
      ingestToken: "tok_eph_a",
      readToken: "read_eph_a",
    });
    const hubB = await startBuiltHubServer({
      dbPath: path.join(root, "hub-b.sqlite"),
      ingestToken: "tok_eph_b",
      readToken: "read_eph_b",
    });
    const ephClient = createStarClient({
      cwd: repo,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        STAR_STATE_DIR: stateEph,
        STAR_NODE_NAME: "node-eph-conflict",
        STAR_HUB_INGEST_URL: hubA.baseUrl,
        STAR_HUB_INGEST_TOKEN: "tok_eph_a",
      },
    });
    const localClient = createStarClient({
      cwd: repo,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        STAR_STATE_DIR: stateLocal,
        STAR_NODE_NAME: "node-local-conflict",
      },
    });
    try {
      // Boot both daemons actively (no disk hub configured on either).
      await ephClient.listModels();
      await localClient.listModels();

      const ticketsEph = createStarTicketsClient({
        cwd: repo,
        stateDir: stateEph,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateEph,
          STAR_HUB_INGEST_URL: hubB.baseUrl,
          STAR_HUB_INGEST_TOKEN: "tok_eph_b",
        },
      });
      const graphEph = await ticketsEph.initGraph({
        ticketsDir: "issues-eph",
        completedStatuses: ["done"],
      });
      assert.equal(graphEph.archiveStatus?.archiveMode, "local_only");
      assert.equal(graphEph.archiveStatus?.state, "local_only");
      assert.equal(graphEph.archiveStatus?.queued, false);
      assert.equal(
        graphEph.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(graphEph.archiveNotice?.queued, false);
      assert.equal(graphEph.archiveNotice?.callerHubUrl, hubB.baseUrl);
      assert.equal(graphEph.archiveNotice?.nodeHubUrl, hubA.baseUrl);

      const ephDb = new StarStorage({
        dbPath: path.join(stateEph, "star.sqlite"),
        stateDir: stateEph,
        nodeId: "node-eph-conflict",
      });
      try {
        assert.equal(ephDb.hasPendingOutboxForHub(hubB.baseUrl), false);
      } finally {
        ephDb.close();
      }

      const ticketsLocal = createStarTicketsClient({
        cwd: repo,
        stateDir: stateLocal,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateLocal,
          STAR_HUB_INGEST_URL: hubB.baseUrl,
          STAR_HUB_INGEST_TOKEN: "tok_eph_b",
        },
      });
      mkdirSync(path.join(repo, "issues-eph"), { recursive: true });
      writeFileSync(
        path.join(repo, "issues-eph", "01.md"),
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Conflict against local_only daemon\n',
        "utf8",
      );
      const localWrite = await ticketsLocal.updateTicketStatus({
        configPath: graphEph.configPath,
        ticketIds: ["01"],
        status: "in_progress",
      });
      assert.equal(localWrite.items[0]?.fileWritten, true);
      assert.equal(localWrite.archiveStatus?.archiveMode, "local_only");
      assert.equal(localWrite.archiveStatus?.state, "local_only");
      assert.equal(localWrite.archiveStatus?.queued, false);
      assert.equal(
        localWrite.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(localWrite.archiveNotice?.callerHubUrl, hubB.baseUrl);
      assert.equal(localWrite.archiveNotice?.nodeHubUrl, undefined);

      const conflictTextRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "status",
          "01",
          "--config",
          graphEph.configPath,
          "--status",
          "review",
          "--output",
          "text",
        ],
        cwd: repo,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateLocal,
          STAR_HUB_INGEST_URL: hubB.baseUrl,
          STAR_HUB_INGEST_TOKEN: "tok_eph_b",
        },
      });
      assert.equal(conflictTextRes.code, 0, conflictTextRes.stderr);
      assert.equal(
        conflictTextRes.stdout.includes("  01  in_progress -> review"),
        true,
      );
      assert.match(
        conflictTextRes.stdout,
        /ArchiveNotice: \[ARCHIVE_DESTINATION_CONFLICT\] queued=false/u,
      );
      assert.equal(conflictTextRes.stdout.includes("Archive: queued"), false);

      const localDb = new StarStorage({
        dbPath: path.join(stateLocal, "star.sqlite"),
        stateDir: stateLocal,
        nodeId: "node-local-conflict",
      });
      try {
        assert.equal(localDb.hasPendingOutboxForHub(hubB.baseUrl), false);
      } finally {
        localDb.close();
      }

      const hubBRead = createHubReadClient(hubB.baseUrl, "read_eph_b");
      const hubBObs = await hubBRead.api.v2["ticket-history"].$get({
        query: {},
      });
      assertHubProtocolV2(hubBObs);
      assert.equal(hubBObs.status, 200);
      assert.equal(
        hubTicketHistoryPageResponseSchema.parse(await hubBObs.json()).items
          .length,
        0,
      );
    } finally {
      await ephClient.stopDaemon().catch(() => {});
      await localClient.stopDaemon().catch(() => {});
      await hubA.stop();
      await hubB.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  void it("archives managed sub-agent ticket writes with ticketChangeOrigin when daemon runs with ephemeral_env", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const hub = await startBuiltHubServer({
        dbPath: path.join(ctx.rootDir, "hub-eph-managed.sqlite"),
        ingestToken: "tok_managed_eph",
        readToken: "read_managed_eph",
      });
      const ephEnv: Record<string, string | undefined> = {
        ...ctx.env,
        STAR_HUB_INGEST_URL: hub.baseUrl,
        STAR_HUB_INGEST_TOKEN: "tok_managed_eph",
      };
      const starClient = createStarClient({ cwd: ctx.repoDir, env: ephEnv });
      try {
        mkdirSync(path.join(ctx.repoDir, "issues"), { recursive: true });
        writeFileSync(
          path.join(ctx.repoDir, "issues", "42.md"),
          '---\nid: "42"\nstatus: "open"\nblocked_by: []\n---\n\n# Written under ephemeral env\n',
          "utf8",
        );
        const tickets = createStarTicketsClient({
          cwd: ctx.repoDir,
          stateDir: ctx.stateDir,
          env: ephEnv,
        });
        const graph = await tickets.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["done"],
        });
        const statusOut = path.join(ctx.rootDir, "managed-status.json");
        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low", "medium", "high"],
              defaultEffort: "medium",
            },
          ],
          turns: [
            {
              matchPrompt: "WRITE_TICKET_UNDER_EPHEMERAL_HUB",
              resultText: "done",
              runCommands: [
                {
                  bin: process.execPath,
                  args: [
                    "--disable-warning=ExperimentalWarning",
                    "--conditions=source",
                    STAR_CLI_ENTRY,
                    "tickets",
                    "status",
                    "42",
                    "--status",
                    "in_progress",
                    "--config",
                    graph.configPath,
                  ],
                  outputFile: statusOut,
                },
              ],
            },
          ],
        });

        const run = await starClient.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
          prompt: "WRITE_TICKET_UNDER_EPHEMERAL_HUB",
        });
        assert.equal(run.turn.status, "completed");

        const childCapture = JSON.parse(readFileSync(statusOut, "utf8")) as {
          readonly status: number;
          readonly stdout: string;
          readonly stderr: string;
        };
        assert.equal(childCapture.status, 0, childCapture.stderr);
        const childData = (
          JSON.parse(childCapture.stdout) as {
            readonly data: {
              readonly archiveStatus?: {
                readonly archiveMode: string;
                readonly archiveHubUrl?: string;
                readonly state: string;
                readonly queued: boolean;
              };
            };
          }
        ).data;
        assert.equal(childData.archiveStatus?.archiveMode, "hub");
        assert.equal(childData.archiveStatus?.archiveHubUrl, hub.baseUrl);
        assert.equal(childData.archiveStatus?.state, "queued");
        assert.equal(childData.archiveStatus?.queued, true);

        const hubRead = createHubReadClient(hub.baseUrl, "read_managed_eph");
        const history = await waitFor(
          async () => {
            const res = await hubRead.api.v2["ticket-history"].$get({
              query: { ticketGraphId: graph.ticketGraphId, ticketId: "42" },
            });
            if (res.status !== 200) {
              return undefined;
            }
            assertHubProtocolV2(res);
            const page = hubTicketHistoryPageResponseSchema.parse(
              await res.json(),
            );
            return page.items.length >= 1 ? page : undefined;
          },
          15_000,
          "managed ticket write archived under ephemeral_env",
        );
        assert.deepStrictEqual(history.items[0]?.items[0]?.ticketChangeOrigin, {
          sessionId: run.session.sessionId,
          turnId: run.turn.turnId,
        });
      } finally {
        await starClient.stopDaemon().catch(() => {});
        await hub.stop();
      }
    });
  });

  void it("succeeds locally and reports archiveStatus.state=failed on incomplete env, corrupt config.json, and unapplied node config", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "star-ticket-errors-"));
    const repo = path.join(root, "repo");
    const stateIncomplete = path.join(root, "state-incomplete");
    const stateCorrupt = path.join(root, "state-corrupt");
    const stateUnapplied = path.join(root, "state-unapplied");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateIncomplete, { recursive: true });
    mkdirSync(stateCorrupt, { recursive: true });
    mkdirSync(stateUnapplied, { recursive: true });
    writeFileSync(
      path.join(stateCorrupt, "config.json"),
      "{not valid json",
      "utf8",
    );

    const unappliedClient = createStarClient({
      cwd: repo,
      env: {
        HOME: root,
        PATH: process.env.PATH,
        STAR_STATE_DIR: stateUnapplied,
        STAR_NODE_NAME: "node-unapplied",
      },
    });
    try {
      // 1. Stopped daemon + incomplete STAR_HUB_INGEST_* env: succeeds locally, explicit failed status, no star.sqlite or daemon.
      const incompleteTickets = createStarTicketsClient({
        cwd: repo,
        stateDir: stateIncomplete,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateIncomplete,
          STAR_HUB_INGEST_URL: "http://127.0.0.1:9999",
        },
      });
      const graph = await incompleteTickets.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      assert.equal(graph.archiveStatus?.archiveMode, "local_only");
      assert.equal(graph.archiveStatus?.state, "failed");
      assert.equal(graph.archiveStatus?.queued, false);
      assert.match(graph.archiveStatus?.error ?? "", /STAR_HUB_INGEST_TOKEN/u);
      assert.equal(
        existsSync(path.join(stateIncomplete, "star.sqlite")),
        false,
      );

      // 2. Stopped daemon + corrupt config.json: succeeds locally, explicit failed status.
      const corruptTickets = createStarTicketsClient({
        cwd: repo,
        stateDir: stateCorrupt,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateCorrupt,
        },
      });
      mkdirSync(path.join(repo, "issues"), { recursive: true });
      writeFileSync(
        path.join(repo, "issues", "01.md"),
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Corrupt config write\n',
        "utf8",
      );
      const corruptWrite = await corruptTickets.updateTicketStatus({
        configPath: graph.configPath,
        ticketIds: ["01"],
        status: "in_progress",
      });
      assert.equal(corruptWrite.items[0]?.fileWritten, true);
      assert.equal(corruptWrite.archiveStatus?.archiveMode, "local_only");
      assert.equal(corruptWrite.archiveStatus?.state, "failed");
      assert.equal(corruptWrite.archiveStatus?.queued, false);
      assert.match(corruptWrite.archiveStatus?.error ?? "", /config\.json/u);

      const corruptTextRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "status",
          "01",
          "--config",
          graph.configPath,
          "--status",
          "review",
          "--output",
          "text",
        ],
        cwd: repo,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateCorrupt,
        },
      });
      assert.equal(corruptTextRes.code, 0, corruptTextRes.stderr);
      assert.equal(
        corruptTextRes.stdout.includes("  01  in_progress -> review"),
        true,
      );
      assert.equal(corruptTextRes.stdout.includes("Archive: failed"), true);
      assert.equal(corruptTextRes.stdout.includes("Archive: queued"), false);
      const corruptItem = corruptWrite.items[0];
      assert.ok(corruptItem !== undefined);
      assert.equal(
        readFileSync(corruptItem.filePath, "utf8").includes('status: "review"'),
        true,
      );

      // 3. Running daemon + unapplied config.json edit on disk: succeeds locally, explicit failed status.
      await unappliedClient.listModels();
      writeFileSync(
        path.join(stateUnapplied, "config.json"),
        JSON.stringify({
          schemaVersion: 3,
          nodeId: "node-unapplied",
          paused: false,
          hub: {
            url: "http://127.0.0.1:19999",
            ingestToken: "tok_unapplied",
          },
        }),
        "utf8",
      );
      const unappliedTickets = createStarTicketsClient({
        cwd: repo,
        stateDir: stateUnapplied,
        env: {
          HOME: root,
          PATH: process.env.PATH,
          STAR_STATE_DIR: stateUnapplied,
        },
      });
      writeFileSync(
        path.join(repo, "issues", "02.md"),
        '---\nid: "02"\nstatus: "open"\nblocked_by: []\n---\n\n# Unapplied config write\n',
        "utf8",
      );
      const unappliedWrite = await unappliedTickets.updateTicketStatus({
        configPath: graph.configPath,
        ticketIds: ["02"],
        status: "in_progress",
      });
      assert.equal(unappliedWrite.items[0]?.fileWritten, true);
      assert.equal(unappliedWrite.archiveStatus?.archiveMode, "local_only");
      assert.equal(unappliedWrite.archiveStatus?.state, "failed");
      assert.equal(unappliedWrite.archiveStatus?.queued, false);
      assert.match(unappliedWrite.archiveStatus?.error ?? "", /unapplied/iu);
    } finally {
      await unappliedClient.stopDaemon().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });
});
