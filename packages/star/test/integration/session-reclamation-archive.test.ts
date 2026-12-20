import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "@boringparts/star";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  hubIngestBatchAckSchema,
  hubSessionDetailResponseSchema,
  sessionStateFactSchema,
  worktreeReclamationFactSchema,
  type ArchiveFact,
  type HubSessionDetailResponse,
} from "@star/protocol";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { withIsolatedTestEnv } from "../support/test-harness.ts";

const INGEST_TOKEN = "tok_ingest_wt_reclaim_17";
const READ_TOKEN = "tok_read_wt_reclaim_17";

function git(cwd: string, ...args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

async function reserveEphemeralPort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr === null || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to reserve ephemeral port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function startHubServer(options: {
  readonly dbPath: string;
  readonly port?: number;
}): Promise<{
  readonly port: number;
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}> {
  const port = options.port ?? (await reserveEphemeralPort());
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        PORT: String(port),
        HOST: "127.0.0.1",
        STAR_HUB_DB_PATH: options.dbPath,
        STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderrBuf = "";
  server.stderr?.setEncoding("utf8");
  server.stderr?.on("data", (chunk: string) => {
    stderrBuf += chunk;
  });

  const stop = async (): Promise<void> => {
    if (server.exitCode !== null || server.signalCode !== null) {
      return;
    }
    const closed = new Promise<void>((resolve) => {
      server.once("close", () => resolve());
    });
    server.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (server.exitCode === null) {
        server.kill("SIGKILL");
      }
    }, 3000);
    await closed;
    clearTimeout(timer);
  };

  try {
    const baseUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Hub startup timeout. stderr=${stderrBuf}`));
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
        rl.close();
        reject(
          new Error(
            `Hub exited early (code=${String(code)}, signal=${String(signal)}): ${stderrBuf}`,
          ),
        );
      });
    });
    return { port, baseUrl, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await check();
      if (val !== undefined) {
        return val;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  const detail =
    lastError instanceof Error
      ? lastError.message
      : lastError !== undefined
        ? JSON.stringify(lastError)
        : undefined;
  throw new Error(
    `Timed out waiting for ${label}${detail !== undefined ? `: ${detail}` : ""}`,
  );
}

async function fetchSessionDetail(
  hubUrl: string,
  sessionId: string,
): Promise<HubSessionDetailResponse | undefined> {
  const res = await fetch(`${hubUrl}/api/v2/sessions/${sessionId}`, {
    headers: { authorization: `Bearer ${READ_TOKEN}` },
  });
  if (res.status === 404) {
    return undefined;
  }
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
    HUB_ARCHIVE_PROTOCOL_VERSION,
  );
  return hubSessionDetailResponseSchema.parse(await res.json());
}

async function fetchSessionHistory(
  hubUrl: string,
  sessionId: string,
): Promise<{
  readonly items: readonly Extract<
    ArchiveFact,
    { readonly factType: "session_state" | "worktree_reclamation" }
  >[];
}> {
  const res = await fetch(
    `${hubUrl}/api/v2/execution-events?sessionId=${encodeURIComponent(sessionId)}&limit=100`,
    {
      headers: { authorization: `Bearer ${READ_TOKEN}` },
    },
  );
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
    HUB_ARCHIVE_PROTOCOL_VERSION,
  );
  const page = hubExecutionEventsPageResponseSchema.parse(await res.json());
  const items: Extract<
    ArchiveFact,
    { readonly factType: "session_state" | "worktree_reclamation" }
  >[] = [];
  for (const item of page.items) {
    const rawFact = {
      factId: item.factId,
      factType: item.factType,
      nodeId: item.nodeId,
      observedAt: item.observedAt,
      contentSha256: item.contentSha256,
      subject: item.subject,
      payload: item.payload,
    };
    if (item.factType === "session_state") {
      items.push(sessionStateFactSchema.parse(rawFact));
    } else if (item.factType === "worktree_reclamation") {
      items.push(worktreeReclamationFactSchema.parse(rawFact));
    }
  }
  return { items };
}

async function postFacts(
  hubUrl: string,
  nodeId: string,
  facts: readonly ArchiveFact[],
) {
  const res = await fetch(`${hubUrl}/api/v2/ingest/batch`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${INGEST_TOKEN}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      nodeId,
      sentAt: new Date().toISOString(),
      blobs: [],
      facts,
    }),
  });
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
    HUB_ARCHIVE_PROTOCOL_VERSION,
  );
  return hubIngestBatchAckSchema.parse(await res.json());
}

void describe("Session close and independent worktree reclamation archive facts", () => {
  void it(
    "records shared_in_use close without premature reclamation, emits independent worktree_reclamation after last release, retains dirty/explicit_keep/unconfirmed honestly, survives node stop + Hub restart, and stays non-regressive out of order",
    { timeout: 120_000 },
    async (t) => {
      const hubRoot = mkdtempSync(path.join(tmpdir(), "star-wt-reclaim-hub-"));
      const hubDbPath = path.join(hubRoot, "hub-v2.sqlite");
      const replayHubDbPath = path.join(hubRoot, "hub-replay-v2.sqlite");
      let hub = await startHubServer({ dbPath: hubDbPath });
      let replayHub:
        | {
            readonly port: number;
            readonly baseUrl: string;
            readonly stop: () => Promise<void>;
          }
        | undefined;
      t.after(async () => {
        await hub.stop();
        await replayHub?.stop();
        rmSync(hubRoot, { recursive: true, force: true });
      });

      let creatorSessionId = "";
      let creatorCloseFactId = "";
      let creatorReclaimFactId = "";
      let savedCommitHash = "";
      let savedPreservedRef = "";
      let repoDirForVerify = "";
      let keepSessionId = "";
      let dirtySessionId = "";
      let unconfirmedSessionId = "";
      let lateCloseFact!: ArchiveFact;
      let lateReclaimFact!: ArchiveFact;
      let sourceNodeId = "";
      const snapshotSentinel = "DO_NOT_ARCHIVE_REPO_SNAPSHOT_17";

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_NODE_NAME: "node-wt-17",
            STAR_HUB_SYNC_INTERVAL_MS: "50",
            STAR_HUB_RETRY_BASE_MS: "40",
            STAR_HUB_RETRY_MAX_MS: "120",
          },
        },
        async (ctx) => {
          repoDirForVerify = ctx.repoDir;
          sourceNodeId = "node-wt-17";
          const client = createStarClient({
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          // Configure node-wide Hub archiving via public SDK setup.
          const setupRes = await client.configureNode({
            hubUrl: hub.baseUrl,
            ingestToken: INGEST_TOKEN,
          });
          assert.equal(setupRes.archiveMode, "hub");

          // 1. Two sessions sharing a real Git worktree: creator + shared review session.
          const creator = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
          });
          creatorSessionId = creator.session.sessionId;
          const sharedWt = creator.session.workspace.worktreePath;
          assert.ok(sharedWt !== undefined);

          // Create a detached commit containing a unique sentinel so we can verify:
          // (a) preservedGitRef retrieves the commit in the original repo, and
          // (b) the Hub archive does NOT embed repository file contents / snapshots.
          writeFileSync(
            path.join(sharedWt, "detached-work.txt"),
            `${snapshotSentinel}\n`,
            "utf8",
          );
          git(sharedWt, "add", "detached-work.txt");
          git(sharedWt, "commit", "-q", "-m", "detached ticket 17 commit");
          savedCommitHash = git(sharedWt, "rev-parse", "HEAD");

          const borrower = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: sharedWt,
          });

          // Close creator while borrower is still active -> worktreeRetained: true, shared_in_use, no reclamation.
          const creatorClose = await client.closeSession({
            sessionId: creatorSessionId,
          });
          assert.equal(creatorClose.worktreeRetained, true);
          assert.equal(creatorClose.worktreeRetainedReason, "shared_in_use");
          assert.equal(creatorClose.reclamation, undefined);
          assert.equal(existsSync(sharedWt), true);

          const historyAfterCreatorClose = await waitFor(
            async () => {
              const hist = await fetchSessionHistory(
                hub.baseUrl,
                creatorSessionId,
              );
              const hasClosed = hist?.items.some(
                (item) =>
                  item.factType === "session_state" &&
                  item.payload.lifecycle === "closed",
              );
              return hasClosed ? hist : undefined;
            },
            15_000,
            "creator closed session_state fact on Hub",
          );
          const closedFact = historyAfterCreatorClose.items.find(
            (item) =>
              item.factType === "session_state" &&
              item.payload.lifecycle === "closed",
          );
          assert.ok(
            closedFact !== undefined && closedFact.factType === "session_state",
          );
          creatorCloseFactId = closedFact.factId;
          lateCloseFact = closedFact;
          assert.equal(closedFact.payload.workspace.worktreeRetained, true);
          assert.equal(
            closedFact.payload.workspace.worktreeRetainedReason,
            "shared_in_use",
          );
          assert.equal(closedFact.payload.workspace.reclamation, undefined);
          assert.equal(
            historyAfterCreatorClose.items.some(
              (item) => item.factType === "worktree_reclamation",
            ),
            false,
          );

          // 2. Close last shared user -> real reclamation occurs and independent worktree_reclamation drains.
          const borrowerClose = await client.closeSession({
            sessionId: borrower.session.sessionId,
          });
          assert.equal(borrowerClose.worktreeRetained, false);
          assert.ok(borrowerClose.reclamation !== undefined);
          assert.equal(existsSync(sharedWt), false);
          savedPreservedRef = borrowerClose.reclamation.preservedGitRef;
          assert.equal(borrowerClose.reclamation.commitHash, savedCommitHash);

          const historyAfterReclaim = await waitFor(
            async () => {
              const hist = await fetchSessionHistory(
                hub.baseUrl,
                creatorSessionId,
              );
              const rec = hist?.items.find(
                (item) => item.factType === "worktree_reclamation",
              );
              return rec !== undefined ? hist : undefined;
            },
            15_000,
            "creator worktree_reclamation fact on Hub",
          );
          const reclaimFact = historyAfterReclaim.items.find(
            (item) => item.factType === "worktree_reclamation",
          );
          assert.ok(
            reclaimFact !== undefined &&
              reclaimFact.factType === "worktree_reclamation",
          );
          creatorReclaimFactId = reclaimFact.factId;
          lateReclaimFact = reclaimFact;
          assert.notEqual(creatorReclaimFactId, creatorCloseFactId);
          assert.equal(reclaimFact.nodeId, sourceNodeId);
          assert.equal(reclaimFact.payload.outcome, "reclaimed");
          assert.equal(
            reclaimFact.payload.reclamation.commitHash,
            savedCommitHash,
          );
          assert.equal(
            reclaimFact.payload.reclamation.preservedGitRef,
            savedPreservedRef,
          );
          assert.equal(
            JSON.stringify(historyAfterReclaim).includes(snapshotSentinel),
            false,
            "Archive facts must not carry repository snapshots",
          );

          // Original close fact must remain unmodified (still worktreeRetained: true, no reclamation).
          const closeFactReFetched = historyAfterReclaim.items.find(
            (item) => item.factId === creatorCloseFactId,
          );
          assert.ok(
            closeFactReFetched !== undefined &&
              closeFactReFetched.factType === "session_state",
          );
          assert.equal(
            closeFactReFetched.payload.workspace.worktreeRetained,
            true,
          );
          assert.equal(
            closeFactReFetched.payload.workspace.reclamation,
            undefined,
          );

          // 3a. Explicit --keep-worktree shared release -> retained / explicit_keep, no reclamation.
          const keepCreator = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
          });
          keepSessionId = keepCreator.session.sessionId;
          const keepWt = keepCreator.session.workspace.worktreePath;
          assert.ok(keepWt !== undefined);
          const keepBorrower = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: keepWt,
          });
          await client.closeSession({
            sessionId: keepSessionId,
            keepWorktree: true,
          });
          // Must not emit worktree_reclamation while borrower is still active.
          await new Promise((r) => setTimeout(r, 150));
          const keepHistBeforeLast = await fetchSessionHistory(
            hub.baseUrl,
            keepSessionId,
          );
          assert.equal(
            keepHistBeforeLast?.items.some(
              (item) => item.factType === "worktree_reclamation",
            ) ?? false,
            false,
          );

          const keepBorrowerClose = await client.closeSession({
            sessionId: keepBorrower.session.sessionId,
          });
          assert.equal(keepBorrowerClose.worktreeRetained, true);
          assert.equal(
            keepBorrowerClose.worktreeRetainedReason,
            "explicit_keep",
          );
          assert.equal(keepBorrowerClose.reclamation, undefined);
          assert.equal(existsSync(keepWt), true);

          const keepHist = await waitFor(
            async () => {
              const hist = await fetchSessionHistory(
                hub.baseUrl,
                keepSessionId,
              );
              return hist?.items.some(
                (i) => i.factType === "worktree_reclamation",
              )
                ? hist
                : undefined;
            },
            15_000,
            "explicit_keep worktree_reclamation fact",
          );
          const keepRec = keepHist.items.find(
            (i) => i.factType === "worktree_reclamation",
          );
          assert.ok(
            keepRec !== undefined &&
              keepRec.factType === "worktree_reclamation" &&
              keepRec.payload.outcome === "retained",
          );
          assert.equal(keepRec.payload.retentionReason, "explicit_keep");
          assert.equal("reclamation" in keepRec.payload, false);

          // 3b. Dirty worktree after last shared user releases -> retained / dirty_workspace, no reclamation.
          const dirtyCreator = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
          });
          dirtySessionId = dirtyCreator.session.sessionId;
          const dirtyWt = dirtyCreator.session.workspace.worktreePath;
          assert.ok(dirtyWt !== undefined);
          const dirtyBorrower = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: dirtyWt,
          });
          await client.closeSession({ sessionId: dirtySessionId });
          writeFileSync(path.join(dirtyWt, "dirty.txt"), "unsaved\n", "utf8");
          const dirtyBorrowerClose = await client.closeSession({
            sessionId: dirtyBorrower.session.sessionId,
          });
          assert.equal(dirtyBorrowerClose.worktreeRetained, true);
          assert.equal(
            dirtyBorrowerClose.worktreeRetainedReason,
            "dirty_workspace",
          );
          assert.equal(dirtyBorrowerClose.reclamation, undefined);
          assert.equal(existsSync(dirtyWt), true);

          const dirtyHist = await waitFor(
            async () => {
              const hist = await fetchSessionHistory(
                hub.baseUrl,
                dirtySessionId,
              );
              return hist?.items.some(
                (i) => i.factType === "worktree_reclamation",
              )
                ? hist
                : undefined;
            },
            15_000,
            "dirty_workspace worktree_reclamation fact",
          );
          const dirtyRec = dirtyHist.items.find(
            (i) => i.factType === "worktree_reclamation",
          );
          assert.ok(
            dirtyRec !== undefined &&
              dirtyRec.factType === "worktree_reclamation" &&
              dirtyRec.payload.outcome === "retained",
          );
          assert.equal(dirtyRec.payload.retentionReason, "dirty_workspace");
          assert.equal("reclamation" in dirtyRec.payload, false);

          // 3c. Unconfirmed stop during forced close -> retained / active_session, no reclamation.
          const unconfCreator = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
          });
          unconfirmedSessionId = unconfCreator.session.sessionId;
          const unconfWt = unconfCreator.session.workspace.worktreePath;
          assert.ok(unconfWt !== undefined);

          // Stop daemon cleanly so we can seed an unconfirmed turn whose worker cannot be verified stopped.
          await ctx.stopDaemonGracefully();
          const starPaths = resolveStarPaths(ctx.env, ctx.rootDir);
          const db = new StarStorage({
            dbPath: starPaths.dbPath,
            stateDir: starPaths.stateDir,
            nodeId: sourceNodeId,
          });
          try {
            const accepted = db.acceptSend({
              sessionId: unconfirmedSessionId,
              prompt: "stuck turn",
              requestHash: "a".repeat(64),
            });
            assert.equal(accepted.kind, "accepted");
            db.markTurnDispatchUncertain({
              turnId: accepted.turn.turnId,
              unknownReason: "dispatch_ack_timeout",
              unknownDetail: "Simulated unconfirmed stop for ticket 17.",
            });
          } finally {
            db.close();
          }

          let forceCloseCode = "";
          try {
            await client.closeSession({
              sessionId: unconfirmedSessionId,
              force: true,
            });
            assert.fail("Expected closeSession(force: true) to refuse");
          } catch (error) {
            assert.ok(isStarClientError(error));
            forceCloseCode = error.code;
          }
          assert.equal(forceCloseCode, "ACTIVE_TURN_UNCONFIRMED");
          assert.equal(existsSync(unconfWt), true);

          const unconfHist = await waitFor(
            async () => {
              const hist = await fetchSessionHistory(
                hub.baseUrl,
                unconfirmedSessionId,
              );
              return hist?.items.some(
                (i) => i.factType === "worktree_reclamation",
              )
                ? hist
                : undefined;
            },
            15_000,
            "active_session retained worktree_reclamation fact",
          );
          const unconfRec = unconfHist.items.find(
            (i) => i.factType === "worktree_reclamation",
          );
          assert.ok(
            unconfRec !== undefined &&
              unconfRec.factType === "worktree_reclamation" &&
              unconfRec.payload.outcome === "retained",
          );
          assert.equal(unconfRec.payload.retentionReason, "active_session");
          assert.equal("reclamation" in unconfRec.payload, false);

          // Ensure all pending outbox items drained before stopping source node.
          await waitFor(
            async () => {
              const d = await client.doctor();
              return d.diagnostics?.outbox.pendingCount === 0 ? d : undefined;
            },
            15_000,
            "outbox drain before stopping source node",
          );
          await ctx.stopDaemonGracefully();

          // 4. Out-of-order replay on a fresh Hub DB: reclamation arrives BEFORE close, plus duplicate retry.
          replayHub = await startHubServer({ dbPath: replayHubDbPath });
          const r1 = await postFacts(replayHub.baseUrl, sourceNodeId, [
            lateReclaimFact,
          ]);
          assert.equal(r1.acked[0]?.disposition, "stored");
          const rDup = await postFacts(replayHub.baseUrl, sourceNodeId, [
            lateReclaimFact,
          ]);
          assert.equal(rDup.acked[0]?.disposition, "duplicate_same_content");
          const r2 = await postFacts(replayHub.baseUrl, sourceNodeId, [
            lateCloseFact,
          ]);
          assert.equal(r2.acked[0]?.disposition, "stored");

          const replayDetail = await fetchSessionDetail(
            replayHub.baseUrl,
            creatorSessionId,
          );
          assert.ok(replayDetail !== undefined);
          assert.equal(replayDetail.session.lifecycle, "closed");
          assert.equal(replayDetail.session.workspace.worktreeRetained, false);
          assert.equal(
            replayDetail.session.workspace.reclamation?.commitHash,
            savedCommitHash,
          );
          assert.equal(
            replayDetail.session.workspace.reclamation?.preservedGitRef,
            savedPreservedRef,
          );
          const replayHist = await fetchSessionHistory(
            replayHub.baseUrl,
            creatorSessionId,
          );
          assert.ok(replayHist !== undefined);
          assert.deepStrictEqual(
            replayHist.items.map((i) => [i.factId, i.factType]),
            [
              [creatorCloseFactId, "session_state"],
              [creatorReclaimFactId, "worktree_reclamation"],
            ],
          );

          // 5. Restart primary Hub after source node stopped and verify all retained evidence + Git ref.
          const savedPort = hub.port;
          await hub.stop();
          hub = await startHubServer({ dbPath: hubDbPath, port: savedPort });

          const restartedHist = await fetchSessionHistory(
            hub.baseUrl,
            creatorSessionId,
          );
          assert.ok(restartedHist !== undefined);
          const restartedRec = restartedHist.items.find(
            (i) => i.factType === "worktree_reclamation",
          );
          assert.ok(
            restartedRec !== undefined &&
              restartedRec.factType === "worktree_reclamation" &&
              restartedRec.payload.outcome === "reclaimed",
          );
          assert.equal(
            restartedRec.payload.reclamation.commitHash,
            savedCommitHash,
          );
          assert.equal(
            restartedRec.payload.reclamation.preservedGitRef,
            savedPreservedRef,
          );

          // Independently verify preservedGitRef in original repo resolves to the commit and holds its file.
          assert.ok(existsSync(repoDirForVerify));
          assert.equal(
            git(repoDirForVerify, "rev-parse", "--verify", savedPreservedRef),
            savedCommitHash,
          );
          assert.equal(
            git(
              repoDirForVerify,
              "show",
              `${savedPreservedRef}:detached-work.txt`,
            ),
            snapshotSentinel,
          );

          // Sanity-check retained sessions persisted across restart too.
          assert.equal(
            (await fetchSessionDetail(hub.baseUrl, keepSessionId))?.session
              .workspace.worktreeRetainedReason,
            "explicit_keep",
          );
          assert.equal(
            (await fetchSessionDetail(hub.baseUrl, dirtySessionId))?.session
              .workspace.worktreeRetainedReason,
            "dirty_workspace",
          );
          assert.equal(
            (await fetchSessionDetail(hub.baseUrl, unconfirmedSessionId))
              ?.session.workspace.worktreeRetainedReason,
            "active_session",
          );
        },
      );
    },
  );
});
