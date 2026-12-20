import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient } from "@boringparts/star/client";
import type { HubApi } from "@star/api/rpc";
import {
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExecutionEventsPageResponseSchema,
  hubIngestBatchRequestSchema,
  hubTurnDetailResponseSchema,
  type ArchiveFact,
} from "@star/protocol";
import { hc } from "hono/client";

import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const INGEST_TOKEN = "th-ingest-token-16";
const READ_TOKEN = "th-read-token-16";
const STAR_PKG_VERSION = (
  createRequire(import.meta.url)("../../package.json") as {
    readonly version: string;
  }
).version;

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

async function startBuiltHubWithReceiptDropProxy(): Promise<{
  readonly hubUrl: string;
  readonly directHubUrl: string;
  readonly capturedFacts: ArchiveFact[];
  readonly dropNextAck: () => void;
  readonly getDroppedAckCount: () => number;
  readonly close: () => Promise<void>;
}> {
  const dir = mkdtempSync(path.join(tmpdir(), "star-th-hub-"));
  const dbPath = path.join(dir, "hub-v3.sqlite");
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
  let shouldDropNextAck = false;
  let droppedAckCount = 0;

  const proxy = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const bodyBuf = Buffer.concat(chunks);
      const reqUrl = new URL(req.url ?? "/", directHubUrl);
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

void describe("Turn history end-to-end from acceptance to offline Hub readback", () => {
  void it(
    "records matching CLI/SDK turn_observation facts with daemonVersion, rejects pre-acceptance calls cleanly, preserves failures and retries without duplicates, and serves offline history",
    { timeout: 120_000 },
    async (t) => {
      const hub = await startBuiltHubWithReceiptDropProxy();
      t.after(() => hub.close());

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: hub.hubUrl,
            STAR_HUB_INGEST_TOKEN: INGEST_TOKEN,
            STAR_HUB_SYNC_INTERVAL_MS: "100",
          },
        },
        async (envCtx) => {
          envCtx.writeFakeConfig({
            harnessVersion: "1.5.2",
            authenticated: true,
            models: [
              {
                model: "acme/review-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "cli-ok-prompt",
                resultText: "CLI reply body.",
              },
              {
                matchPrompt: "sdk-ok-prompt",
                resultText: "SDK reply body.",
              },
              {
                matchPrompt: "startup-fail-prompt",
                failTurn: {
                  rpcCode: -32002,
                  message: "Startup initialization failed after acceptance",
                  nativeContextRecoverable: false,
                },
              },
              {
                matchPrompt: "exec-fail-prompt",
                failTurn: {
                  rpcCode: -32000,
                  message: "Execution failed mid-turn",
                  nativeContextRecoverable: true,
                },
              },
            ],
          });

          const setupRes = await runSourceCliCommand({
            args: ["setup", "--hub-url", hub.hubUrl, "--token-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: `${INGEST_TOKEN}\n`,
          });
          assert.equal(setupRes.exitCode, 0, setupRes.stderr);

          // 1. Pre-acceptance rejections must leave zero turns locally and zero facts on Hub.
          const badSyntax = await runSourceCliCommand({
            args: ["invoke", "--unknown-flag"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(badSyntax.exitCode, 2);

          const managedReject = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/review-model",
              "--workspace",
              "inherit",
              "--prompt",
              "should-never-run",
            ],
            cwd: envCtx.repoDir,
            env: {
              ...envCtx.env,
              STAR_MANAGED: "1",
            },
          });
          assert.equal(managedReject.exitCode, 1);

          // 2. CLI invoke with --request-id (plus drop first ingest ACK once to verify retry deduplication).
          hub.dropNextAck();
          const cliInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/review-model",
              "--workspace",
              "inherit",
              "--cwd",
              envCtx.repoDir,
              "--prompt",
              "cli-ok-prompt",
              "--request-id",
              "req_cli_ok_1",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliInvoke.exitCode, 0, cliInvoke.stderr);
          const cliEnvelope = JSON.parse(cliInvoke.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly status: string;
              readonly replyDeliveryStatus: string;
            };
          };
          const cliSessionId = cliEnvelope.data.sessionId;
          const cliTurnId = cliEnvelope.data.turnId;
          assert.equal(cliEnvelope.data.status, "completed");
          assert.equal(cliEnvelope.data.replyDeliveryStatus, "delivered");

          // Replay same request-id and conflict with different prompt -> no extra turn or observation.
          const cliReplay = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/review-model",
              "--workspace",
              "inherit",
              "--cwd",
              envCtx.repoDir,
              "--prompt",
              "cli-ok-prompt",
              "--request-id",
              "req_cli_ok_1",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliReplay.exitCode, 0, cliReplay.stderr);
          const replayEnv = JSON.parse(cliReplay.stdout) as {
            readonly data: {
              readonly turnId: string;
              readonly idempotentReplay: boolean;
            };
          };
          assert.equal(replayEnv.data.turnId, cliTurnId);
          assert.equal(replayEnv.data.idempotentReplay, true);

          const cliConflict = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/review-model",
              "--workspace",
              "inherit",
              "--cwd",
              envCtx.repoDir,
              "--prompt",
              "conflicting-prompt",
              "--request-id",
              "req_cli_ok_1",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliConflict.exitCode, 1);

          // 3. SDK invoke + repeated wait/status/turns/milestones must not generate extra observations.
          const sdk = createStarClient({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });
          const sdkInvoke = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/review-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "sdk-ok-prompt",
            requestId: "req_sdk_ok_1",
          });
          const sdkTurnId = sdkInvoke.turn.turnId;
          assert.equal(sdkInvoke.turn.daemonVersion, STAR_PKG_VERSION);
          assert.equal(sdkInvoke.turn.status, "completed");

          await sdk.waitForTurns({ ids: [cliTurnId, sdkTurnId] });
          await sdk.getTurnStatus({ turnId: cliTurnId });
          await sdk.listTurns({ sessionId: cliSessionId });
          for await (const _frame of sdk.subscribeMilestones({
            turnId: cliTurnId,
            follow: false,
          })) {
            // Pure read subscription.
          }

          // 4. Post-acceptance startup failure and execution error.
          const startupFail = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/review-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "startup-fail-prompt",
          });
          assert.equal(startupFail.turn.status, "failed");
          assert.equal(startupFail.turn.replyDeliveryStatus, "no_reply_body");
          assert.equal(startupFail.turn.daemonVersion, STAR_PKG_VERSION);

          const execFail = await sdk.sendTurnAndWait({
            sessionId: sdkInvoke.session.sessionId,
            prompt: "exec-fail-prompt",
          });
          assert.equal(execFail.turn.status, "failed");
          assert.equal(execFail.turn.replyDeliveryStatus, "no_reply_body");
          assert.equal(execFail.turn.daemonVersion, STAR_PKG_VERSION);

          const hubClient = hc<HubApi>(hub.directHubUrl);
          const readHeaders = { authorization: `Bearer ${READ_TOKEN}` };

          // Wait until all 4 turns are settled on Hub and receipt retry succeeded.
          await waitFor(async () => {
            if (hub.getDroppedAckCount() < 1) {
              return undefined;
            }
            for (const tid of [
              cliTurnId,
              sdkTurnId,
              startupFail.turn.turnId,
              execFail.turn.turnId,
            ]) {
              const res = await hubClient.api.v2.turns[":turnId"].$get(
                { param: { turnId: tid } },
                { headers: readHeaders },
              );
              if (res.status !== 200) {
                return undefined;
              }
              const detail = hubTurnDetailResponseSchema.parse(
                await res.json(),
              );
              if (
                detail.turn.status === "running" ||
                detail.turn.status === "stopping"
              ) {
                return undefined;
              }
            }
            return true;
          });

          // Stop source daemon cleanly BEFORE reading offline Hub history.
          await envCtx.stopDaemonGracefully();

          // Verify zero pre-acceptance rejected prompts or credentials leaked into captured Hub facts.
          const capturedSerialized = JSON.stringify(hub.capturedFacts);
          assert.equal(capturedSerialized.includes("should-never-run"), false);
          assert.equal(
            capturedSerialized.includes("conflicting-prompt"),
            false,
          );
          assert.equal(capturedSerialized.includes(INGEST_TOKEN), false);
          assert.equal(capturedSerialized.includes("--unknown-flag"), false);

          // Verify CLI and SDK turn_observation facts share the exact same schema and field set.
          const cliDetailRes = await hubClient.api.v2.turns[":turnId"].$get(
            { param: { turnId: cliTurnId } },
            { headers: readHeaders },
          );
          assert.equal(cliDetailRes.status, 200);
          assert.equal(
            cliDetailRes.headers.get(HUB_ARCHIVE_PROTOCOL_HEADER),
            HUB_ARCHIVE_PROTOCOL_VERSION,
          );
          const cliDetail = hubTurnDetailResponseSchema.parse(
            await cliDetailRes.json(),
          );
          assert.equal(cliDetail.turn.daemonVersion, STAR_PKG_VERSION);
          assert.equal(cliDetail.turn.promptText, "cli-ok-prompt");
          assert.equal(cliDetail.turn.resultText, "CLI reply body.");
          assert.equal(cliDetail.turn.replyDeliveryStatus, "delivered");

          const cliHistoryRes = await hubClient.api.v2["execution-events"].$get(
            {
              query: {
                recordKind: "turn_observation",
                turnId: cliTurnId,
                limit: "50",
              },
            },
            { headers: readHeaders },
          );
          assert.equal(cliHistoryRes.status, 200);
          const cliHistory = hubExecutionEventsPageResponseSchema.parse(
            await cliHistoryRes.json(),
          );
          assert.ok(cliHistory.items.length >= 2);
          assert.equal(cliHistory.items[0]?.payload.status, "running");
          assert.equal(
            cliHistory.items[0]?.payload.daemonVersion,
            STAR_PKG_VERSION,
          );
          assert.equal(cliHistory.items.at(-1)?.payload.status, "completed");
          assert.equal(
            cliHistory.items.at(-1)?.payload.replyDeliveryStatus,
            "delivered",
          );
          // No duplicate factIds after receipt-loss retry.
          assert.equal(
            new Set(cliHistory.items.map((i) => i.factId)).size,
            cliHistory.items.length,
          );

          const cliFacts = hub.capturedFacts.filter(
            (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
              f.factType === "turn_observation" &&
              f.subject.turnId === cliTurnId,
          );
          const sdkFacts = hub.capturedFacts.filter(
            (f): f is Extract<ArchiveFact, { factType: "turn_observation" }> =>
              f.factType === "turn_observation" &&
              f.subject.turnId === sdkTurnId,
          );
          assert.ok(cliFacts.length >= 2 && sdkFacts.length >= 2);
          const cliTerminal = cliFacts.find(
            (f) => f.payload.status === "completed",
          )!;
          const sdkTerminal = sdkFacts.find(
            (f) => f.payload.status === "completed",
          )!;
          assert.equal(
            cliTerminal.payload.promptBlobHash,
            sha256Hex("cli-ok-prompt"),
          );
          assert.equal(
            cliTerminal.payload.resultBlobHash,
            sha256Hex("CLI reply body."),
          );
          assert.equal(
            sdkTerminal.payload.promptBlobHash,
            sha256Hex("sdk-ok-prompt"),
          );
          assert.equal(
            sdkTerminal.payload.resultBlobHash,
            sha256Hex("SDK reply body."),
          );
          assert.deepStrictEqual(
            Object.keys(cliTerminal.payload).toSorted(),
            Object.keys(sdkTerminal.payload).toSorted(),
          );

          // Startup failure and execution failure are both archived and queryable.
          for (const failedTurnId of [
            startupFail.turn.turnId,
            execFail.turn.turnId,
          ]) {
            const failHistRes = await hubClient.api.v2["execution-events"].$get(
              {
                query: {
                  recordKind: "turn_observation",
                  turnId: failedTurnId,
                  limit: "50",
                },
              },
              { headers: readHeaders },
            );
            assert.equal(failHistRes.status, 200);
            const failHist = hubExecutionEventsPageResponseSchema.parse(
              await failHistRes.json(),
            );
            assert.equal(failHist.items[0]?.payload.status, "running");
            assert.equal(failHist.items.at(-1)?.payload.status, "failed");
            assert.equal(
              failHist.items.at(-1)?.payload.replyDeliveryStatus,
              "no_reply_body",
            );
            assert.equal(
              failHist.items.at(-1)?.payload.daemonVersion,
              STAR_PKG_VERSION,
            );
          }

          // Unknown turn recovery probe appends exactly one new turn_observation fact.
          const unitDir = mkdtempSync(path.join(tmpdir(), "star-th-reverify-"));
          t.after(() => rmSync(unitDir, { recursive: true, force: true }));
          const recStorage = new StarStorage({
            dbPath: path.join(unitDir, "star.db"),
            stateDir: unitDir,
            nodeId: "node-rec-16",
            daemonVersion: STAR_PKG_VERSION,
          });
          try {
            const recAccepted = recStorage.acceptInvoke({
              requestHash: sha256Hex("rec-16"),
              requestedTarget: { harness: "mcode", model: "acme/review-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: unitDir,
                effectiveCwd: unitDir,
                repoRoot: unitDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "reverify-me",
              archiveMode: "hub",
              archiveHubUrl: hub.hubUrl,
            });
            assert.equal(recAccepted.kind, "accepted");
            recStorage.markTurnDispatchUncertain({
              turnId: recAccepted.turn.turnId,
              unknownReason: "daemon_restarted",
              unknownDetail: "Simulated crash",
            });
            const beforeReverify = recStorage.readPendingOutboxBatch({
              targetHubUrl: hub.hubUrl,
              maxItems: 200,
            })!;
            const beforeTurnObsCount = beforeReverify.request.facts.filter(
              (f) => f.factType === "turn_observation",
            ).length;

            const firstProbe = recStorage.reverifyTurn(
              recAccepted.turn.turnId,
              {
                status: "completed",
                resultText: "recovered reply",
                observedTarget: { nativeSessionId: "nat_rec_16" },
                nativeContextRecoverable: true,
              },
            );
            assert.equal(firstProbe?.changed, true);

            const secondProbe = recStorage.reverifyTurn(
              recAccepted.turn.turnId,
              {
                status: "completed",
                resultText: "recovered reply",
                observedTarget: { nativeSessionId: "nat_rec_16" },
                nativeContextRecoverable: true,
              },
            );
            assert.equal(secondProbe?.changed, false);

            const afterReverify = recStorage.readPendingOutboxBatch({
              targetHubUrl: hub.hubUrl,
              maxItems: 200,
            })!;
            const afterTurnObsCount = afterReverify.request.facts.filter(
              (f) => f.factType === "turn_observation",
            ).length;
            assert.equal(afterTurnObsCount, beforeTurnObsCount + 1);
          } finally {
            recStorage.close();
          }
        },
      );
    },
  );
});
