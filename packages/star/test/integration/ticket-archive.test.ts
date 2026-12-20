import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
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
  hubTicketObservationsPageResponseSchema,
} from "@star/protocol";

import { createStarClient } from "../../src/client/index.ts";
import { createTicketsClient } from "../../src/tickets/index.ts";

const execFileAsync = promisify(execFile);

const STAR_CLI_ENTRY = fileURLToPath(
  new URL("../../src/cli.ts", import.meta.url),
);
const STAR_HUB_CLI_ENTRY = fileURLToPath(
  new URL("../../../star-hub/src/cli.ts", import.meta.url),
);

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
      dbPath: path.join(root, "hub-v2.sqlite"),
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
    const sdkA = createTicketsClient({ cwd: repoA, env: baseEnv });
    const sdkB = createTicketsClient({ cwd: repoB, env: baseEnv });
    let gapClient: ReturnType<typeof createStarClient> | undefined;

    try {
      // --- AC4a: Unconfigured reporting stays strictly local (no star.sqlite, no daemon) ---
      const localInit = await sdkA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const graphA = localInit.ticketGraphId;
      await sdkA.createTicket({
        id: "08",
        status: "open",
        body: "# Prerequisite 08 (local-only, never uploaded)\nLOCAL_ONLY_08_BODY\n",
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
      const conflictEnv = {
        ...baseEnv,
        STAR_HUB_INGEST_URL: otherHubUrl,
      };
      const conflictRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "create",
          "--id",
          "90",
          "--status",
          "open",
          "--body",
          "# Conflicted local ticket 90\nNEVER_BACKFILL_90\n",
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
      const pausedCreate = await sdkA.createTicket({
        id: "91",
        status: "open",
        body: "# Paused local ticket 91\nPAUSED_ONLY_91\n",
      });
      assert.equal(pausedCreate.archiveStatus, undefined);
      await starClient.configureNode({ hubUrl, ingestToken: INGEST_TOKEN });

      // --- AC1 & AC2: Repo B init + create (CLI) + Repo A create/deps (SDK) share node setting ---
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

      // Repo B create ticket with verbatim unreachable URL & missing file path
      const repoBBody = `# Repo B Ticket\nExternal: ${decoyRefUrl}\nMissingFile: ./does-not-exist.md\nCommit: deadbeef1234\n`;
      const repoBCreate = await sdkB.createTicket({
        id: "01",
        status: "open",
        body: repoBBody,
      });
      assert.equal(repoBCreate.archiveStatus?.state, "queued");

      // Repo A create 07 depending on local-only 08, then update deps on 07 -> 08 MUST NOT be archived!
      const create07 = await sdkA.createTicket({
        id: "07",
        status: "open",
        blockedBy: ["08"],
        body: `# Ticket 07\nRef: ${decoyRefUrl}\n`,
      });
      assert.equal(create07.archiveStatus?.state, "queued");

      const deps07 = await sdkA.updateTicketDeps({
        ticketId: "07",
        blockedBy: [],
      });
      assert.equal(deps07.archiveStatus?.state, "queued");

      await sdkA.updateTicketDeps({
        ticketId: "07",
        blockedBy: ["08"],
      });

      // Pure queries and pre-check rejections must create ZERO observations
      await sdkA.checkGraph();
      await sdkA.listTickets();
      await sdkA.showTicket({ ticketId: "07" });
      await sdkA.listHistory({ graphId: graphA });
      await assert.rejects(() =>
        sdkA.batchCreateTickets({
          tickets: [
            { ref: "a", status: "open", blockedBy: ["b"], body: "# A" },
            { ref: "b", status: "open", blockedBy: ["a"], body: "# B" },
          ],
        }),
      );
      await assert.rejects(() =>
        sdkA.updateTicketDeps({ ticketId: "07", blockedBy: ["999"] }),
      );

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
          status: idx % 2 === 0 ? "in_progress" : "open",
        });
        assert.equal(res.historyRecorded, true);
        assert.equal(res.archiveStatus?.state, "queued");
        assert.equal(res.archiveStatus?.queued, true);
        assert.ok(res.archiveStatus?.factId !== undefined);
        faultFactIds.push(res.archiveStatus.factId);
      }

      // Exercise batch with mid-execution write failure (written / failed / not_attempted)
      // using a regular file blocker at issues/batch-blocker/03.md (ENOTDIR, works even as root).
      writeFileSync(
        path.join(repoB, "issues", "batch-blocker"),
        "blocker",
        "utf8",
      );
      let partialBatchFactId: string | undefined;
      try {
        await sdkB.batchCreateTickets({
          tickets: [
            {
              ref: "ok_first",
              id: "02",
              status: "open",
              body: "# Batch OK 02\n",
            },
            {
              ref: "fail_second",
              id: "03",
              status: "open",
              filename: "batch-blocker/03.md",
              body: "# Batch Fail 03\n",
            },
            {
              ref: "skip_third",
              id: "04",
              status: "open",
              body: "# Batch Skipped 04\n",
            },
          ],
        });
        assert.fail("Expected batchCreateTickets to fail mid-execution");
      } catch (error) {
        const err = error as {
          code?: string;
          details?: {
            archiveStatus?: { state: string; queued: boolean; factId?: string };
            items?: { fileState: string }[];
          };
        };
        assert.equal(err.code, "TICKET_STORAGE_ERROR");
        assert.equal(err.details?.archiveStatus?.state, "queued");
        assert.equal(err.details?.archiveStatus?.queued, true);
        partialBatchFactId = err.details?.archiveStatus?.factId;
        assert.deepStrictEqual(
          err.details?.items?.map((i) => i.fileState),
          ["written", "failed", "not_attempted"],
        );
      }
      assert.ok(partialBatchFactId !== undefined);

      // File write failure via CLI text output is clearly distinct from history gaps and queued archive.
      const fileFailRes = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: [
          "tickets",
          "create",
          "--id",
          "06",
          "--status",
          "open",
          "--filename",
          "batch-blocker/06.md",
          "--body",
          "# Write fail 06",
          "--output",
          "text",
        ],
        cwd: repoB,
        env: baseEnv,
      });
      assert.equal(fileFailRes.code, 1);
      assert.match(fileFailRes.stderr, /TICKET_STORAGE_ERROR/u);
      assert.match(fileFailRes.stderr, /Archive: queued/u);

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
      const gapSdk = createTicketsClient({
        cwd: repoB,
        env: {
          ...baseEnv,
          STAR_STATE_DIR: tempGapState,
          STAR_SOCKET_PATH: path.join(root, "gap.sock"),
        },
      });
      const gapRes = await gapSdk.createTicket({
        id: "10",
        status: "open",
        body: "# History gap test 10\n",
      });
      assert.equal(gapRes.fileWritten, true);
      assert.equal(gapRes.historyRecorded, false);
      assert.ok(gapRes.historyGap !== undefined);
      assert.equal(gapRes.archiveStatus?.state, "queued");
      assert.equal(gapRes.archiveStatus?.queued, true);

      // Recover Hub and wait until all queued observations (including node-gap's) are delivered and confirmed!
      faultMode = "ok";
      await waitFor(
        async () => {
          const res = await fetch(
            `${realHub.baseUrl}/api/v2/ticket-observations?limit=100`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          if (!res.ok) {
            return undefined;
          }
          const page = hubTicketObservationsPageResponseSchema.parse(
            await res.json(),
          );
          const obsIds = new Set(page.items.map((o) => o.factId));
          const allFaultsArrived = faultFactIds.every((id) => obsIds.has(id));
          if (
            allFaultsArrived &&
            obsIds.has(partialBatchFactId!) &&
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
          `${realHub.baseUrl}/api/v2/ticket-observations?limit=100`,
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

      // --- AC6: Read back offline via standalone star-hub CLI after source node stopped ---
      const readEnv = {
        HOME: root,
        PATH: emptyBin,
        STAR_HUB_READ_URL: realHub.baseUrl,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };

      const graphsOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "graphs"],
        env: readEnv,
        cwd: root,
      });
      assert.equal(graphsOut.code, 0, graphsOut.stderr);
      const graphs = hubTicketGraphsPageResponseSchema.parse(
        (JSON.parse(graphsOut.stdout) as { data: unknown }).data,
      );
      assert.deepStrictEqual(
        graphs.items.map((g) => g.ticketGraphId).toSorted(),
        [graphA, graphB].toSorted(),
      );

      // Graph A: ticket 07 exists, while local-only 08, conflicted 90, and paused 91 MUST be absent!
      const graphATicketsOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "list", graphA],
        env: readEnv,
        cwd: root,
      });
      assert.equal(graphATicketsOut.code, 0, graphATicketsOut.stderr);
      const graphATickets = hubGraphTicketsPageResponseSchema.parse(
        (JSON.parse(graphATicketsOut.stdout) as { data: unknown }).data,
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
        const histOut = await runNodeCli({
          entry: STAR_HUB_CLI_ENTRY,
          args: [
            "tickets",
            "history",
            graphA,
            "07",
            "--include-content",
            "--limit",
            "2",
            ...(cursor !== undefined ? ["--cursor", cursor] : []),
          ],
          env: readEnv,
          cwd: root,
        });
        assert.equal(histOut.code, 0, histOut.stderr);
        const page = hubTicketHistoryPageResponseSchema.parse(
          (JSON.parse(histOut.stdout) as { data: unknown }).data,
        );
        collected07.push(...page.items);
        if (page.nextCursor === undefined) {
          break;
        }
        cursor = page.nextCursor;
      }
      assert.equal(collected07.length, 8);
      assert.ok(collected07.every((item) => item.filePath === "issues/07.md"));
      assert.ok(
        collected07[0]?.content?.includes(`Ref: ${decoyRefUrl}`) === true,
      );

      // Graph B partial batch observation preserves written / failed / not_attempted
      const batchDetailOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "observation",
          partialBatchFactId,
          "--include-content",
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(batchDetailOut.code, 0, batchDetailOut.stderr);
      const batchDetail = hubTicketObservationDetailResponseSchema.parse(
        (JSON.parse(batchDetailOut.stdout) as { data: unknown }).data,
      );
      assert.deepStrictEqual(
        batchDetail.items.map((item) => ({
          ticketId: item.ticketId,
          ref: item.ref,
          fileState: item.fileState,
          historyState: item.historyState,
        })),
        [
          {
            ticketId: "02",
            ref: "ok_first",
            fileState: "written",
            historyState: "recorded",
          },
          {
            ticketId: "03",
            ref: "fail_second",
            fileState: "failed",
            historyState: "recorded",
          },
          {
            ticketId: "04",
            ref: "skip_third",
            fileState: "not_attempted",
            historyState: "not_attempted",
          },
        ],
      );
      assert.equal(
        batchDetail.items[0]?.content?.includes("# Batch OK 02"),
        true,
      );
      assert.equal(batchDetail.items[1]?.error?.code, "TICKET_STORAGE_ERROR");

      // Local history gap observation recorded as incomplete_gap with historyState=failed
      assert.ok(gapRes.archiveStatus?.factId !== undefined);
      const gapDetailOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "observation", gapRes.archiveStatus.factId],
        env: readEnv,
        cwd: root,
      });
      assert.equal(gapDetailOut.code, 0, gapDetailOut.stderr);
      const gapDetail = hubTicketObservationDetailResponseSchema.parse(
        (JSON.parse(gapDetailOut.stdout) as { data: unknown }).data,
      );
      assert.equal(gapDetail.completeness, "incomplete_gap");
      assert.equal(gapDetail.items[0]?.historyState, "failed");
      assert.ok((gapDetail.gaps?.length ?? 0) >= 1);

      // Graph B init observation kept complete_manifest with empty manifestTicketIds
      assert.ok(repoBInit.data.archiveStatus?.factId !== undefined);
      const initDetailOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "observation", repoBInit.data.archiveStatus.factId],
        env: readEnv,
        cwd: root,
      });
      assert.equal(initDetailOut.code, 0, initDetailOut.stderr);
      const initDetail = hubTicketObservationDetailResponseSchema.parse(
        (JSON.parse(initDetailOut.stdout) as { data: unknown }).data,
      );
      assert.equal(initDetail.completeness, "complete_manifest");
      assert.deepStrictEqual(initDetail.manifestTicketIds, []);
      assert.deepStrictEqual(initDetail.graphConfig?.completedStatuses, [
        "done",
      ]);

      // Graph B ticket 01 preserves verbatim links without fetching
      const b01HistOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "history", graphB, "01", "--include-content"],
        env: readEnv,
        cwd: root,
      });
      assert.equal(b01HistOut.code, 0, b01HistOut.stderr);
      const b01Hist = hubTicketHistoryPageResponseSchema.parse(
        (JSON.parse(b01HistOut.stdout) as { data: unknown }).data,
      );
      assert.ok(b01Hist.items[0]?.content?.includes(repoBBody.trim()));

      // Confirm zero duplicates and zero credentials/argv/env leaks across all archived facts
      const allObsOut = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "observations", "--limit", "100"],
        env: readEnv,
        cwd: root,
      });
      assert.equal(allObsOut.code, 0, allObsOut.stderr);
      const allObs = hubTicketObservationsPageResponseSchema.parse(
        (JSON.parse(allObsOut.stdout) as { data: unknown }).data,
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
});
