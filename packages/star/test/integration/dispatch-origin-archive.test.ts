import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createStarClient } from "@boringparts/star/client";
import { hubIngestBatchRequestSchema, type ArchiveFact } from "@star/protocol";

import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  packageRoot,
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);
const INGEST_TOKEN = "do-ingest-token-22";
const READ_TOKEN = "do-read-token-22";
const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");
const STAR_HUB_CLI_PATH = path.resolve(packageRoot, "../star-hub/src/cli.ts");

async function runStarHubCli(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ["--conditions=source", STAR_HUB_CLI_PATH, ...options.args],
      {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv,
        timeout: 30_000,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      readonly code?: number | string;
      readonly stdout?: string;
      readonly stderr?: string;
    };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

async function waitForFile(
  filePath: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for condition.");
}

async function startBuiltHubWithProxy(): Promise<{
  readonly hubUrl: string;
  readonly directHubUrl: string;
  readonly capturedFacts: ArchiveFact[];
  readonly getReadRequestCount: () => number;
  readonly dropNextAck: () => void;
  readonly getDroppedAckCount: () => number;
  readonly close: () => Promise<void>;
}> {
  const dir = mkdtempSync(path.join(tmpdir(), "star-do-hub-"));
  const dbPath = path.join(dir, "hub-v2.sqlite");
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));

  const server: ChildProcess = spawn(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", entry],
    {
      env: {
        ...process.env,
        STAR_HUB_DB_PATH: dbPath,
        STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
        STAR_HUB_READ_TOKEN: READ_TOKEN,
        HOST: "127.0.0.1",
        PORT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let stderr = "";
  server.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const cleanupServer = async () => {
    server.stdout?.destroy();
    server.stderr?.destroy();
    if (server.exitCode === null && server.signalCode === null) {
      server.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (server.exitCode === null && server.signalCode === null) {
            server.kill("SIGKILL");
          }
          resolve();
        }, 5000);
        server.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    server.unref();
    rmSync(dir, { recursive: true, force: true });
  };

  let directHubUrl: string;
  try {
    directHubUrl = await new Promise<string>((resolve, reject) => {
      const rl = createInterface({ input: server.stdout! });
      const timer = setTimeout(() => {
        rl.close();
        reject(new Error(`Hub server timed out starting. stderr=${stderr}`));
      }, 10_000);
      rl.on("line", (line) => {
        const match = /http:\/\/[^\s]+:\d+/u.exec(line);
        if (match !== null) {
          clearTimeout(timer);
          rl.close();
          resolve(match[0].replace(/\/+$/u, ""));
        }
      });
      server.once("exit", (code) => {
        clearTimeout(timer);
        rl.close();
        reject(
          new Error(`Hub exited early (${String(code)}). stderr=${stderr}`),
        );
      });
    });
  } catch (error) {
    await cleanupServer();
    throw error;
  }

  const capturedFacts: ArchiveFact[] = [];
  let readRequestCount = 0;
  let shouldDropNextAck = false;
  let droppedAckCount = 0;

  const proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyBuf = Buffer.concat(chunks);
      const reqUrl = new URL(req.url ?? "/", directHubUrl);
      if (req.method === "GET" && reqUrl.pathname.startsWith("/api/v2/")) {
        readRequestCount += 1;
      }
      if (req.method === "POST" && reqUrl.pathname === "/api/v2/ingest/batch") {
        try {
          const parsed = hubIngestBatchRequestSchema.parse(
            JSON.parse(bodyBuf.toString("utf8")),
          );
          capturedFacts.push(...parsed.facts);
        } catch {
          // Ignore malformed test payloads.
        }
      }

      const forwardReq = http.request(
        reqUrl,
        {
          method: req.method,
          headers: req.headers,
        },
        (forwardRes) => {
          const respChunks: Buffer[] = [];
          forwardRes.on("data", (c: Buffer) => respChunks.push(c));
          forwardRes.on("end", () => {
            if (
              req.method === "POST" &&
              reqUrl.pathname === "/api/v2/ingest/batch" &&
              forwardRes.statusCode === 200 &&
              shouldDropNextAck
            ) {
              shouldDropNextAck = false;
              droppedAckCount += 1;
              res.socket?.destroy();
              return;
            }
            const out = Buffer.concat(respChunks);
            res.writeHead(forwardRes.statusCode ?? 502, forwardRes.headers);
            res.end(out);
          });
        },
      );
      forwardReq.on("error", () => {
        if (!res.headersSent) {
          res.writeHead(502);
        }
        res.end();
      });
      forwardReq.end(bodyBuf);
    });
  });

  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const addr = proxy.address();
  assert.ok(addr !== null && typeof addr !== "string");
  const hubUrl = `http://127.0.0.1:${String(addr.port)}`;

  return {
    hubUrl,
    directHubUrl,
    capturedFacts,
    getReadRequestCount: () => readRequestCount,
    dropNextAck: () => {
      shouldDropNextAck = true;
    },
    getDroppedAckCount: () => droppedAckCount,
    close: async () => {
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
        proxy.closeAllConnections();
      });
      await cleanupServer();
    },
  };
}

function readEnvLog(
  filePath: string,
): readonly { readonly pid: number; readonly env: Record<string, string> }[] {
  return readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly pid: number;
          readonly env: Record<string, string>;
        },
    );
}

void describe("nested dispatch origin archive destination rules and dual-end filtering", () => {
  void it(
    "scrubs local-only parent and shared-worktree IDs from Hub payloads, preserves local history, and never backfills after config changes",
    { timeout: 120_000 },
    async (t) => {
      const hub = await startBuiltHubWithProxy();
      t.after(() => hub.close());

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_SYNC_INTERVAL_MS: "100",
          },
        },
        async (ctx) => {
          const setupLocal = await runSourceCliCommand({
            args: ["setup", "--node-name", "test-node", "--no-hub"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(setupLocal.exitCode, 0, setupLocal.stderr);

          const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
          const envLogPath = path.join(ctx.rootDir, "env-log.jsonl");
          const hubChildInvokeOut = path.join(
            ctx.rootDir,
            "out",
            "hub-child-invoke.json",
          );
          const managedHubCallOut = path.join(
            ctx.rootDir,
            "out",
            "managed-hub-call.json",
          );
          const localChildAfterPauseOut = path.join(
            ctx.rootDir,
            "out",
            "local-child-after-pause.json",
          );

          // Scenario A: local_only parent creates a managed worktree, then Hub is enabled,
          // then parent nests a child inheriting that local-only worktree.
          const localParent = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: ctx.repoDir,
            allowNestedDispatch: true,
          });
          assert.equal(localParent.session.archiveMode, "local_only");
          const localParentWt = localParent.session.workspace.worktreePath;
          assert.ok(localParentWt !== undefined);

          // Enable Hub reporting on the node (without any read token in executor env).
          const setupHub = await runSourceCliCommand({
            args: ["setup", "--hub-url", hub.hubUrl, "--token-stdin"],
            cwd: ctx.repoDir,
            stdin: `${INGEST_TOKEN}\n`,
            env: ctx.env,
          });
          assert.equal(setupHub.exitCode, 0, setupHub.stderr);

          ctx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            recordEnvLogPath: envLogPath,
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
                matchPrompt: "SPAWN_HUB_CHILD",
                resultText: "local-parent-done",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "invoke",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "inherit",
                      "--cwd",
                      localParentWt,
                      "--prompt",
                      "HUB_CHILD_TASK check ticket 04 and /nonexistent/ref.md",
                      "--detach",
                    ],
                    outputFile: hubChildInvokeOut,
                  },
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_HUB_CLI_PATH,
                      "sessions",
                    ],
                    outputFile: managedHubCallOut,
                  },
                ],
              },
              {
                matchPromptIncludes: "HUB_CHILD_TASK",
                resultText: "hub-child-done",
              },
              {
                matchPrompt: "SPAWN_LOCAL_CHILD_AFTER_PAUSE",
                resultText: "hub-parent-done",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "invoke",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "inherit",
                      "--cwd",
                      localParentWt,
                      "--prompt",
                      "LOCAL_CHILD_ON_HUB_WT",
                      "--detach",
                    ],
                    outputFile: localChildAfterPauseOut,
                  },
                ],
              },
              {
                matchPrompt: "LOCAL_CHILD_ON_HUB_WT",
                resultText: "local-child-done",
              },
            ],
          });

          const localParentTurn = await client.sendTurn({
            sessionId: localParent.session.sessionId,
            prompt: "SPAWN_HUB_CHILD",
          });
          await client.waitForTurns({
            ids: [localParentTurn.turn.turnId],
            mode: "all",
          });
          await waitForFile(hubChildInvokeOut);
          await waitForFile(managedHubCallOut);

          // Managed star-hub call must be rejected with zero HTTP requests to Hub.
          const managedHubCall = parseJson<{
            readonly status: number;
            readonly stderr: string;
          }>(readFileSync(managedHubCallOut, "utf8"));
          assert.equal(managedHubCall.status, 1);
          assert.match(managedHubCall.stderr, /MANAGED_RECURSION_FORBIDDEN/u);
          assert.equal(hub.getReadRequestCount(), 0);

          const hubChildInvoke = parseJson<{
            readonly status: number;
            readonly stdout: string;
            readonly stderr: string;
          }>(readFileSync(hubChildInvokeOut, "utf8"));
          assert.equal(hubChildInvoke.status, 0, hubChildInvoke.stderr);
          const hubChildData = parseJson<{
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly archiveMode: string;
              readonly dispatchOrigin?: {
                readonly sessionId: string;
                readonly turnId?: string;
              };
            };
          }>(hubChildInvoke.stdout).data;
          // Child takes the node's current Hub destination (never inherits parent's local_only).
          assert.equal(hubChildData.archiveMode, "hub");
          // Local view retains the full parent session + turn origin and worktree ownership.
          assert.deepStrictEqual(hubChildData.dispatchOrigin, {
            sessionId: localParent.session.sessionId,
            turnId: localParentTurn.turn.turnId,
          });
          const localChildStatus = await client.getSessionStatus({
            sessionId: hubChildData.sessionId,
          });
          assert.equal(
            localChildStatus.session.workspace.creatorSessionId,
            localParent.session.sessionId,
          );
          assert.ok(
            localChildStatus.session.workspace.activeUserSessionIds?.includes(
              localParent.session.sessionId,
            ),
          );

          await client.waitForTurns({
            ids: [hubChildData.turnId],
            mode: "all",
          });

          // Wait until Hub receives the hub child's completed turn_observation.
          await waitFor(async () => {
            const hasCompleted = hub.capturedFacts.some(
              (f) =>
                f.factType === "turn_observation" &&
                f.subject.turnId === hubChildData.turnId &&
                f.payload.status === "completed",
            );
            return hasCompleted ? true : undefined;
          });

          // Hub payloads for the hub child must NOT leak the local-only parent session or turn ID.
          const hubChildSessionFacts = hub.capturedFacts.filter(
            (f): f is Extract<ArchiveFact, { factType: "session_state" }> =>
              f.factType === "session_state" &&
              f.subject.sessionId === hubChildData.sessionId,
          );
          assert.ok(hubChildSessionFacts.length > 0);
          for (const fact of hubChildSessionFacts) {
            assert.equal(fact.payload.dispatchOrigin, undefined);
            assert.equal(fact.payload.workspace.creatorSessionId, undefined);
            assert.equal(
              fact.payload.workspace.activeUserSessionIds?.includes(
                localParent.session.sessionId,
              ) ?? false,
              false,
            );
            // Note: requestedCwd/effectiveCwd are the real OS directory paths (<worktrees>/<repo>/<creatorSessionId>);
            // exclude only those two path fields when checking for leaked session-ID references.
            const factWithoutCwdPaths = {
              ...fact,
              payload: {
                ...fact.payload,
                workspace: {
                  ...fact.payload.workspace,
                  requestedCwd: "<cwd>",
                  effectiveCwd: "<cwd>",
                },
              },
            };
            const serialized = JSON.stringify(factWithoutCwdPaths);
            assert.equal(
              serialized.includes(localParent.session.sessionId),
              false,
              `Hub session_state leaked local-only parent sessionId: ${serialized}`,
            );
            assert.equal(
              serialized.includes(localParentTurn.turn.turnId),
              false,
              `Hub session_state leaked local-only parent turnId: ${serialized}`,
            );
          }

          const hubChildTurnFacts = hub.capturedFacts.filter(
            (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
              f.factType === "turn_observation" &&
              f.subject.turnId === hubChildData.turnId,
          );
          assert.ok(hubChildTurnFacts.length > 0);
          for (const fact of hubChildTurnFacts) {
            assert.equal(fact.payload.dispatchOrigin, undefined);
            const serialized = JSON.stringify(fact);
            assert.equal(
              serialized.includes(localParent.session.sessionId),
              false,
              `Hub turn_observation leaked local-only parent sessionId: ${serialized}`,
            );
            assert.equal(
              serialized.includes(localParentTurn.turn.turnId),
              false,
              `Hub turn_observation leaked local-only parent turnId: ${serialized}`,
            );
          }

          // Close local-only parent while hub child is open, then close hub child.
          await client.closeSession({
            sessionId: localParent.session.sessionId,
          });
          await client.closeSession({ sessionId: hubChildData.sessionId });
          await waitFor(async () => {
            const d = await client.doctor();
            return d.diagnostics?.outbox.pendingCount === 0 ? true : undefined;
          });
          assert.equal(
            hub.capturedFacts.some(
              (f) =>
                (f.factType === "session_state" ||
                  f.factType === "worktree_reclamation") &&
                f.subject.sessionId === localParent.session.sessionId,
            ),
            false,
          );

          // Scenario B: hub parent creates a managed worktree, then --no-hub pauses reporting,
          // then hub parent nests a local_only child inheriting the hub parent's worktree.
          const hubParent = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            cwd: ctx.repoDir,
            allowNestedDispatch: true,
          });
          assert.equal(hubParent.session.archiveMode, "hub");
          const hubParentWt = hubParent.session.workspace.worktreePath;
          assert.ok(hubParentWt !== undefined);

          // Also create a second local_only child on hubParentWt directly so retentionDetail
          // names a local_only sibling when hubParent closes with keepWorktree=true.
          const pauseHub = await runSourceCliCommand({
            args: ["setup", "--no-hub"],
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          assert.equal(pauseHub.exitCode, 0, pauseHub.stderr);

          ctx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            recordEnvLogPath: envLogPath,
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
                matchPrompt: "SPAWN_LOCAL_CHILD_AFTER_PAUSE",
                resultText: "hub-parent-done",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "invoke",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "inherit",
                      "--cwd",
                      hubParentWt,
                      "--prompt",
                      "LOCAL_CHILD_ON_HUB_WT",
                      "--detach",
                    ],
                    outputFile: localChildAfterPauseOut,
                  },
                ],
              },
              {
                matchPrompt: "LOCAL_CHILD_ON_HUB_WT",
                resultText: "local-child-done",
              },
            ],
          });

          const hubParentTurn = await client.sendTurn({
            sessionId: hubParent.session.sessionId,
            prompt: "SPAWN_LOCAL_CHILD_AFTER_PAUSE",
          });
          await client.waitForTurns({
            ids: [hubParentTurn.turn.turnId],
            mode: "all",
          });
          await waitForFile(localChildAfterPauseOut);
          const localChildRes = parseJson<{
            readonly status: number;
            readonly stdout: string;
            readonly stderr: string;
          }>(readFileSync(localChildAfterPauseOut, "utf8"));
          assert.equal(localChildRes.status, 0, localChildRes.stderr);
          const localChildData = parseJson<{
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly archiveMode: string;
              readonly dispatchOrigin?: {
                readonly sessionId: string;
                readonly turnId?: string;
              };
            };
          }>(localChildRes.stdout).data;
          // Child takes paused node setting (local_only) instead of inheriting parent's hub destination.
          assert.equal(localChildData.archiveMode, "local_only");
          assert.deepStrictEqual(localChildData.dispatchOrigin, {
            sessionId: hubParent.session.sessionId,
            turnId: hubParentTurn.turn.turnId,
          });
          await client.waitForTurns({
            ids: [localChildData.turnId],
            mode: "all",
          });

          // Close hub parent while local_only child is still active (with keepWorktree=true too
          // so both session_state shared_in_use and worktree_reclamation explicit_keep fire!).
          await client.closeSession({
            sessionId: hubParent.session.sessionId,
            keepWorktree: true,
          });
          await client.closeSession({
            sessionId: localChildData.sessionId,
          });

          // Verify local star retains the local_only child in hubParent's creator view.
          // Resume reporting to original Hub so queued facts for hubParent flush.
          const resumeHub = await runSourceCliCommand({
            args: ["setup", "--hub-url", hub.hubUrl, "--token-stdin"],
            cwd: ctx.repoDir,
            stdin: `${INGEST_TOKEN}\n`,
            env: ctx.env,
          });
          assert.equal(resumeHub.exitCode, 0, resumeHub.stderr);

          await waitFor(async () => {
            const d = await client.doctor();
            return d.diagnostics?.outbox.pendingCount === 0 ? true : undefined;
          });

          // Hub must NOT contain the local_only child session/turn ID anywhere in hubParent's facts
          // or anywhere else in captured facts, and re-enabling Hub must NOT backfill it.
          for (const fact of hub.capturedFacts) {
            const serialized = JSON.stringify(fact);
            assert.equal(
              serialized.includes(localChildData.sessionId),
              false,
              `Hub fact ${fact.factType}/${fact.factId} leaked local-only child sessionId: ${serialized}`,
            );
            assert.equal(
              serialized.includes(localChildData.turnId),
              false,
              `Hub fact ${fact.factType}/${fact.factId} leaked local-only child turnId: ${serialized}`,
            );
          }

          // Confirm hubParent's closed session_state and retained worktree_reclamation arrived.
          assert.ok(
            hub.capturedFacts.some(
              (f) =>
                f.factType === "session_state" &&
                f.subject.sessionId === hubParent.session.sessionId &&
                f.payload.lifecycle === "closed",
            ),
          );
          assert.ok(
            hub.capturedFacts.some(
              (f) =>
                f.factType === "worktree_reclamation" &&
                f.subject.sessionId === hubParent.session.sessionId &&
                f.payload.outcome === "retained",
            ),
          );

          // Ensure no STAR_HUB_* variables were injected into the managed harness worker env.
          const logged = readEnvLog(envLogPath);
          assert.ok(logged.length > 0);
          for (const entry of logged) {
            const hubKeys = Object.keys(entry.env).filter((k) =>
              k.startsWith("STAR_HUB_"),
            );
            assert.deepStrictEqual(hubKeys, []);
          }
        },
      );
    },
  );

  void it("strips dispatchOrigin on session_state and turn_observation when origin archiveHubUrl differs from target hub URL, and preserves canonicalized same-Hub session-only origin", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-do-mismatch-"));
    try {
      const storage = new StarStorage({
        dbPath: path.join(dir, "star.sqlite"),
        stateDir: dir,
        nodeId: "node-mismatch-1",
      });
      const accepted = storage.acceptCreate({
        sessionId: "ses_target_hub_a",
        requestHash: "hash-a",
        requestedTarget: { harness: "mcode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: "https://hub-a.example.com",
        dispatchOrigin: {
          sessionId: "ses_origin_hub_b",
          turnId: "trn_origin_hub_b",
          archiveMode: "hub",
          archiveHubUrl: "https://hub-b.example.com/",
        },
      });
      assert.equal(accepted.kind, "accepted");
      assert.deepStrictEqual(accepted.session.dispatchOrigin, {
        sessionId: "ses_origin_hub_b",
        turnId: "trn_origin_hub_b",
      });
      const acceptedSend = storage.acceptSend({
        sessionId: "ses_target_hub_a",
        requestHash: "hash-send-a",
        prompt: "cross-hub prompt",
        dispatchOrigin: {
          sessionId: "ses_origin_hub_b",
          turnId: "trn_origin_hub_b",
          archiveMode: "hub",
          archiveHubUrl: "https://hub-b.example.com",
        },
      });
      assert.equal(acceptedSend.kind, "accepted");
      assert.deepStrictEqual(acceptedSend.turn.dispatchOrigin, {
        sessionId: "ses_origin_hub_b",
        turnId: "trn_origin_hub_b",
      });

      const sameHubChild = storage.acceptCreate({
        sessionId: "ses_target_same_hub",
        requestHash: "hash-same",
        requestedTarget: { harness: "mcode", model: "acme/m1" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: dir,
          effectiveCwd: dir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "hub",
        archiveHubUrl: "https://hub-a.example.com/",
        dispatchOrigin: {
          sessionId: "ses_origin_hub_a",
          archiveMode: "hub",
          archiveHubUrl: "https://hub-a.example.com",
        },
      });
      assert.equal(sameHubChild.kind, "accepted");

      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: "https://hub-a.example.com",
        maxItems: 50,
      });
      assert.ok(batch !== undefined);
      const mismatchSessionFacts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "session_state" }> =>
          f.factType === "session_state" &&
          f.subject.sessionId === "ses_target_hub_a",
      );
      const mismatchTurnFacts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
          f.factType === "turn_observation" &&
          f.subject.sessionId === "ses_target_hub_a",
      );
      assert.ok(mismatchSessionFacts.length > 0);
      assert.ok(mismatchTurnFacts.length > 0);
      for (const fact of mismatchSessionFacts) {
        assert.equal(fact.payload.dispatchOrigin, undefined);
        const serialized = JSON.stringify(fact);
        assert.equal(serialized.includes("ses_origin_hub_b"), false);
        assert.equal(serialized.includes("trn_origin_hub_b"), false);
      }
      for (const fact of mismatchTurnFacts) {
        assert.equal(fact.payload.dispatchOrigin, undefined);
        const serialized = JSON.stringify(fact);
        assert.equal(serialized.includes("ses_origin_hub_b"), false);
        assert.equal(serialized.includes("trn_origin_hub_b"), false);
      }

      const sameHubFacts = batch.request.facts.filter(
        (f): f is Extract<ArchiveFact, { factType: "session_state" }> =>
          f.factType === "session_state" &&
          f.subject.sessionId === "ses_target_same_hub",
      );
      assert.equal(sameHubFacts.length, 1);
      assert.deepStrictEqual(sameHubFacts[0]?.payload.dispatchOrigin, {
        sessionId: "ses_origin_hub_a",
      });
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it(
    "traces same-Hub nested dispatches bidirectionally across isolated local and star-hub read environments, keeps destination on send/interrupt/retry, and omits unknown turnId",
    { timeout: 120_000 },
    async (t) => {
      const hub = await startBuiltHubWithProxy();
      t.after(() => hub.close());

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_SYNC_INTERVAL_MS: "100",
          },
        },
        async (ctx) => {
          const setupHub = await runSourceCliCommand({
            args: [
              "setup",
              "--node-name",
              "test-node",
              "--hub-url",
              hub.hubUrl,
              "--token-stdin",
            ],
            cwd: ctx.repoDir,
            stdin: `${INGEST_TOKEN}\n`,
            env: ctx.env,
          });
          assert.equal(setupHub.exitCode, 0, setupHub.stderr);

          const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
          const childStartedFile = path.join(
            ctx.rootDir,
            "flags",
            "same-hub-child-started",
          );
          const releaseChildFile = path.join(
            ctx.rootDir,
            "flags",
            "release-same-hub-child",
          );
          const childInvokeOut = path.join(
            ctx.rootDir,
            "out",
            "same-hub-child-invoke.json",
          );
          const sendToExistingHubOut = path.join(
            ctx.rootDir,
            "out",
            "send-to-existing-hub.json",
          );
          const sendToExistingLocalOut = path.join(
            ctx.rootDir,
            "out",
            "send-to-existing-local.json",
          );

          const existingHubTarget = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
          });
          assert.equal(existingHubTarget.session.archiveMode, "hub");

          // Pause temporarily to create an existing local_only target session, then resume.
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["setup", "--no-hub"],
                cwd: ctx.repoDir,
                env: ctx.env,
              })
            ).exitCode,
            0,
          );
          const existingLocalTarget = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
          });
          assert.equal(existingLocalTarget.session.archiveMode, "local_only");
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["setup", "--hub-url", hub.hubUrl, "--token-stdin"],
                cwd: ctx.repoDir,
                stdin: `${INGEST_TOKEN}\n`,
                env: ctx.env,
              })
            ).exitCode,
            0,
          );

          const authParent = await client.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            allowNestedDispatch: true,
          });
          assert.equal(authParent.session.archiveMode, "hub");

          const verbatimChildPrompt =
            "CHILD_SLOW_TASK inspect ticket 04 and /nonexistent/file.md verbatim";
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
                matchPrompt: "PARENT_DISPATCH_AND_HANG",
                resultText: "parent-should-be-interrupted",
                hangUntilInterrupt: true,
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "invoke",
                      "--harness",
                      "mcode",
                      "--model",
                      "acme/shared-model",
                      "--workspace",
                      "inherit",
                      "--cwd",
                      ctx.repoDir,
                      "--prompt",
                      verbatimChildPrompt,
                      "--detach",
                    ],
                    outputFile: childInvokeOut,
                  },
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "send",
                      existingLocalTarget.session.sessionId,
                      "--prompt",
                      "SEND_TO_LOCAL_TARGET",
                      "--detach",
                    ],
                    outputFile: sendToExistingLocalOut,
                  },
                ],
              },
              {
                matchPromptIncludes: "CHILD_SLOW_TASK",
                resultText: "child-survived-parent-interrupt",
                turnStartedFile: childStartedFile,
                waitForFileBeforeTurnComplete: releaseChildFile,
              },
              {
                matchPrompt: "SEND_TO_LOCAL_TARGET",
                resultText: "local-target-ok",
              },
              {
                matchPrompt: "SEND_TO_HUB_WHILE_PAUSED",
                resultText: "hub-target-ok",
              },
              {
                matchPrompt: "PARENT_SEND_HUB_WHILE_PAUSED",
                resultText: "parent-paused-send-done",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "--conditions=source",
                      STAR_CLI_PATH,
                      "send",
                      existingHubTarget.session.sessionId,
                      "--prompt",
                      "SEND_TO_HUB_WHILE_PAUSED",
                      "--detach",
                    ],
                    outputFile: sendToExistingHubOut,
                  },
                ],
              },
              {
                matchPrompt: "SESSION_ONLY_CHILD",
                resultText: "session-only-done",
              },
            ],
          });

          // Drop the next Hub ingest ack to verify retransmission deduplication.
          hub.dropNextAck();

          const parentTurn1 = await client.sendTurn({
            sessionId: authParent.session.sessionId,
            prompt: "PARENT_DISPATCH_AND_HANG",
          });
          await waitForFile(childInvokeOut);
          await waitForFile(sendToExistingLocalOut);
          await waitForFile(childStartedFile);

          const childInvoke = parseJson<{
            readonly status: number;
            readonly stdout: string;
            readonly stderr: string;
          }>(readFileSync(childInvokeOut, "utf8"));
          assert.equal(childInvoke.status, 0, childInvoke.stderr);
          const childData = parseJson<{
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly archiveMode: string;
            };
          }>(childInvoke.stdout).data;
          assert.equal(childData.archiveMode, "hub");

          const localSendData = parseJson<{
            readonly data: {
              readonly turnId: string;
              readonly archiveMode: string;
            };
          }>(
            parseJson<{ readonly stdout: string }>(
              readFileSync(sendToExistingLocalOut, "utf8"),
            ).stdout,
          ).data;
          // Sending to an existing local_only target while Hub is enabled stays local_only!
          assert.equal(localSendData.archiveMode, "local_only");

          // Interrupt parent while child is still executing; child must survive and keep hub destination.
          await client.interrupt({ turnId: parentTurn1.turn.turnId });
          const interruptedParent = await client.waitForTurns({
            ids: [parentTurn1.turn.turnId],
            mode: "all",
          });
          assert.equal(interruptedParent.turns[0]?.status, "interrupted");

          writeFileSync(releaseChildFile, "go", "utf8");
          const settledChild = await client.waitForTurns({
            ids: [childData.turnId],
            mode: "all",
          });
          assert.equal(settledChild.turns[0]?.status, "completed");
          assert.equal(
            settledChild.turns[0]?.resultText,
            "child-survived-parent-interrupt",
          );
          assert.equal(settledChild.turns[0]?.promptText, verbatimChildPrompt);

          await client.waitForTurns({
            ids: [localSendData.turnId],
            mode: "all",
          });

          // Pause reporting, then have hub parent send to the existing hub target -> target keeps hub destination!
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["setup", "--no-hub"],
                cwd: ctx.repoDir,
                env: ctx.env,
              })
            ).exitCode,
            0,
          );
          const parentTurn2 = await client.sendTurn({
            sessionId: authParent.session.sessionId,
            prompt: "PARENT_SEND_HUB_WHILE_PAUSED",
          });
          await client.waitForTurns({
            ids: [parentTurn2.turn.turnId],
            mode: "all",
          });
          await waitForFile(sendToExistingHubOut);
          const hubSendRes = parseJson<{
            readonly status: number;
            readonly stdout: string;
            readonly stderr: string;
          }>(readFileSync(sendToExistingHubOut, "utf8"));
          assert.equal(hubSendRes.status, 0, hubSendRes.stderr);
          const hubSendData = parseJson<{
            readonly data: {
              readonly turnId: string;
              readonly archiveMode: string;
            };
          }>(hubSendRes.stdout).data;
          assert.equal(hubSendData.archiveMode, "hub");
          await client.waitForTurns({
            ids: [hubSendData.turnId],
            mode: "all",
          });

          // Resume Hub and create a session-only nested dispatch using authParent's caller token
          // while NO turn is active on authParent (so turnId is unknown and must stay omitted).
          assert.equal(
            (
              await runSourceCliCommand({
                args: ["setup", "--hub-url", hub.hubUrl, "--token-stdin"],
                cwd: ctx.repoDir,
                stdin: `${INGEST_TOKEN}\n`,
                env: ctx.env,
              })
            ).exitCode,
            0,
          );
          // Capture authParent's caller token from a nested env print, or use a quick local helper command.
          const tokenCaptureOut = path.join(
            ctx.rootDir,
            "out",
            "auth-parent-env.json",
          );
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
                matchPrompt: "CAPTURE_ENV",
                resultText: "env-captured",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      "-e",
                      "console.log(JSON.stringify({callerToken:process.env.STAR_MANAGED_CALLER_TOKEN,workerToken:process.env.STAR_MANAGED_WORKER_TOKEN}))",
                    ],
                    outputFile: tokenCaptureOut,
                  },
                ],
              },
              {
                matchPrompt: "SESSION_ONLY_CHILD",
                resultText: "session-only-done",
              },
            ],
          });
          const captureTurn = await client.sendTurn({
            sessionId: authParent.session.sessionId,
            prompt: "CAPTURE_ENV",
          });
          await client.waitForTurns({
            ids: [captureTurn.turn.turnId],
            mode: "all",
          });
          await waitForFile(tokenCaptureOut);
          const tokens = parseJson<{
            readonly callerToken: string;
            readonly workerToken: string;
          }>(
            parseJson<{ readonly stdout: string }>(
              readFileSync(tokenCaptureOut, "utf8"),
            ).stdout,
          );
          const sessionOnlyRun = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--cwd",
              ctx.repoDir,
              "--prompt",
              "SESSION_ONLY_CHILD",
              "--detach",
            ],
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_MANAGED: "1",
              STAR_MANAGED_CALLER_TOKEN: tokens.callerToken,
              STAR_MANAGED_WORKER_TOKEN: tokens.workerToken,
              STAR_MANAGED_NESTED_DISPATCH: "1",
            },
          });
          assert.equal(sessionOnlyRun.exitCode, 0, sessionOnlyRun.stderr);
          const sessionOnlyChild = parseJson<{
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly dispatchOrigin?: {
                readonly sessionId: string;
                readonly turnId?: string;
              };
            };
          }>(sessionOnlyRun.stdout).data;
          assert.deepStrictEqual(sessionOnlyChild.dispatchOrigin, {
            sessionId: authParent.session.sessionId,
          });
          await client.waitForTurns({
            ids: [sessionOnlyChild.turnId],
            mode: "all",
          });

          await waitFor(async () => {
            const d = await client.doctor();
            return d.diagnostics?.outbox.pendingCount === 0 ? true : undefined;
          });
          assert.ok(hub.getDroppedAckCount() >= 1);

          // Isolated read environment #2: star-hub with read token only and NO node state dir or ingest token.
          const readDir = mkdtempSync(path.join(tmpdir(), "star-do-read-env-"));
          try {
            const isolatedReadEnv: Record<string, string | undefined> = {
              PATH: process.env.PATH,
              HOME: readDir,
              STAR_HUB_READ_URL: hub.hubUrl,
              STAR_HUB_READ_TOKEN: READ_TOKEN,
            };

            const hubChildSesRun = await runStarHubCli({
              args: ["session", childData.sessionId],
              cwd: readDir,
              env: isolatedReadEnv,
            });
            assert.equal(hubChildSesRun.exitCode, 0, hubChildSesRun.stderr);
            const hubChildSes = parseJson<{
              readonly data: {
                readonly session: {
                  readonly dispatchOrigin?: {
                    readonly sessionId: string;
                    readonly turnId?: string;
                  };
                };
              };
            }>(hubChildSesRun.stdout).data;
            assert.deepStrictEqual(hubChildSes.session.dispatchOrigin, {
              sessionId: authParent.session.sessionId,
              turnId: parentTurn1.turn.turnId,
            });

            const hubChildTurnRun = await runStarHubCli({
              args: ["turn", childData.turnId],
              cwd: readDir,
              env: isolatedReadEnv,
            });
            assert.equal(hubChildTurnRun.exitCode, 0, hubChildTurnRun.stderr);
            const hubChildTurn = parseJson<{
              readonly data: {
                readonly turn: {
                  readonly status: string;
                  readonly promptText?: string;
                  readonly dispatchOrigin?: {
                    readonly sessionId: string;
                    readonly turnId?: string;
                  };
                };
              };
            }>(hubChildTurnRun.stdout).data;
            assert.equal(hubChildTurn.turn.status, "completed");
            assert.equal(hubChildTurn.turn.promptText, verbatimChildPrompt);
            assert.deepStrictEqual(hubChildTurn.turn.dispatchOrigin, {
              sessionId: authParent.session.sessionId,
              turnId: parentTurn1.turn.turnId,
            });

            // Reverse lookup from parent session returns all dual-Hub dispatches without duplicates,
            // and excludes existingLocalTarget's local_only send!
            const parentDispatchedRun = await runStarHubCli({
              args: ["dispatched", authParent.session.sessionId],
              cwd: readDir,
              env: isolatedReadEnv,
            });
            assert.equal(
              parentDispatchedRun.exitCode,
              0,
              parentDispatchedRun.stderr,
            );
            const parentDispatched = parseJson<{
              readonly data: {
                readonly items: readonly {
                  readonly childSessionId: string;
                  readonly childTurnId?: string;
                  readonly parentTurnId?: string;
                  readonly childArchived: boolean;
                }[];
              };
            }>(parentDispatchedRun.stdout).data;
            assert.ok(
              parentDispatched.items.some(
                (i) =>
                  i.childSessionId === childData.sessionId &&
                  i.childTurnId === undefined &&
                  i.parentTurnId === parentTurn1.turn.turnId &&
                  i.childArchived === true,
              ),
            );
            assert.ok(
              parentDispatched.items.some(
                (i) =>
                  i.childSessionId === existingHubTarget.session.sessionId &&
                  i.childTurnId === hubSendData.turnId &&
                  i.parentTurnId === parentTurn2.turn.turnId &&
                  i.childArchived === true,
              ),
            );
            assert.ok(
              parentDispatched.items.some(
                (i) =>
                  i.childSessionId === sessionOnlyChild.sessionId &&
                  i.childTurnId === undefined &&
                  i.parentTurnId === undefined &&
                  i.childArchived === true,
              ),
            );
            assert.equal(
              parentDispatched.items.some(
                (i) =>
                  i.childSessionId === existingLocalTarget.session.sessionId,
              ),
              false,
            );
            // Ensure no duplicate (childSessionId, childTurnId) keys after ack-drop retry.
            const keys = parentDispatched.items.map(
              (i) => `${i.childSessionId}::${i.childTurnId ?? ""}`,
            );
            assert.equal(new Set(keys).size, keys.length);

            // Reverse lookup from parentTurn1 excludes the session-only child.
            const turn1DispatchedRun = await runStarHubCli({
              args: ["dispatched", parentTurn1.turn.turnId],
              cwd: readDir,
              env: isolatedReadEnv,
            });
            assert.equal(
              turn1DispatchedRun.exitCode,
              0,
              turn1DispatchedRun.stderr,
            );
            const turn1Dispatched = parseJson<{
              readonly data: {
                readonly items: readonly { readonly childSessionId: string }[];
              };
            }>(turn1DispatchedRun.stdout).data;
            assert.equal(
              turn1Dispatched.items.some(
                (i) => i.childSessionId === sessionOnlyChild.sessionId,
              ),
              false,
            );

            // Local-only send must be 404 on Hub.
            const localSendHubRun = await runStarHubCli({
              args: ["turn", localSendData.turnId],
              cwd: readDir,
              env: isolatedReadEnv,
            });
            assert.equal(localSendHubRun.exitCode, 1);
            assert.match(localSendHubRun.stderr, /NOT_FOUND/u);
          } finally {
            rmSync(readDir, { recursive: true, force: true });
          }

          // Local star readback retains localSendData and its origin too.
          const localSendStatus = await client.getTurnStatus({
            turnId: localSendData.turnId,
          });
          assert.deepStrictEqual(localSendStatus.turn.dispatchOrigin, {
            sessionId: authParent.session.sessionId,
            turnId: parentTurn1.turn.turnId,
          });

          for (const sid of [
            authParent.session.sessionId,
            childData.sessionId,
            sessionOnlyChild.sessionId,
            existingHubTarget.session.sessionId,
            existingLocalTarget.session.sessionId,
          ]) {
            await client.closeSession({ sessionId: sid });
          }
        },
      );
    },
  );
});
