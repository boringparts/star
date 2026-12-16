import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import {
  createStarClient,
  isStarClientError,
  type MilestoneControlEvent,
  type MilestoneEvent,
  type MilestoneStreamFrame,
} from "@boringparts/star/client";
import { LOCAL_IPC_PROTOCOL_VERSION } from "@star/protocol";
import { z } from "zod";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  packageRoot,
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

async function collectFrames(
  iterable: AsyncIterable<MilestoneStreamFrame>,
): Promise<MilestoneStreamFrame[]> {
  const frames: MilestoneStreamFrame[] = [];
  for await (const frame of iterable) {
    frames.push(frame);
  }
  return frames;
}

function milestonesOnly(
  frames: readonly MilestoneStreamFrame[],
): readonly MilestoneEvent[] {
  return frames
    .filter(
      (
        f,
      ): f is { readonly kind: "milestone"; readonly event: MilestoneEvent } =>
        f.kind === "milestone",
    )
    .map((f) => f.event);
}

function controlsOnly(
  frames: readonly MilestoneStreamFrame[],
): readonly MilestoneControlEvent[] {
  return frames
    .filter(
      (
        f,
      ): f is {
        readonly kind: "control";
        readonly control: MilestoneControlEvent;
      } => f.kind === "control",
    )
    .map((f) => f.control);
}

function assertSanitizedStreamError(err: unknown): boolean {
  if (!isStarClientError(err) || err.category !== "invalid_response") {
    return false;
  }
  assert.equal(err.message.includes("corrupted_invalid_kind"), false);
  assert.equal(err.message.includes("corrupted_mid_stream"), false);
  assert.equal(err.message.includes("sqlite.ts"), false);
  assert.equal(/\n\s+at\s+/u.test(err.message), false);
  return true;
}

const jsonlEventSchema = z.object({
  kind: z.string(),
  variant: z.string().optional(),
  data: z
    .object({
      sequence: z.number().optional(),
      type: z.string().optional(),
      sessionId: z.string().optional(),
      lastSeq: z.number().optional(),
      reason: z.string().optional(),
      code: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
});

void describe("Ordered milestones SDK and CLI journeys", () => {
  void it(
    "rejects STAR_MANAGED and invalid inputs synchronously before any daemon side effect, and propagates server errors and mid-stream drops",
    { timeout: 30_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-mil-guard-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "smg-"));
      t.after(() => {
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const untouchedStateDir = path.join(rootDir, "state");
      const untouchedWorktreesDir = path.join(rootDir, "worktrees");
      const untouchedSocket = path.join(sockDir, "u.sock");

      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const sdk = createStarClient({
          stateDir: untouchedStateDir,
          worktreesDir: untouchedWorktreesDir,
          socketPath: untouchedSocket,
          cwd: rootDir,
        });

        for (const badInput of [
          { sessionId: "ses_1", tail: 0 },
          { sessionId: "ses_1", tail: -3 },
          { sessionId: "ses_1", tail: 1.5 },
          { sessionId: "ses_1", tail: 1_000_001 },
          { sessionId: "ses_1", tail: 1e21 },
          { sessionId: "ses_1", afterSeq: -1 },
          { sessionId: "ses_1", afterSeq: 1.5 },
          { sessionId: "ses_1", afterSeq: 1e21 },
          { sessionId: "." },
          { sessionId: ".." },
          { turnId: ".." },
          { id: "." },
          { id: "ses_1", sessionId: "ses_1" } as unknown as Parameters<
            typeof sdk.subscribeMilestones
          >[0],
          {} as unknown as Parameters<typeof sdk.subscribeMilestones>[0],
        ]) {
          assert.throws(
            () => sdk.subscribeMilestones(badInput),
            (err: unknown) =>
              isStarClientError(err) && err.category === "invalid_argument",
          );
        }

        // Deferred iteration checks still guard against late AbortSignal and late STAR_MANAGED mutation.
        const preAborted = new AbortController();
        preAborted.abort("pre-aborted");
        const abortedStream = sdk.subscribeMilestones(
          { sessionId: "ses_1" },
          { signal: preAborted.signal },
        );
        await assert.rejects(
          () => collectFrames(abortedStream),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );

        const deferredManagedStream = sdk.subscribeMilestones({
          sessionId: "ses_1",
        });

        // Dynamic STAR_MANAGED mutation blocks subscribeMilestones synchronously AND on iteration start.
        process.env.STAR_MANAGED = "true";
        assert.throws(
          () => sdk.subscribeMilestones({ sessionId: "ses_1" }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
        await assert.rejects(
          () => collectFrames(deferredManagedStream),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }

      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedWorktreesDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      // Verify HTTP error responses (500 / bad 200 / mid-stream drop / structured SSE error frame) are never swallowed as empty streams.
      let serverMode:
        | "err_500"
        | "non_sse_200"
        | "drop_mid_stream"
        | "sse_error_json" = "err_500";
      const stubSocket = path.join(sockDir, "stub.sock");
      const stubStateDir = path.join(rootDir, "stub-state");
      const stubStateHash = resolveStarPaths(
        { STAR_STATE_DIR: stubStateDir, STAR_SOCKET_PATH: stubSocket },
        rootDir,
      ).stateDirRealpathHash;
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://star.local");
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "stub-node",
              daemonInstanceId: "dmn_milestones_stub",
              stateDirRealpathHash: stubStateHash,
            }),
          );
          return;
        }
        if (serverMode === "err_500") {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "STORAGE_FAILURE",
              message: "Simulated milestone query failure.",
            }),
          );
          return;
        }
        if (serverMode === "non_sse_200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ sessionId: "ses_1", items: [] }));
          return;
        }
        if (serverMode === "sse_error_json") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "transfer-encoding": "chunked",
          });
          res.end(
            `event: error\ndata: ${JSON.stringify({
              code: "MILESTONE_STREAM_ERROR",
              message: "Sanitized stream error.",
              stack: "Error: raw\n    at secret.ts:1:1",
            })}\n\n`,
          );
          return;
        }
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "transfer-encoding": "chunked",
        });
        res.write(
          `event: milestone\ndata: ${JSON.stringify({
            milestoneId: "mil_1",
            sessionId: "ses_1",
            sequence: 1,
            kind: "session.created",
            observedAt: "2026-12-14T00:00:00.000Z",
            summary: "created",
          })}\n\n`,
        );
        setTimeout(() => {
          res.socket?.destroy();
        }, 30);
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(stubSocket, () => resolve());
      });
      t.after(async () => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      });

      const stubSdk = createStarClient({
        env: {
          ...process.env,
          STAR_MANAGED: undefined,
          STAR_NODE_NAME: undefined,
          STAR_STATE_DIR: stubStateDir,
          STAR_SOCKET_PATH: stubSocket,
        },
        cwd: rootDir,
      });

      await assert.rejects(
        () =>
          collectFrames(
            stubSdk.subscribeMilestones({ sessionId: "ses_1", follow: false }),
          ),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_response" &&
          err.code === "STORAGE_FAILURE",
      );

      serverMode = "non_sse_200";
      await assert.rejects(
        () =>
          collectFrames(
            stubSdk.subscribeMilestones({ sessionId: "ses_1", follow: true }),
          ),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_response" &&
          err.code === "INVALID_STREAM_RESPONSE",
      );

      serverMode = "drop_mid_stream";
      const partialFrames: MilestoneStreamFrame[] = [];
      await assert.rejects(
        async () => {
          for await (const frame of stubSdk.subscribeMilestones({
            sessionId: "ses_1",
            follow: true,
          })) {
            partialFrames.push(frame);
          }
        },
        (err: unknown) =>
          isStarClientError(err) && err.category === "transport_failed",
      );
      assert.equal(partialFrames.length, 1);

      serverMode = "sse_error_json";
      await assert.rejects(
        () =>
          collectFrames(
            stubSdk.subscribeMilestones({ sessionId: "ses_1", follow: true }),
          ),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_response" &&
          err.code === "MILESTONE_STREAM_ERROR" &&
          err.message === "Sanitized stream error.",
      );
    },
  );

  void it(
    "delivers ordered milestones across delayed post-turn Git check + interleaved turn 2, supports turnId scoping, afterSeq resume, abort, zero side effects, and controlled shutdown",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // Wrap real `git` on PATH so we can:
        // 1) log every git invocation to assert `subscribeMilestones` triggers zero git refreshes,
        // 2) pause post-settlement git status check while dispatching turn 2 (findings §1.7).
        const realGit = execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const gitLogPath = path.join(envCtx.rootDir, "git-calls.log");
        const gitStartedGate = path.join(envCtx.rootDir, "git-paused.flag");
        const gitReleaseGate = path.join(envCtx.rootDir, "git-release.flag");
        const gitArmGate = path.join(envCtx.rootDir, "git-arm.flag");
        const wrappedGit = path.join(envCtx.binDir, "git");
        writeFileSync(
          wrappedGit,
          `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(gitLogPath)}, JSON.stringify(args) + "\\n");
if (existsSync(${JSON.stringify(gitArmGate)}) && args[0] === "status") {
  writeFileSync(${JSON.stringify(gitStartedGate)}, "paused", "utf8");
  const deadline = Date.now() + 5000;
  while (!existsSync(${JSON.stringify(gitReleaseGate)}) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15);
  }
}
const res = spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
          "utf8",
        );
        chmodSync(wrappedGit, 0o755);

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "mil-turn-1",
              delayMs: 120,
              resultText: "MILESTONE_TURN_1_SECRET_PROMPT_OUTPUT",
            },
            {
              matchPrompt: "mil-turn-2",
              delayMs: 80,
              resultText: "MILESTONE_TURN_2_DONE",
            },
          ],
        });

        const sdk = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const client = await envCtx.getDaemonClient();

        // Create session and launch Turn 1.
        const inv1Res = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: envCtx.repoDir,
            prompt: "mil-turn-1",
          },
        });
        assert.equal(inv1Res.status, 201);
        const inv1 = await inv1Res.json();
        const sessionId = inv1.session.sessionId;
        const turn1Id = inv1.turn.turnId;

        // Arm the git delay BEFORE Turn 1 settles.
        writeFileSync(gitArmGate, "1", "utf8");

        // Follow session milestones live across Turn 1 settlement -> delayed Git -> Turn 2 acceptance -> Turn 2 completion -> close.
        const liveSessionFrames: MilestoneStreamFrame[] = [];
        const followController = new AbortController();
        const followPromise = (async () => {
          for await (const frame of sdk.subscribeMilestones(
            { sessionId, follow: true },
            { signal: followController.signal },
          )) {
            liveSessionFrames.push(frame);
          }
        })();

        // Also follow Turn 1 in parallel by turnId only; it must finish as soon as T1 settles, BEFORE git check releases!
        const liveTurn1Frames = await collectFrames(
          sdk.subscribeMilestones({ turnId: turn1Id, follow: true }),
        );
        const turn1Events = milestonesOnly(liveTurn1Frames);
        assert.equal(controlsOnly(liveTurn1Frames).length, 0);
        assert.equal(
          turn1Events.every((e) => e.turnId === turn1Id),
          true,
        );
        assert.equal(turn1Events.at(-1)?.kind, "turn.status_changed");
        assert.equal(turn1Events.at(-1)?.turnStatus, "completed");

        // Wait until Turn 1's post-settlement Git check is actively paused.
        const gateDeadline = Date.now() + 5000;
        while (!existsSync(gitStartedGate) && Date.now() < gateDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(
          existsSync(gitStartedGate),
          true,
          "Expected post-settlement Git check to pause",
        );

        // Wait briefly so session follower receives Turn 1 terminal milestone EVEN BEFORE Git check releases!
        const t1EndWaitDeadline = Date.now() + 3000;
        while (Date.now() < t1EndWaitDeadline) {
          if (
            milestonesOnly(liveSessionFrames).some(
              (m) =>
                m.turnId === turn1Id &&
                m.kind === "turn.status_changed" &&
                m.turnStatus === "completed",
            )
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        assert.equal(
          milestonesOnly(liveSessionFrames).some(
            (m) =>
              m.turnId === turn1Id &&
              m.kind === "turn.status_changed" &&
              m.turnStatus === "completed",
          ),
          true,
          "Session follower must receive Turn 1 terminal milestone before slow Git refresh finishes",
        );

        // Dispatch Turn 2 WHILE Turn 1's Git check is still blocked!
        const send2Res = await client.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId },
          json: { prompt: "mil-turn-2" },
        });
        assert.equal(send2Res.status, 201);
        const turn2Id = (await send2Res.json()).turn.turnId;

        // Release Turn 1's Git check after Turn 2 is accepted.
        writeFileSync(gitReleaseGate, "go", "utf8");
        rmSync(gitArmGate, { force: true });

        await client.v1.turns.wait.$post({
          json: { targets: [turn2Id], mode: "all", timeoutMs: 5000 },
        });
        await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId },
          json: {},
        });
        await followPromise;

        const liveEvents = milestonesOnly(liveSessionFrames);
        assert.equal(liveEvents.at(-1)?.kind, "session.closed");
        for (let i = 1; i < liveEvents.length; i += 1) {
          assert.ok(
            liveEvents[i]!.sequence > liveEvents[i - 1]!.sequence,
            "Live events must be strictly increasing in sequence",
          );
        }

        // Post-hoc replay must match live session follow 1:1 with zero missing or duplicate events.
        const replayEvents = milestonesOnly(
          await collectFrames(sdk.subscribeMilestones({ sessionId })),
        );
        assert.deepStrictEqual(liveEvents, replayEvents);

        // Resume with afterSeq from midpoint returns exact suffix.
        const midSeq = liveEvents[Math.floor(liveEvents.length / 2)]!.sequence;
        const resumedEvents = milestonesOnly(
          await collectFrames(
            sdk.subscribeMilestones({ sessionId, afterSeq: midSeq }),
          ),
        );
        assert.deepStrictEqual(
          resumedEvents,
          replayEvents.filter((e) => e.sequence > midSeq),
        );

        // Turn-scoped replay after close returns only Turn 2 events (sequence gap from Turn 1 is valid) and filters before tail.
        const turn2All = milestonesOnly(
          await collectFrames(sdk.subscribeMilestones({ id: turn2Id })),
        );
        assert.equal(
          turn2All.every((e) => e.turnId === turn2Id),
          true,
        );
        const turn2Tail1 = milestonesOnly(
          await collectFrames(
            sdk.subscribeMilestones({ turnId: turn2Id, tail: 1 }),
          ),
        );
        assert.deepStrictEqual(turn2Tail1, [turn2All.at(-1)!]);

        // Zero side-effects check: reset git log and check DB updated_at / outbox before & after SDK milestone reads.
        writeFileSync(gitLogPath, "", "utf8");
        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        const dbBefore = new DatabaseSync(dbPath, { readOnly: true });
        const sessionBefore = dbBefore
          .prepare(
            "SELECT updated_at, dirty_json FROM sessions WHERE session_id = ?",
          )
          .get(sessionId);
        const outboxBefore = dbBefore
          .prepare("SELECT COUNT(*) AS cnt FROM outbox")
          .get();
        dbBefore.close();

        await collectFrames(sdk.subscribeMilestones({ sessionId }));
        await collectFrames(sdk.subscribeMilestones({ turnId: turn1Id }));
        await collectFrames(
          sdk.subscribeMilestones({ sessionId, follow: true }),
        );

        const gitCallsDuringLogs = readFileSync(gitLogPath, "utf8").trim();
        assert.equal(
          gitCallsDuringLogs,
          "",
          `subscribeMilestones must never invoke git, saw: ${gitCallsDuringLogs}`,
        );
        const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
        const sessionAfter = dbAfter
          .prepare(
            "SELECT updated_at, dirty_json FROM sessions WHERE session_id = ?",
          )
          .get(sessionId);
        const outboxAfter = dbAfter
          .prepare("SELECT COUNT(*) AS cnt FROM outbox")
          .get();
        dbAfter.close();
        assert.deepStrictEqual(sessionAfter, sessionBefore);
        assert.deepStrictEqual(outboxAfter, outboxBefore);

        // AbortSignal on open session follow throws StarClientError(aborted) and releases daemon subscriber.
        const openSessionRes = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(openSessionRes.status, 201);
        const openSid = (await openSessionRes.json()).session.sessionId;

        const abortCtrl = new AbortController();
        const abortSeen: MilestoneStreamFrame[] = [];
        await assert.rejects(
          async () => {
            for await (const frame of sdk.subscribeMilestones(
              { sessionId: openSid, follow: true },
              { signal: abortCtrl.signal },
            )) {
              abortSeen.push(frame);
              abortCtrl.abort("caller-cancelled");
            }
          },
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        assert.equal(abortSeen.length, 1);

        await new Promise((r) => setTimeout(r, 60));
        const diagAfterAbort = await envCtx.readDiagnostics();
        assert.equal(diagAfterAbort?.activeLogSubscribers, 0);

        // Controlled daemon shutdown while open session follow is active: emits daemon_stopping with lastSeq and reconnects cleanly.
        const diag = await envCtx.readDiagnostics();
        assert.ok(diag !== undefined);

        const stopFrames: MilestoneStreamFrame[] = [];
        const stopStreamPromise = (async () => {
          for await (const frame of sdk.subscribeMilestones({
            sessionId: openSid,
            follow: true,
          })) {
            stopFrames.push(frame);
          }
        })();

        const subDeadline = Date.now() + 3000;
        while (Date.now() < subDeadline) {
          const d = await envCtx.readDiagnostics();
          if ((d?.activeLogSubscribers ?? 0) >= 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        process.kill(diag.pid, "SIGTERM");
        await stopStreamPromise;

        const stopControl = controlsOnly(stopFrames).at(-1);
        assert.ok(stopControl !== undefined);
        assert.equal(stopControl.type, "daemon_stopping");
        assert.equal(stopControl.sessionId, openSid);
        assert.equal(stopControl.lastSeq, 1);

        // Reconnect after daemon shutdown using afterSeq from control frame (auto-starts daemon, zero duplicate seq=1).
        const afterRestartFrames = await collectFrames(
          sdk.subscribeMilestones({
            sessionId: openSid,
            afterSeq: stopControl.lastSeq,
          }),
        );
        assert.deepStrictEqual(afterRestartFrames, []);
      });
    },
  );

  void it(
    "terminates turn-scoped follow with turn_unknown control frame when a turn is unknown after daemon restart",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "survive-daemon-crash",
              hangUntilInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        const client = await envCtx.getDaemonClient();
        const invRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "survive-daemon-crash",
          },
        });
        assert.equal(invRes.status, 201);
        const accepted = await invRes.json();

        let orphanWorkerPid: number | undefined;
        const pidDeadline = Date.now() + 4000;
        while (Date.now() < pidDeadline) {
          const diag = await envCtx.readDiagnostics();
          orphanWorkerPid = diag?.workerPool.managedProcesses[0]?.pid;
          if (orphanWorkerPid !== undefined) {
            break;
          }
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(orphanWorkerPid !== undefined);

        await envCtx.killDaemonForcefully();

        try {
          const sdk = createStarClient({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });
          const frames = await collectFrames(
            sdk.subscribeMilestones({
              turnId: accepted.turn.turnId,
              follow: true,
            }),
          );
          const events = milestonesOnly(frames);
          assert.equal(
            events.some(
              (e) =>
                e.kind === "turn.status_changed" && e.turnStatus === "unknown",
            ),
            true,
          );
          const controls = controlsOnly(frames);
          assert.equal(controls.length, 1);
          assert.equal(controls[0]?.type, "turn_unknown");
          assert.equal(controls[0]?.turnId, accepted.turn.turnId);
          assert.equal(controls[0]?.lastSeq, events.at(-1)?.sequence);
        } finally {
          try {
            process.kill(-orphanWorkerPid, "SIGKILL");
          } catch {
            // Already dead.
          }
          try {
            process.kill(orphanWorkerPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      });
    },
  );

  void it(
    "supports CLI star logs turn filtering, --after-seq resume, strict bounds rejection, cancellation vs empty stream vs errors, and daemon stop notifications",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            { matchPrompt: "cli-t1", resultText: "CLI_T1_OK" },
            { matchPrompt: "cli-t2", resultText: "CLI_T2_OK" },
          ],
        });

        // 1. Validate CLI option bounds (oversized tail, non-positive tail, invalid after-seq) fail cleanly with exit 2.
        for (const badArgs of [
          ["logs", "ses_any", "--tail", "1000000000000000000000"],
          ["logs", "ses_any", "--tail", "0"],
          ["logs", "ses_any", "--tail", "1000001"],
          ["logs", "ses_any", "--tail", "-1"],
          ["logs", "ses_any", "--after-seq", "-1"],
          ["logs", "ses_any", "--after-seq", "1000000000000000000000"],
          ["logs", ".", "--tail", "5"],
        ]) {
          const badCli = await runSourceCliCommand({
            args: badArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            badCli.exitCode,
            2,
            `Expected exit 2 for ${badArgs.join(" ")}, got ${String(badCli.exitCode)}: ${badCli.stderr}`,
          );
          assert.equal(badCli.stdout, "");
        }

        // Verify schema export still compiles cleanly with --after-seq and bounded --tail.
        const schemaCli = await runSourceCliCommand({
          args: ["logs", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(schemaCli.exitCode, 0, schemaCli.stderr);

        // 2. Execute two turns on the same session.
        const inv1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "cli-t1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(inv1.exitCode, 0, inv1.stderr);
        const inv1Data = JSON.parse(inv1.stdout).data as {
          readonly sessionId: string;
          readonly turnId: string;
        };

        const send2 = await runSourceCliCommand({
          args: ["send", inv1Data.sessionId, "-p", "cli-t2"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(send2.exitCode, 0, send2.stderr);
        const send2Data = JSON.parse(send2.stdout).data as {
          readonly turnId: string;
        };

        // `star logs <turn1Id> --follow` must emit only turn 1 records (no turn 2!) and exit 0 immediately.
        const t1Logs = await runSourceCliCommand({
          args: ["logs", inv1Data.turnId, "--follow"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t1Logs.exitCode, 0, t1Logs.stderr);
        const t1Lines = t1Logs.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind: string;
                readonly variant?: string;
                readonly data?: {
                  readonly sequence?: number;
                  readonly turnId?: string;
                };
              },
          );
        const t1Records = t1Lines.filter((l) => l.kind === "record");
        assert.ok(t1Records.length >= 2);
        assert.equal(
          t1Records.every((r) => r.data?.turnId === inv1Data.turnId),
          true,
        );
        assert.equal(t1Lines.at(-1)?.kind, "streamSuccess");

        // `star logs <sessionId> --after-seq <t1LastSeq> --output text` shows only turn 2 events in text mode.
        const t1LastSeq = t1Records.at(-1)!.data!.sequence!;
        const resumedText = await runSourceCliCommand({
          args: [
            "logs",
            inv1Data.sessionId,
            "--after-seq",
            String(t1LastSeq),
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(resumedText.exitCode, 0, resumedText.stderr);
        assert.equal(resumedText.stderr, "");
        assert.ok(resumedText.stdout.includes("Turn 2 accepted"));
        assert.match(resumedText.stdout, /^\[seq=\d+\]/mu);
        assert.equal(resumedText.stdout.includes('"streamSuccess"'), false);

        const emptyAfterText = await runSourceCliCommand({
          args: [
            "logs",
            inv1Data.sessionId,
            "--after-seq",
            "999999",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyAfterText.exitCode, 0, emptyAfterText.stderr);
        assert.equal(emptyAfterText.stdout, "");
        assert.equal(emptyAfterText.stderr, "");

        // Valid empty stream (`after-seq` past end) exits 0 with streamSuccess and 0 records.
        const emptyAfter = await runSourceCliCommand({
          args: ["logs", inv1Data.sessionId, "--after-seq", "999999"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyAfter.exitCode, 0, emptyAfter.stderr);
        const emptyParsed = emptyAfter.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { readonly kind: string });
        assert.equal(emptyParsed.filter((l) => l.kind === "record").length, 0);
        assert.equal(emptyParsed.at(-1)?.kind, "streamSuccess");

        // Missing target exits 1 with notFound failure (never empty 0).
        const missingLogs = await runSourceCliCommand({
          args: ["logs", "ses_missing_xyz"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingLogs.exitCode, 1);
        assert.equal(JSON.parse(missingLogs.stderr).variant, "notFound");

        // Caller AbortSignal cancels follow cleanly with `aborted` failure (distinct from normal end).
        const abortCtrl = new AbortController();
        setTimeout(() => abortCtrl.abort("cli-cancel"), 80);
        const abortedCli = await runSourceCliCommand({
          args: ["logs", inv1Data.sessionId, "--follow"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          signal: abortCtrl.signal,
        });
        assert.equal(abortedCli.exitCode, 1);
        assert.equal(JSON.parse(abortedCli.stderr).variant, "aborted");
        assert.equal(
          abortedCli.stdout.includes('"streamSuccess"'),
          false,
          "Cancelled stream must not emit fabricated streamSuccess",
        );

        // Real spawned `star logs <sessionId> --follow` in text and default JSONL modes receives daemon_stopping + lastSeq and daemon exits promptly on SIGTERM.
        const followUntilDaemonSigterm = async (
          extraArgs: readonly string[],
        ): Promise<{
          readonly exitCode: number;
          readonly stdout: string;
          readonly stderr: string;
        }> => {
          await envCtx.getDaemonClient();
          const diag = await envCtx.readDiagnostics();
          assert.ok(diag !== undefined);

          const cliProc = spawn(
            process.execPath,
            [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              path.join(packageRoot, "src", "cli.ts"),
              "logs",
              inv1Data.sessionId,
              "--follow",
              ...extraArgs,
            ],
            {
              cwd: envCtx.repoDir,
              env: envCtx.env,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let cliStdout = "";
          let cliStderr = "";
          cliProc.stdout.setEncoding("utf8");
          cliProc.stderr.setEncoding("utf8");
          cliProc.stdout.on("data", (chunk: string) => {
            cliStdout += chunk;
          });
          cliProc.stderr.on("data", (chunk: string) => {
            cliStderr += chunk;
          });

          const cliExitPromise = new Promise<number>((resolve, reject) => {
            cliProc.once("error", reject);
            cliProc.once("close", (code) => resolve(code ?? 1));
          });

          const subDeadline = Date.now() + 4000;
          while (Date.now() < subDeadline) {
            const d = await envCtx.readDiagnostics();
            if ((d?.activeLogSubscribers ?? 0) >= 1) {
              break;
            }
            await new Promise((r) => setTimeout(r, 20));
          }

          process.kill(diag.pid, "SIGTERM");
          const exitCode = await cliExitPromise;

          // Wait for daemon PID exit so a subsequent call restarts cleanly.
          const exitDeadline = Date.now() + 3000;
          while (Date.now() < exitDeadline) {
            try {
              process.kill(diag.pid, 0);
              await new Promise((r) => setTimeout(r, 20));
            } catch {
              break;
            }
          }

          return { exitCode, stdout: cliStdout, stderr: cliStderr };
        };

        const textStopCli = await followUntilDaemonSigterm([
          "--output",
          "text",
        ]);
        assert.equal(textStopCli.exitCode, 0, textStopCli.stderr);
        assert.ok(
          textStopCli.stdout.includes("[control] daemon_stopping lastSeq="),
          `Expected control notice in CLI text output, got:\n${textStopCli.stdout}`,
        );

        const jsonlStopCli = await followUntilDaemonSigterm([]);
        assert.equal(jsonlStopCli.exitCode, 0, jsonlStopCli.stderr);
        assert.equal(jsonlStopCli.stderr, "");
        const jsonlLines = jsonlStopCli.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map((line) => jsonlEventSchema.parse(JSON.parse(line)));
        const milestoneJsonl = jsonlLines.filter(
          (l) => l.kind === "record" && l.variant === "milestone",
        );
        const controlJsonl = jsonlLines.filter(
          (l) => l.kind === "record" && l.variant === "control",
        );
        assert.ok(milestoneJsonl.length >= 1);
        assert.equal(controlJsonl.length, 1);
        assert.equal(controlJsonl[0]?.data?.type, "daemon_stopping");
        assert.equal(controlJsonl[0]?.data?.sessionId, inv1Data.sessionId);
        assert.equal(
          controlJsonl[0]?.data?.lastSeq,
          milestoneJsonl.at(-1)?.data?.sequence,
        );
        assert.ok((controlJsonl[0]?.data?.reason?.length ?? 0) > 0);
        assert.equal(jsonlLines.at(-1)?.kind, "streamSuccess");
        assert.ok(send2Data.turnId.length > 0);
      });
    },
  );

  void it(
    "turns server-side milestone read/validation errors into sanitized StarClientError and exit code 1 during follow=true SSE streams",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const client = await envCtx.getDaemonClient();

        // 1. Corrupt an initial milestone row for an existing open session.
        const s1Res = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(s1Res.status, 201);
        const s1Id = (await s1Res.json()).session.sessionId;

        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        const db = new DatabaseSync(dbPath, { timeout: 5000 });
        try {
          db.prepare("UPDATE milestones SET kind = ? WHERE session_id = ?").run(
            "corrupted_invalid_kind",
            s1Id,
          );
        } finally {
          db.close();
        }

        // Baseline follow=false must fail with StarClientError and exit code 1.
        await assert.rejects(
          () => collectFrames(sdk.subscribeMilestones({ sessionId: s1Id })),
          assertSanitizedStreamError,
        );
        const replayCli = await runSourceCliCommand({
          args: ["logs", s1Id],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(replayCli.exitCode, 1);
        assert.equal(replayCli.stdout.includes('"streamSuccess"'), false);
        const replayErr = jsonlEventSchema.parse(JSON.parse(replayCli.stderr));
        assert.equal(replayErr.kind, "failure");
        assert.equal(replayErr.variant, "requestFailed");

        // follow=true must NOT swallow the error into a 0-frame stream or exit 0.
        await assert.rejects(
          () =>
            collectFrames(
              sdk.subscribeMilestones({ sessionId: s1Id, follow: true }),
            ),
          assertSanitizedStreamError,
        );
        const followCli = await runSourceCliCommand({
          args: ["logs", s1Id, "--follow"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(followCli.exitCode, 1);
        assert.equal(followCli.stdout.includes('"streamSuccess"'), false);
        const followErr = jsonlEventSchema.parse(JSON.parse(followCli.stderr));
        assert.equal(followErr.kind, "failure");
        assert.equal(followErr.variant, "requestFailed");
        assert.equal(
          followErr.data?.message?.includes("corrupted_invalid_kind"),
          false,
        );
        assert.equal(followErr.data?.message?.includes("sqlite.ts"), false);

        // 2. Corrupt a milestone row inserted MID-FOLLOW after initial seq=1 was already delivered.
        const s2Res = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(s2Res.status, 201);
        const s2Id = (await s2Res.json()).session.sessionId;

        const sdkSeen: MilestoneStreamFrame[] = [];
        const sdkFollowOutcome = (async (): Promise<unknown> => {
          try {
            for await (const frame of sdk.subscribeMilestones({
              sessionId: s2Id,
              follow: true,
            })) {
              sdkSeen.push(frame);
            }
            return undefined;
          } catch (err) {
            return err;
          }
        })();

        const sub1Deadline = Date.now() + 3000;
        while (Date.now() < sub1Deadline) {
          const d = await envCtx.readDiagnostics();
          if (sdkSeen.length >= 1 && (d?.activeLogSubscribers ?? 0) >= 1) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.equal(sdkSeen.length, 1);

        const db2 = new DatabaseSync(dbPath, { timeout: 5000 });
        try {
          db2
            .prepare(
              `INSERT INTO milestones (milestone_id, session_id, sequence, kind, observed_at, summary)
               VALUES (?, ?, 99, ?, ?, ?)`,
            )
            .run(
              "mil_corrupt_mid_sdk",
              s2Id,
              "corrupted_mid_stream",
              "2026-12-14T00:00:00.000Z",
              "corrupt row",
            );
        } finally {
          db2.close();
        }

        const close2Res = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: s2Id },
          json: {},
        });
        assert.equal(close2Res.status, 200);

        const sdkFollowError = await sdkFollowOutcome;
        assert.equal(assertSanitizedStreamError(sdkFollowError), true);
        assert.equal(sdkSeen.length, 1);

        // 3. Same mid-follow corruption observed via spawned CLI `star logs --follow`.
        const s3Res = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(s3Res.status, 201);
        const s3Id = (await s3Res.json()).session.sessionId;

        const cliProc = spawn(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            path.join(packageRoot, "src", "cli.ts"),
            "logs",
            s3Id,
            "--follow",
          ],
          {
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let cliStdout = "";
        let cliStderr = "";
        cliProc.stdout.setEncoding("utf8");
        cliProc.stderr.setEncoding("utf8");
        cliProc.stdout.on("data", (chunk: string) => {
          cliStdout += chunk;
        });
        cliProc.stderr.on("data", (chunk: string) => {
          cliStderr += chunk;
        });
        const cliExitPromise = new Promise<number>((resolve, reject) => {
          cliProc.once("error", reject);
          cliProc.once("close", (code) => resolve(code ?? 1));
        });

        const sub3Deadline = Date.now() + 4000;
        while (Date.now() < sub3Deadline) {
          const d = await envCtx.readDiagnostics();
          if (
            cliStdout.includes('"variant":"milestone"') &&
            (d?.activeLogSubscribers ?? 0) >= 1
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        assert.ok(cliStdout.includes('"variant":"milestone"'));

        const db3 = new DatabaseSync(dbPath, { timeout: 5000 });
        try {
          db3
            .prepare(
              `INSERT INTO milestones (milestone_id, session_id, sequence, kind, observed_at, summary)
               VALUES (?, ?, 99, ?, ?, ?)`,
            )
            .run(
              "mil_corrupt_mid_cli",
              s3Id,
              "corrupted_mid_stream",
              "2026-12-14T00:00:00.000Z",
              "corrupt row",
            );
        } finally {
          db3.close();
        }

        const close3Res = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId: s3Id },
          json: {},
        });
        assert.equal(close3Res.status, 200);

        const cliExit = await cliExitPromise;
        assert.equal(cliExit, 1);
        assert.equal(cliStdout.includes('"streamSuccess"'), false);
        const midCliErr = jsonlEventSchema.parse(JSON.parse(cliStderr));
        assert.equal(midCliErr.kind, "failure");
        assert.equal(midCliErr.variant, "requestFailed");
        assert.equal(
          midCliErr.data?.message?.includes("corrupted_mid_stream"),
          false,
        );
      });
    },
  );

  void it(
    "defaults non-follow star logs to latest 50 milestones, keeps afterSeq-before-tail and session-level null-turnId inclusion, and symmetrically falls back from trn_ to sessionId",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const client = await envCtx.getDaemonClient();

        const created = await client.v1.sessions.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(created.status, 201);
        const sessionId = (await created.json()).session.sessionId;
        const closed = await client.v1.sessions[":sessionId"].close.$post({
          param: { sessionId },
          json: {},
        });
        assert.equal(closed.status, 200);

        // Seed >50 milestones plus a custom `trn_` session ID in SQLite to verify default 50,
        // afterSeq-before-tail ordering, and symmetric `trn_` fallback on 404 TURN_NOT_FOUND.
        const dbPath = path.join(envCtx.stateDir, "star.sqlite");
        const db = new DatabaseSync(dbPath, { timeout: 5000 });
        try {
          const insertStmt = db.prepare(
            `INSERT INTO milestones (milestone_id, session_id, sequence, turn_id, kind, observed_at, summary)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          );
          for (let seq = 3; seq <= 57; seq += 1) {
            insertStmt.run(
              `mil_extra_${String(seq)}`,
              sessionId,
              seq,
              seq <= 30 ? "trn_scope_a" : null,
              "message.completed",
              "2026-12-16T00:00:00.000Z",
              `Extra milestone ${String(seq)}`,
            );
          }

          db.prepare(
            `INSERT INTO sessions (
              session_id, node_id, lifecycle, harness, model, effort_selection,
              workspace_mode, requested_cwd, effective_cwd, keep_worktree, worktree_retained,
              archive_mode, native_context_recoverable, turn_seq_counter,
              transcript_seq_counter, milestone_seq_counter, created_at, updated_at
            ) VALUES (?, ?, 'open', 'mcode', 'acme/shared-model', 'harness_default', 'inherit', ?, ?, 0, 0, 'local_only', 1, 0, 0, 1, ?, ?)`,
          ).run(
            "trn_prefixed_session",
            "node-test",
            envCtx.repoDir,
            envCtx.repoDir,
            "2026-12-16T00:00:00.000Z",
            "2026-12-16T00:00:00.000Z",
          );
          insertStmt.run(
            "mil_trn_prefixed_ses_1",
            "trn_prefixed_session",
            1,
            null,
            "session.created",
            "2026-12-16T00:00:00.000Z",
            "Custom trn_-prefixed session created",
          );
        } finally {
          db.close();
        }

        const defaultCli = await runSourceCliCommand({
          args: ["logs", sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(defaultCli.exitCode, 0, defaultCli.stderr);
        const defaultLines = defaultCli.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (l) =>
              JSON.parse(l) as {
                readonly kind: string;
                readonly variant?: string;
                readonly data?: {
                  readonly sequence: number;
                  readonly kind: string;
                  readonly turnId?: string;
                };
              },
          );
        assert.equal(defaultLines[0]?.kind, "stream");
        assert.equal(defaultLines.at(-1)?.kind, "streamSuccess");
        const defaultRecords = defaultLines
          .filter((l) => l.kind === "record" && l.variant === "milestone")
          .map((l) => l.data!);
        assert.equal(defaultRecords.length, 50);
        assert.equal(defaultRecords[0]?.sequence, 8);
        assert.equal(defaultRecords.at(-1)?.sequence, 57);
        assert.equal(
          defaultRecords.some((r) => r.turnId === undefined),
          true,
        );

        const afterZeroCli = await runSourceCliCommand({
          args: ["logs", sessionId, "--after-seq", "0"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(afterZeroCli.exitCode, 0, afterZeroCli.stderr);
        const afterZeroRecords = afterZeroCli.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (l) =>
              JSON.parse(l) as {
                readonly kind: string;
                readonly data?: MilestoneEvent;
              },
          )
          .filter((l) => l.kind === "record")
          .map((l) => l.data!);
        assert.equal(afterZeroRecords.length, 57);
        assert.equal(afterZeroRecords[0]?.kind, "session.created");
        assert.equal(afterZeroRecords[0]?.turnId, undefined);
        assert.equal(afterZeroRecords[1]?.kind, "session.closed");
        assert.equal(afterZeroRecords[1]?.turnId, undefined);

        const afterTailCli = await runSourceCliCommand({
          args: ["logs", sessionId, "--after-seq", "45", "--tail", "4"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(afterTailCli.exitCode, 0, afterTailCli.stderr);
        const afterTailRecords = afterTailCli.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (l) =>
              JSON.parse(l) as {
                readonly kind: string;
                readonly data?: MilestoneEvent;
              },
          )
          .filter((l) => l.kind === "record")
          .map((l) => l.data!);
        assert.deepStrictEqual(
          afterTailRecords.map((r) => r.sequence),
          [54, 55, 56, 57],
        );

        const trnSessionLogs = await runSourceCliCommand({
          args: ["logs", "trn_prefixed_session"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(trnSessionLogs.exitCode, 0, trnSessionLogs.stderr);
        const trnSessionFrames = milestonesOnly(
          await collectFrames(
            sdk.subscribeMilestones({ id: "trn_prefixed_session" }),
          ),
        );
        assert.equal(trnSessionFrames.length, 1);
        assert.equal(
          trnSessionFrames[0]?.milestoneId,
          "mil_trn_prefixed_ses_1",
        );
      });
    },
  );
});
