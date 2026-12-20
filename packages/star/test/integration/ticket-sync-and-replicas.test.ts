import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
  archiveExportOutputSchema,
  computeArchiveFactContentSha256,
  hubGraphTicketsPageResponseSchema,
  hubIngestBatchRequestSchema,
  hubTicketGraphsPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  hubTicketObservationsPageResponseSchema,
  ticketExportRecordSchema,
  type ArchiveFact,
  type TicketExportRecord,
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

const INGEST_TOKEN = "tok_ingest_ticket21_secret";
const READ_TOKEN = "tok_read_ticket21_secret";

function sha256Hex(text: string): string {
  return createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
}

function makeFact<T extends ArchiveFact["factType"]>(input: {
  readonly factId: string;
  readonly factType: T;
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Extract<ArchiveFact, { factType: T }>["subject"];
  readonly payload: Extract<ArchiveFact, { factType: T }>["payload"];
}): ArchiveFact {
  const envelope = {
    factId: input.factId,
    factType: input.factType,
    nodeId: input.nodeId,
    observedAt: input.observedAt,
    subject: input.subject,
    payload: input.payload,
  };
  return {
    ...envelope,
    contentSha256: computeArchiveFactContentSha256(envelope),
  } as ArchiveFact;
}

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
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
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
        ...(options.uid !== undefined ? { uid: options.uid } : {}),
        ...(options.gid !== undefined ? { gid: options.gid } : {}),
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

void describe("ticket 21: full graph sync, fork-id, multi-replica isolation, and offline ticket-window export", () => {
  void it("covers local-only edits -> sync, offline queue replay vs distinct re-sync, complete_manifest vs partial_write vs incomplete_gap (including real EACCES), multi-replica heads, fork-id, and offline star-hub export", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "star-t21-"));
    const stateDir = path.join(root, "state-v2");
    const wtA = path.join(root, "wt-a");
    const wtB = path.join(root, "wt-b");
    const wtFork = path.join(root, "wt-fork");
    const emptyBin = path.join(root, "empty-bin");
    const socketPath = path.join(root, "s.sock");
    mkdirSync(wtA, { recursive: true });
    mkdirSync(wtB, { recursive: true });
    mkdirSync(wtFork, { recursive: true });
    mkdirSync(emptyBin, { recursive: true });
    if (process.getuid?.() === 0) {
      chmodSync(root, 0o755);
      chmodSync(emptyBin, 0o755);
    }

    const realHub = await startBuiltHubServer({
      dbPath: path.join(root, "hub-v2.sqlite"),
      ingestToken: INGEST_TOKEN,
      readToken: READ_TOKEN,
    });

    let offline = false;
    const capturedBatches: unknown[] = [];
    const hubProxy = http.createServer(async (req, res) => {
      if (offline) {
        req.socket.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const bodyBytes = Buffer.concat(chunks);
      if (req.method === "POST" && req.url === "/api/v2/ingest/batch") {
        try {
          capturedBatches.push(JSON.parse(bodyBytes.toString("utf8")));
        } catch {
          // Ignore malformed payloads in proxy capture.
        }
      }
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
    await new Promise<void>((resolve) =>
      hubProxy.listen(0, "127.0.0.1", resolve),
    );
    const proxyAddr = hubProxy.address();
    assert.ok(proxyAddr !== null && typeof proxyAddr !== "string");
    const hubUrl = `http://127.0.0.1:${String(proxyAddr.port)}`;

    const baseEnv: Record<string, string> = {
      HOME: root,
      PATH: emptyBin,
      STAR_STATE_DIR: stateDir,
      STAR_SOCKET_PATH: socketPath,
      STAR_HUB_SYNC_INTERVAL_MS: "100",
    };

    const starClient = createStarClient({ cwd: wtA, env: baseEnv });
    const sdkA = createTicketsClient({ cwd: wtA, env: baseEnv });
    const sdkB = createTicketsClient({ cwd: wtB, env: baseEnv });
    const sdkFork = createTicketsClient({ cwd: wtFork, env: baseEnv });
    const eaccesRoot = path.join(root, "eacces-case");
    const eaccesState = path.join(eaccesRoot, "state");
    const eaccesWt = path.join(eaccesRoot, "wt-eacces");
    const eaccesSockDir = path.join(eaccesRoot, "sock");
    const eaccesSock = path.join(eaccesSockDir, "e.sock");
    const eaccesStar = createStarClient({
      cwd: eaccesWt,
      env: {
        ...baseEnv,
        HOME: eaccesRoot,
        STAR_STATE_DIR: eaccesState,
        STAR_SOCKET_PATH: eaccesSock,
      },
    });

    try {
      // --- AC1: Local-only changes 甲 -> 乙 -> 丙, then enable reporting and explicitly sync ---
      const initRes = await sdkA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const graphId = initRes.ticketGraphId;
      await sdkA.createTicket({
        id: "01",
        status: "open",
        body: "# Ticket 01\nVERSION_ALPHA_甲\n",
      });
      const ticket01Path = path.join(wtA, "issues", "01.md");
      // Edit locally from 甲 -> 乙 via Star status update (records local history) and 乙 -> 丙 on disk.
      await sdkA.updateTicketStatus({
        ticketIds: ["01"],
        status: "in_progress",
      });
      writeFileSync(
        ticket01Path,
        readFileSync(ticket01Path, "utf8").replace(
          "VERSION_ALPHA_甲",
          "VERSION_BETA_乙",
        ),
        "utf8",
      );
      await sdkA.updateTicketStatus({ ticketIds: ["01"], status: "review" });
      const mdGamma = readFileSync(ticket01Path, "utf8").replace(
        "VERSION_BETA_乙",
        "VERSION_GAMMA_丙",
      );
      writeFileSync(ticket01Path, mdGamma, "utf8");

      // Also create 07 and 08 locally before enabling reporting for AC3/AC4.
      await sdkA.createTicket({
        id: "07",
        status: "open",
        blockedBy: ["08"],
        body: "# Ticket 07\nINITIAL_07\n",
      });
      await sdkA.createTicket({
        id: "08",
        status: "open",
        body: "# Ticket 08\nINITIAL_08\n",
      });

      const localHistoryBefore = await sdkA.listHistory({
        graphId,
        ticketId: "01",
        includeContent: true,
      });
      assert.ok(localHistoryBefore.items.length >= 3);
      assert.equal(existsSync(path.join(stateDir, "star.sqlite")), false);

      // Copy wtA -> wtB and wtFork sharing the same ticketGraphId before enabling reporting.
      const copyGraphTo = (dest: string) => {
        mkdirSync(path.join(dest, "issues"), { recursive: true });
        writeFileSync(
          path.join(dest, "star-tickets.json"),
          readFileSync(path.join(wtA, "star-tickets.json")),
        );
        for (const name of ["01.md", "07.md", "08.md"]) {
          writeFileSync(
            path.join(dest, "issues", name),
            readFileSync(path.join(wtA, "issues", name)),
          );
        }
      };
      copyGraphTo(wtB);
      copyGraphTo(wtFork);

      // Enable Hub reporting (must NOT backfill 甲, 乙, or prior timestamps/origins).
      await starClient.configureNode({
        nodeName: "node-t21",
        hubUrl,
        ingestToken: INGEST_TOKEN,
      });

      const sync1Cli = await runNodeCli({
        entry: STAR_CLI_ENTRY,
        args: ["tickets", "sync"],
        cwd: wtA,
        env: baseEnv,
      });
      assert.equal(sync1Cli.code, 0, sync1Cli.stderr);
      const sync1 = (
        JSON.parse(sync1Cli.stdout) as {
          data: {
            factId: string;
            observedAt: string;
            completeness: string;
            manifestTicketIds: string[];
            archiveStatus: { state: string; queued: boolean; factId: string };
          };
        }
      ).data;
      assert.equal(sync1.completeness, "complete");
      assert.deepStrictEqual(sync1.manifestTicketIds, ["01", "07", "08"]);
      assert.equal(sync1.archiveStatus.state, "queued");
      assert.equal(sync1.archiveStatus.queued, true);

      // --- AC2: Retransmit exact same sync (same factId -> idempotent) vs run sync again (new factId) ---
      await waitFor(
        async () => {
          const res = await fetch(
            `${realHub.baseUrl}/api/v2/ticket-observations/${sync1.factId}`,
            { headers: { authorization: `Bearer ${READ_TOKEN}` } },
          );
          return res.ok ? await res.json() : undefined;
        },
        10_000,
        "sync1 delivered to Hub",
      );

      // Find exact serialized sync1 fact from proxy capture and replay it directly to Hub.
      let sync1Fact: ArchiveFact | undefined;
      let sync1Blobs: unknown[] = [];
      for (const rawBatch of capturedBatches) {
        const parsed = hubIngestBatchRequestSchema.safeParse(rawBatch);
        if (!parsed.success) {
          continue;
        }
        const found = parsed.data.facts.find((f) => f.factId === sync1.factId);
        if (found !== undefined) {
          sync1Fact = found;
          sync1Blobs = parsed.data.blobs;
          break;
        }
      }
      assert.ok(sync1Fact !== undefined);
      const replayRes = await fetch(`${realHub.baseUrl}/api/v2/ingest/batch`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${INGEST_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          nodeId: "node-t21",
          sentAt: new Date().toISOString(),
          blobs: sync1Blobs,
          facts: [sync1Fact],
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayAck = (await replayRes.json()) as {
        acked: { factId: string; disposition: string }[];
      };
      assert.equal(replayAck.acked[0]?.disposition, "duplicate_same_content");

      // Second explicit sync generates a NEW factId and observedAt.
      await new Promise((resolve) => setTimeout(resolve, 15));
      const sync2 = await sdkA.syncGraph();
      assert.ok(sync2.factId !== undefined && sync2.factId !== sync1.factId);
      assert.notEqual(sync2.observedAt, sync1.observedAt);

      // Offline writes while reporting is enabled: both versions queued and later delivered with original observedAt.
      offline = true;
      const offlineWrite1 = await sdkA.updateTicketStatus({
        ticketIds: ["07"],
        status: "in_progress",
      });
      const offlineObs1 = offlineWrite1.archiveStatus?.factId;
      const offlineTime1 = offlineWrite1.archiveStatus?.observedAt;
      assert.ok(offlineObs1 !== undefined && offlineTime1 !== undefined);
      await new Promise((resolve) => setTimeout(resolve, 15));
      const offlineWrite2 = await sdkA.updateTicketStatus({
        ticketIds: ["07"],
        status: "resolved",
      });
      const offlineObs2 = offlineWrite2.archiveStatus?.factId;
      const offlineTime2 = offlineWrite2.archiveStatus?.observedAt;
      assert.ok(offlineObs2 !== undefined && offlineTime2 !== undefined);
      assert.notEqual(offlineObs1, offlineObs2);

      // Bring Hub back online -> both offline writes must arrive with original observedAt.
      const windowEndBeforeRecovery = new Date().toISOString();
      offline = false;
      await new Promise((resolve) => setTimeout(resolve, 50));

      // --- AC3: partial_write (07 only) vs complete_manifest (missing 08) vs incomplete_gap (corrupt + real EACCES) ---
      // First sync wtB while 08 is healthy so wtB has a live head for 08 on Hub.
      const wtBHealthySync = await sdkB.syncGraph();
      assert.equal(wtBHealthySync.complete, true);
      assert.deepStrictEqual(wtBHealthySync.manifestTicketIds, [
        "01",
        "07",
        "08",
      ]);
      assert.ok(wtBHealthySync.factId !== undefined);

      // Update only 07 on wtA -> partial_write without manifestTicketIds and without 08.
      const partial07Only = await sdkA.updateTicketStatus({
        ticketIds: ["07"],
        status: "in_progress",
      });
      const partial07FactId = partial07Only.archiveStatus?.factId;
      assert.ok(partial07FactId !== undefined);

      rmSync(path.join(wtA, "issues", "08.md"));
      const syncWithout08 = await sdkA.syncGraph();
      assert.equal(syncWithout08.complete, true);
      assert.deepStrictEqual(syncWithout08.manifestTicketIds, ["01", "07"]);
      assert.ok(syncWithout08.factId !== undefined);

      // Corrupt file triggers incomplete_gap without manifestTicketIds.
      writeFileSync(
        path.join(wtB, "issues", "08.md"),
        "---\nid: '08'\nstatus: [\n---\n",
        "utf8",
      );
      const syncCorrupt = await sdkB.syncGraph();
      assert.equal(syncCorrupt.complete, false);
      assert.equal(syncCorrupt.manifestTicketIds, undefined);
      assert.ok(syncCorrupt.gaps.length >= 1);
      assert.ok(syncCorrupt.factId !== undefined);

      // Real EACCES gap when running as root (chmod alone never blocks uid 0).
      let eaccesFactId: string | undefined;
      if (process.getuid?.() === 0) {
        mkdirSync(eaccesState, { recursive: true, mode: 0o700 });
        mkdirSync(eaccesSockDir, { recursive: true, mode: 0o700 });
        mkdirSync(path.join(eaccesWt, "issues"), { recursive: true });
        writeFileSync(
          path.join(eaccesWt, "star-tickets.json"),
          readFileSync(path.join(wtA, "star-tickets.json")),
        );
        writeFileSync(
          path.join(eaccesWt, "issues", "07.md"),
          readFileSync(path.join(wtA, "issues", "07.md")),
        );
        writeFileSync(
          path.join(eaccesWt, "issues", "08.md"),
          readFileSync(path.join(wtB, "issues", "08.md")),
        );
        await eaccesStar.configureNode({
          nodeName: "node-eacces",
          hubUrl,
          ingestToken: INGEST_TOKEN,
        });
        // Make state and socket dir writable by nobody (65534), keep 08.md root-owned 0o600.
        chmodSync(eaccesRoot, 0o755);
        chmodSync(eaccesWt, 0o755);
        chmodSync(path.join(eaccesWt, "issues"), 0o755);
        chmodSync(path.join(eaccesWt, "issues", "07.md"), 0o644);
        chmodSync(path.join(eaccesWt, "star-tickets.json"), 0o644);
        chownSync(eaccesSockDir, 65534, 65534);
        chownSync(eaccesState, 65534, 65534);
        for (const entry of ["config.json", "node-identity.json"]) {
          const p = path.join(eaccesState, entry);
          if (existsSync(p)) {
            chownSync(p, 65534, 65534);
          }
        }
        chmodSync(path.join(eaccesWt, "issues", "08.md"), 0o600);
        // Also place an unreadable subdirectory to verify directory gap filePath preservation.
        const restrictedDir = path.join(eaccesWt, "issues", "restricted");
        mkdirSync(restrictedDir, { mode: 0o700 });

        const eaccesSyncRes = await runNodeCli({
          entry: STAR_CLI_ENTRY,
          args: ["tickets", "sync"],
          cwd: eaccesWt,
          env: {
            ...baseEnv,
            HOME: eaccesRoot,
            STAR_STATE_DIR: eaccesState,
            STAR_SOCKET_PATH: eaccesSock,
          },
          uid: 65534,
          gid: 65534,
        });
        assert.equal(eaccesSyncRes.code, 0, eaccesSyncRes.stderr);
        const eaccesParsed = (
          JSON.parse(eaccesSyncRes.stdout) as {
            data: {
              complete: boolean;
              manifestTicketIds?: string[];
              gaps: { code: string; filePath?: string }[];
              factId?: string;
            };
          }
        ).data;
        assert.equal(eaccesParsed.complete, false);
        assert.equal(eaccesParsed.manifestTicketIds, undefined);
        assert.ok(eaccesParsed.gaps.length >= 2);
        eaccesFactId = eaccesParsed.factId;
        assert.ok(eaccesFactId !== undefined);
      }

      // --- AC4: fork-id creates new ticketGraphId preserving previousTicketGraphId ---
      const forked = await sdkFork.forkGraphId();
      assert.notEqual(forked.ticketGraphId, graphId);
      assert.equal(forked.previousTicketGraphId, graphId);
      const forkedSync = await sdkFork.syncGraph();
      assert.ok(forked.factId !== undefined && forkedSync.factId !== undefined);

      // Ingest an adjacent execution fact in the exact same time window to verify AC5 non-leakage.
      const promptBytes = Buffer.from("Adjacent session prompt", "utf8");
      const adjSession = makeFact({
        factId: "fct_t21_adj_ses",
        factType: "session_state",
        nodeId: "node-t21",
        observedAt: sync1.observedAt,
        subject: { sessionId: "ses_t21_adj" },
        payload: {
          sessionId: "ses_t21_adj",
          nodeId: "node-t21",
          lifecycle: "open",
          summaryStatus: "idle",
          executionTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          allowNestedDispatch: false,
          workspace: {
            mode: "inherit",
            requestedCwd: wtA,
            effectiveCwd: wtA,
            keepWorktree: false,
            worktreeRetained: false,
          },
          archiveMode: "hub",
          nativeContextRecoverable: true,
          turnCount: 0,
          createdAt: sync1.observedAt,
          updatedAt: sync1.observedAt,
        },
      });
      const adjTurn = makeFact({
        factId: "fct_t21_adj_trn",
        factType: "turn_observation",
        nodeId: "node-t21",
        observedAt: sync1.observedAt,
        subject: { sessionId: "ses_t21_adj", turnId: "trn_t21_adj" },
        payload: {
          turnId: "trn_t21_adj",
          sessionId: "ses_t21_adj",
          turnSeq: 1,
          status: "completed",
          requestedTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          promptBlobHash: sha256Hex("Adjacent session prompt"),
          replyDeliveryStatus: "no_reply_body",
          hasTranscriptGap: false,
          startedAt: sync1.observedAt,
          endedAt: sync1.observedAt,
        },
      });
      assert.equal(
        (
          await fetch(`${realHub.baseUrl}/api/v2/ingest/batch`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${INGEST_TOKEN}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              nodeId: "node-t21",
              sentAt: new Date().toISOString(),
              blobs: [
                {
                  blobHash: sha256Hex("Adjacent session prompt"),
                  byteLength: promptBytes.byteLength,
                  encoding: "base64",
                  contentBase64: promptBytes.toString("base64"),
                },
              ],
              facts: [adjSession, adjTurn],
            }),
          })
        ).status,
        200,
      );

      // Wait for all queued facts to be confirmed on Hub.
      const expectedFactIds = [
        sync1.factId,
        sync2.factId,
        offlineObs1,
        offlineObs2,
        wtBHealthySync.factId,
        partial07FactId,
        syncWithout08.factId,
        syncCorrupt.factId,
        forked.factId,
        forkedSync.factId,
        ...(eaccesFactId !== undefined ? [eaccesFactId] : []),
      ];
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
          const arrived = new Set(page.items.map((o) => o.factId));
          return expectedFactIds.every((id) => arrived.has(id))
            ? page
            : undefined;
        },
        15_000,
        "all ticket 21 observations confirmed on Hub",
      ).catch(async (err) => {
        const res = await fetch(
          `${realHub.baseUrl}/api/v2/ticket-observations?limit=100`,
          { headers: { authorization: `Bearer ${READ_TOKEN}` } },
        );
        const page = (await res.json()) as { items?: { factId: string }[] };
        const arrived = new Set((page.items ?? []).map((o) => o.factId));
        const missing = expectedFactIds.filter((id) => !arrived.has(id));
        const st = await starClient.getDaemonStatus().catch((e) => String(e));
        const est = await eaccesStar.getDaemonStatus().catch((e) => String(e));
        throw new Error(
          `${String(err)}\nmissing=${JSON.stringify(missing)}\narrived=${JSON.stringify([...arrived])}\nstarStatus=${JSON.stringify(st)}\neaccesStatus=${JSON.stringify(est)}`,
        );
      });

      // --- AC6: Stop all source daemons completely before offline readback & export ---
      if (process.getuid?.() === 0) {
        await eaccesStar.stopDaemon().catch(() => {});
      }
      await waitFor(
        async () => {
          const res = await starClient.stopDaemon();
          return res.stopped ? res : undefined;
        },
        10_000,
        "source node daemon stopped",
      );

      const readEnv = {
        HOME: root,
        PATH: emptyBin,
        STAR_HUB_READ_URL: realHub.baseUrl,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      };

      // Verify AC1: Hub only received gamma version of 01, never alpha or beta.
      const hist01Res = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: ["tickets", "history", graphId, "01", "--include-content"],
        env: readEnv,
        cwd: root,
      });
      assert.equal(hist01Res.code, 0, hist01Res.stderr);
      const hist01Body = hist01Res.stdout;
      assert.match(hist01Body, /VERSION_GAMMA_丙/u);
      assert.equal(hist01Body.includes("VERSION_ALPHA_甲"), false);
      assert.equal(hist01Body.includes("VERSION_BETA_乙"), false);

      // Verify AC2: sync1 and sync2 remain two distinct sync observations.
      const syncObsRes = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "observations",
          "--node",
          "node-t21",
          "--graph",
          graphId,
          "--operation",
          "sync",
          "--limit",
          "2",
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(syncObsRes.code, 0, syncObsRes.stderr);
      const syncObsP1 = hubTicketObservationsPageResponseSchema.parse(
        (JSON.parse(syncObsRes.stdout) as { data: unknown }).data,
      );
      assert.equal(syncObsP1.totalCount, 5); // wtA sync1, sync2, syncWithout08 + wtB healthy + syncCorrupt
      assert.ok(syncObsP1.nextCursor !== undefined);
      const syncObsP2Res = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "observations",
          "--node",
          "node-t21",
          "--graph",
          graphId,
          "--operation",
          "sync",
          "--limit",
          "3",
          "--cursor",
          syncObsP1.nextCursor,
        ],
        env: readEnv,
        cwd: root,
      });
      const syncObsP2 = hubTicketObservationsPageResponseSchema.parse(
        (JSON.parse(syncObsP2Res.stdout) as { data: unknown }).data,
      );
      const syncIds = [...syncObsP1.items, ...syncObsP2.items].map(
        (o) => o.factId,
      );
      assert.ok(syncIds.includes(sync1.factId));
      assert.ok(syncIds.includes(sync2.factId));
      assert.equal(new Set(syncIds).size, 5);

      // Verify AC3: compare partial_write (07 only), complete_manifest without 08, and incomplete_gap (corrupt + EACCES).
      const partial07Detail = hubTicketObservationDetailResponseSchema.parse(
        (
          JSON.parse(
            (
              await runNodeCli({
                entry: STAR_HUB_CLI_ENTRY,
                args: ["tickets", "observation", partial07FactId],
                env: readEnv,
                cwd: root,
              })
            ).stdout,
          ) as { data: unknown }
        ).data,
      );
      assert.equal(partial07Detail.completeness, "partial_write");
      assert.equal(partial07Detail.manifestTicketIds, undefined);
      assert.deepStrictEqual(
        partial07Detail.items.map((item) => item.ticketId),
        ["07"],
      );

      const syncWithout08Detail =
        hubTicketObservationDetailResponseSchema.parse(
          (
            JSON.parse(
              (
                await runNodeCli({
                  entry: STAR_HUB_CLI_ENTRY,
                  args: ["tickets", "observation", syncWithout08.factId],
                  env: readEnv,
                  cwd: root,
                })
              ).stdout,
            ) as { data: unknown }
          ).data,
        );
      assert.equal(syncWithout08Detail.completeness, "complete_manifest");
      assert.deepStrictEqual(syncWithout08Detail.manifestTicketIds, [
        "01",
        "07",
      ]);
      assert.ok(syncWithout08Detail.graphConfig !== undefined);

      const syncCorruptDetail = hubTicketObservationDetailResponseSchema.parse(
        (
          JSON.parse(
            (
              await runNodeCli({
                entry: STAR_HUB_CLI_ENTRY,
                args: ["tickets", "observation", syncCorrupt.factId],
                env: readEnv,
                cwd: root,
              })
            ).stdout,
          ) as { data: unknown }
        ).data,
      );
      assert.equal(syncCorruptDetail.completeness, "incomplete_gap");
      assert.equal(syncCorruptDetail.manifestTicketIds, undefined);
      assert.ok((syncCorruptDetail.gaps?.length ?? 0) >= 1);

      if (eaccesFactId !== undefined) {
        const eaccesDetail = hubTicketObservationDetailResponseSchema.parse(
          (
            JSON.parse(
              (
                await runNodeCli({
                  entry: STAR_HUB_CLI_ENTRY,
                  args: ["tickets", "observation", eaccesFactId],
                  env: readEnv,
                  cwd: root,
                })
              ).stdout,
            ) as { data: unknown }
          ).data,
        );
        assert.equal(eaccesDetail.completeness, "incomplete_gap");
        assert.equal(eaccesDetail.manifestTicketIds, undefined);
        assert.ok(
          eaccesDetail.gaps?.some((g) => g.filePath === "issues/08.md") ===
            true,
        );
        assert.ok(
          eaccesDetail.gaps?.some((g) => g.filePath === "issues/restricted") ===
            true,
        );
      }

      // Verify AC4: wtA marks 08 absent_in_latest_manifest=true while wtB stays false; fork graph is independently queryable.
      const graphsOut = hubTicketGraphsPageResponseSchema.parse(
        (
          JSON.parse(
            (
              await runNodeCli({
                entry: STAR_HUB_CLI_ENTRY,
                args: ["tickets", "graphs"],
                env: readEnv,
                cwd: root,
              })
            ).stdout,
          ) as { data: unknown }
        ).data,
      );
      assert.deepStrictEqual(
        graphsOut.items.map((g) => g.ticketGraphId).toSorted(),
        [graphId, forked.ticketGraphId].toSorted(),
      );

      const headsOut = hubGraphTicketsPageResponseSchema.parse(
        (
          JSON.parse(
            (
              await runNodeCli({
                entry: STAR_HUB_CLI_ENTRY,
                args: ["tickets", "list", graphId],
                env: readEnv,
                cwd: root,
              })
            ).stdout,
          ) as { data: unknown }
        ).data,
      );
      const wtA08 = headsOut.items.find(
        (h) => h.copyRoot === wtA && h.ticketId === "08",
      );
      const wtB08 = headsOut.items.find(
        (h) => h.copyRoot === wtB && h.ticketId === "08",
      );
      assert.equal(wtA08?.absentInLatestManifest, true);
      assert.equal(wtB08?.absentInLatestManifest, false);

      // Verify AC5: offline export by node + original observedAt window includes backfilled offline writes
      // and excludes adjacent execution records.
      const offlineWindowOut = path.join(root, "exp-window");
      const offlineExpRes = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "export",
          "--out",
          offlineWindowOut,
          "--node",
          "node-t21",
          "--graph",
          graphId,
          "--from",
          sync1.observedAt,
          "--to",
          windowEndBeforeRecovery,
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(offlineExpRes.code, 0, offlineExpRes.stderr);
      const expSummary = archiveExportOutputSchema.parse(
        (JSON.parse(offlineExpRes.stdout) as { data: unknown }).data,
      );
      assert.equal(expSummary.complete, true);
      const exportedRecords: TicketExportRecord[] = readFileSync(
        path.join(offlineWindowOut, "archive.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => ticketExportRecordSchema.parse(JSON.parse(line)));
      const exportedFactIds = new Set(
        exportedRecords
          .filter((r) => r.recordType === "ticket_graph_observation")
          .map((r) => r.factId),
      );
      assert.ok(exportedFactIds.has(sync1.factId));
      assert.ok(exportedFactIds.has(sync2.factId));
      assert.ok(exportedFactIds.has(offlineObs1));
      assert.ok(exportedFactIds.has(offlineObs2));
      assert.equal(exportedFactIds.has("fct_t21_adj_ses"), false);
      assert.equal(exportedFactIds.has("fct_t21_adj_trn"), false);
      const offlineWrite1Obs = exportedRecords.find(
        (r) =>
          r.recordType === "ticket_graph_observation" &&
          r.factId === offlineObs1,
      );
      assert.equal(offlineWrite1Obs?.observedAt, offlineTime1);
      const offlineWrite2Obs = exportedRecords.find(
        (r) =>
          r.recordType === "ticket_graph_observation" &&
          r.factId === offlineObs2,
      );
      assert.equal(offlineWrite2Obs?.observedAt, offlineTime2);

      // Verify AC6: --strict blocks gap observation, empty export writes 0 bytes, and reserved names refuse overwrite.
      const strictGapDir = path.join(root, "exp-strict-gap");
      const strictGapRes = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "export",
          "--out",
          strictGapDir,
          "--node",
          "node-t21",
          "--graph",
          graphId,
          "--strict",
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(strictGapRes.code, 1);
      assert.match(strictGapRes.stderr, /EXPORT_INCOMPLETE/u);
      assert.equal(existsSync(strictGapDir), false);

      const emptyDir = path.join(root, "exp-empty");
      mkdirSync(emptyDir, { recursive: true });
      writeFileSync(path.join(emptyDir, "keep-note.txt"), "intact", "utf8");
      const emptyRes = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "export",
          "--out",
          emptyDir,
          "--from",
          "2027-06-01T00:00:00Z",
          "--to",
          "2027-06-02T00:00:00Z",
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(emptyRes.code, 0, emptyRes.stderr);
      assert.equal(
        readFileSync(path.join(emptyDir, "archive.jsonl"), "utf8"),
        "",
      );
      assert.equal(
        readFileSync(path.join(emptyDir, "keep-note.txt"), "utf8"),
        "intact",
      );
      const conflictRes = await runNodeCli({
        entry: STAR_HUB_CLI_ENTRY,
        args: [
          "tickets",
          "export",
          "--out",
          emptyDir,
          "--from",
          "2027-06-01T00:00:00Z",
          "--to",
          "2027-06-02T00:00:00Z",
        ],
        env: readEnv,
        cwd: root,
      });
      assert.equal(conflictRes.code, 1);
      assert.match(conflictRes.stderr, /EXPORT_DESTINATION_EXISTS/u);
      assert.equal(
        readFileSync(path.join(emptyDir, "keep-note.txt"), "utf8"),
        "intact",
      );
    } finally {
      await eaccesStar.stopDaemon().catch(() => {});
      await starClient.stopDaemon().catch(() => {});
      await new Promise<void>((resolve) => {
        hubProxy.closeAllConnections();
        hubProxy.close(() => resolve());
      });
      await realHub.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
