import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "@boringparts/star/client";
import { LOCAL_IPC_PROTOCOL_VERSION } from "@star/protocol";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

void describe("Local transcript, entry, attachment, and ledger routes", () => {
  void it(
    "validates turn ownership, child tool relations, external-ref 422 metadata, attachment headers, and linked ledger quota snapshots",
    { timeout: 60_000 },
    async (t) => {
      const externalHits: string[] = [];
      const trapServer = http.createServer((req, res) => {
        externalHits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end("SHOULD_NEVER_BE_FETCHED");
      });
      await new Promise<void>((resolve, reject) => {
        trapServer.once("error", reject);
        trapServer.listen(0, "127.0.0.1", () => resolve());
      });
      t.after(async () => {
        await new Promise<void>((resolve) => {
          trapServer.close(() => resolve());
          trapServer.closeAllConnections();
        });
      });
      const trapAddr = trapServer.address();
      assert.ok(trapAddr !== null && typeof trapAddr !== "string");
      const externalTrapUrl = `http://127.0.0.1:${String(trapAddr.port)}/never-fetch.png`;

      await withIsolatedTestEnv(t, { installAgy: true }, async (envCtx) => {
        const inlineBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
        envCtx.writeFakeConfig({
          harnessVersion: "1.5.30",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "5h",
              remainingPercent: 80,
            },
          ],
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
              matchPrompt: "tx-turn-1",
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_parent_1",
                  title: "run_code",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { cmd: "inspect" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_child_1",
                  parentToolCallId: "tc_parent_1",
                  title: "read_file",
                  kind: "read",
                  status: "completed",
                  rawOutput: { body: "child-ok" },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_parent_1",
                  status: "completed",
                  rawOutput: { done: true },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_inline_1",
                  content: {
                    type: "resource",
                    resource: {
                      uri: "file:///inline-shot.png",
                      mimeType: "image/png",
                      blob: inlineBytes.toString("base64"),
                    },
                  },
                },
              ],
              usage: {
                inputTokens: 12,
                outputTokens: 6,
              },
              resultText: "Turn 1 complete",
            },
            {
              matchPrompt: "tx-turn-2",
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_turn2_only",
                  title: "list_dir",
                  kind: "read",
                  status: "completed",
                  rawOutput: { files: ["README.md"] },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_ext_2",
                  content: {
                    type: "resource_link",
                    uri: externalTrapUrl,
                    mimeType: "image/png",
                    name: "remote-diagram.png",
                  },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "gap_turn_2",
                  _meta: {
                    transcriptGap: true,
                    gapSummary: "Turn 2 stream gap",
                  },
                  content: { type: "text", text: "" },
                },
              ],
              resultText: "Turn 2 complete",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();

        // Refresh quota once so usage ledger associates a quotaSnapshotId.
        const quotaRes = await client.v1.quota.$get({
          query: { refresh: "true" },
        });
        assert.equal(quotaRes.status, 200);

        // Create an empty session S_empty and verify valid empty transcript & ledger.
        const sEmptyRes = await client.v1.sessions.$post({
          json: {
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          },
        });
        assert.equal(sEmptyRes.status, 201);
        const sEmptyId = (await sEmptyRes.json()).session.sessionId;

        const emptyTxRes = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: sEmptyId },
          query: {},
        });
        assert.equal(emptyTxRes.status, 200);
        const emptyTx = await emptyTxRes.json();
        assert.deepStrictEqual(emptyTx, {
          sessionId: sEmptyId,
          items: [],
        });
        assert.equal("toolCalls" in emptyTx, false);
        assert.equal("uniqueBlobCount" in emptyTx, false);
        assert.equal("totalBlobBytes" in emptyTx, false);

        const emptyLedgerRes = await client.v1.sessions[
          ":sessionId"
        ].ledger.$get({
          param: { sessionId: sEmptyId },
          query: {},
        });
        assert.equal(emptyLedgerRes.status, 200);
        const emptyLedger = await emptyLedgerRes.json();
        assert.deepStrictEqual(emptyLedger.items, []);

        // Create two-turn Session A and another Session B.
        const inv1Res = await client.v1.sessions.invoke.$post({
          json: {
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "tx-turn-1",
          },
        });
        assert.equal(inv1Res.status, 201);
        const inv1 = await inv1Res.json();
        const s1Id = inv1.session.sessionId;
        const t1Id = inv1.turn.turnId;
        await client.v1.turns.wait.$post({
          json: { targets: [t1Id], mode: "all", timeoutMs: 5000 },
        });

        const send2Res = await client.v1.sessions[":sessionId"].turns.$post({
          param: { sessionId: s1Id },
          json: { prompt: "tx-turn-2" },
        });
        assert.equal(send2Res.status, 201);
        const t2Id = (await send2Res.json()).turn.turnId;
        await client.v1.turns.wait.$post({
          json: { targets: [t2Id], mode: "all", timeoutMs: 5000 },
        });

        // Missing turnId or turnId belonging to another session must fail cleanly, never return 200 [].
        const missingTurnTx = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: s1Id },
          query: { turnId: "trn_missing_404" },
        });
        assert.equal(missingTurnTx.status, 404);

        const invOtherRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "tx-turn-1",
          },
        });
        assert.equal(invOtherRes.status, 201);
        const invOther = await invOtherRes.json();
        const otherSessionId = invOther.session.sessionId;
        const otherTurnId = invOther.turn.turnId;
        await client.v1.turns.wait.$post({
          json: { targets: [otherTurnId], mode: "all", timeoutMs: 5000 },
        });

        const mismatchTurnTx = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: s1Id },
          query: { turnId: otherTurnId },
        });
        assert.equal(mismatchTurnTx.status, 409);

        // Turn-filtered transcript includes only Turn 1 items without bundled toolCalls/blob totals; tools endpoint returns Turn 1 toolCalls.
        const t1TxRes = await client.v1.sessions[":sessionId"].transcript.$get({
          param: { sessionId: s1Id },
          query: { turnId: t1Id },
        });
        assert.equal(t1TxRes.status, 200);
        const t1Tx = (await t1TxRes.json()) as {
          readonly sessionId: string;
          readonly turnId?: string;
          readonly items: readonly {
            readonly entryId: string;
            readonly turnId?: string;
            readonly kind: string;
            readonly byteLength: number;
            readonly attachment?: {
              readonly attachmentId: string;
              readonly delivery: string;
            };
          }[];
        };
        assert.equal("toolCalls" in t1Tx, false);
        assert.equal("turns" in t1Tx, false);
        assert.equal(t1Tx.turnId, t1Id);
        assert.ok(t1Tx.items.length > 0);
        assert.equal(
          t1Tx.items.every((item) => item.turnId === t1Id),
          true,
        );
        const t1ToolsRes = await client.v1.turns[":turnId"].tools.$get({
          param: { turnId: t1Id },
          query: {},
        });
        assert.equal(t1ToolsRes.status, 200);
        const t1Tools = await t1ToolsRes.json();
        assert.equal(
          t1Tools.items.every((tc) => tc.turnId === t1Id),
          true,
        );
        const parentTc = t1Tools.items.find(
          (tc) => tc.toolCallId === "tc_parent_1",
        );
        assert.deepStrictEqual(parentTc?.childToolCallIds, ["tc_child_1"]);

        const fullTxRes = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: s1Id },
          query: {},
        });
        assert.equal(fullTxRes.status, 200);
        const fullTx = await fullTxRes.json();
        assert.ok(t1Tx.items.length < fullTx.items.length);

        // Milestone sequence must never resolve as an entryId.
        const seqOneRes = await client.v1["transcript-entries"][
          ":entryId"
        ].$get({
          param: { entryId: "1" },
        });
        assert.equal(seqOneRes.status, 404);

        // Entry with mismatched sessionId query rejects with 409.
        const firstEntryId = t1Tx.items[0]!.entryId;
        const mismatchEntryRes = await client.v1["transcript-entries"][
          ":entryId"
        ].$get(
          { param: { entryId: firstEntryId } },
          { headers: { "x-star-session-id": sEmptyId } },
        );
        assert.equal(mismatchEntryRes.status, 409);

        // External attachment returns 422 with full reference metadata and reason, without fetching remote URL.
        const extItem = fullTx.items.find(
          (i) => i.attachment?.delivery === "external_reference",
        );
        assert.ok(extItem?.attachment !== undefined);
        const extAttRes = await client.v1.attachments[":attachmentId"].$get({
          param: { attachmentId: extItem.attachment.attachmentId },
        });
        assert.equal(extAttRes.status, 422);
        const extBody = (await extAttRes.json()) as {
          readonly code: string;
          readonly reason?: string;
          readonly attachment?: {
            readonly attachmentId: string;
            readonly delivery: string;
            readonly externalUri?: string;
            readonly originalName?: string;
            readonly mediaType?: string;
          };
        };
        assert.equal(extBody.code, "EXTERNAL_REFERENCE_ONLY");
        assert.ok(extBody.reason !== undefined && extBody.reason.length > 0);
        assert.equal(
          extBody.attachment?.attachmentId,
          extItem.attachment.attachmentId,
        );
        assert.equal(extBody.attachment?.externalUri, externalTrapUrl);
        assert.equal(extBody.attachment?.originalName, "remote-diagram.png");
        assert.deepStrictEqual(externalHits, []);

        // Inline attachment returns exact bytes + Content-Length + X-Content-Sha256 + X-Star-Session-Id.
        const inlineItem = fullTx.items.find(
          (i) => i.attachment?.delivery === "inline_bytes",
        );
        assert.ok(inlineItem?.attachment !== undefined);
        const inlineAttRes = await client.v1.attachments[":attachmentId"].$get({
          param: { attachmentId: inlineItem.attachment.attachmentId },
        });
        assert.equal(inlineAttRes.status, 200);
        assert.equal(
          inlineAttRes.headers.get("content-length"),
          String(inlineBytes.byteLength),
        );
        assert.equal(
          inlineAttRes.headers.get("x-content-sha256"),
          sha256Hex(inlineBytes),
        );
        assert.equal(inlineAttRes.headers.get("x-star-session-id"), s1Id);
        const gotBytes = new Uint8Array(await inlineAttRes.arrayBuffer());
        assert.equal(sha256Hex(gotBytes), sha256Hex(inlineBytes));

        // Ledger preserves turnId, omits unreported cost/totalTokens, and includes linked quotaSnapshots.
        const ledgerRes = await client.v1.sessions[":sessionId"].ledger.$get({
          param: { sessionId: s1Id },
          query: {},
        });
        assert.equal(ledgerRes.status, 200);
        const ledger = (await ledgerRes.json()) as {
          readonly sessionId: string;
          readonly items: readonly {
            readonly turnId: string;
            readonly tokens?: {
              readonly inputTokens?: number;
              readonly outputTokens?: number;
              readonly totalTokens?: number;
            };
            readonly cost?: unknown;
            readonly quotaSnapshotId?: string;
          }[];
          readonly quotaSnapshots?: readonly {
            readonly snapshotId: string;
          }[];
        };
        assert.equal(ledger.items.length, 1);
        assert.equal(ledger.items[0]?.turnId, t1Id);
        assert.equal(ledger.items[0]?.tokens?.inputTokens, 12);
        assert.equal(ledger.items[0]?.tokens?.totalTokens, undefined);
        assert.equal(ledger.items[0]?.cost, undefined);
        assert.ok(ledger.items[0]?.quotaSnapshotId !== undefined);
        assert.ok(
          ledger.quotaSnapshots?.some(
            (q) => q.snapshotId === ledger.items[0]?.quotaSnapshotId,
          ),
        );

        // Close all sessions and verify closed local-only sessions remain queryable.
        for (const sid of [sEmptyId, s1Id, otherSessionId]) {
          const closeRes = await client.v1.sessions[":sessionId"].close.$post({
            param: { sessionId: sid },
            json: {},
          });
          assert.equal(closeRes.status, 200);
        }

        const closedTxRes = await client.v1.sessions[
          ":sessionId"
        ].transcript.$get({
          param: { sessionId: s1Id },
          query: { turnId: t1Id },
        });
        assert.equal(closedTxRes.status, 200);
        assert.equal(
          (await closedTxRes.json()).items.length,
          t1Tx.items.length,
        );

        const closedLedgerRes = await client.v1.sessions[
          ":sessionId"
        ].ledger.$get({
          param: { sessionId: s1Id },
          query: {},
        });
        assert.equal(closedLedgerRes.status, 200);
        assert.equal((await closedLedgerRes.json()).items.length, 1);
      });
    },
  );

  void it(
    "enforces STAR_MANAGED and identifier validation, queries transcript/entry/attachment/ledger via @boringparts/star/client, and cleans up aborted or corrupt transfers",
    { timeout: 60_000 },
    async (t) => {
      // 1. STAR_MANAGED blocks every new SDK method with zero filesystem or IPC side effects.
      const untouchedRoot = mkdtempSync(
        path.join(tmpdir(), "star-tx-managed-"),
      );
      const untouchedSockDir = mkdtempSync(path.join(tmpdir(), "stm-"));
      t.after(() => {
        rmSync(untouchedRoot, { recursive: true, force: true });
        rmSync(untouchedSockDir, { recursive: true, force: true });
      });

      const untouchedStateDir = path.join(untouchedRoot, "state");
      const untouchedSocket = path.join(untouchedSockDir, "u.sock");
      const untouchedOutFile = path.join(untouchedRoot, "never-created.bin");

      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const sdkManagedLater = createStarClient({
          stateDir: untouchedStateDir,
          socketPath: untouchedSocket,
          cwd: untouchedRoot,
        });
        process.env.STAR_MANAGED = "1";

        for (const call of [
          () => sdkManagedLater.listTranscript({ sessionId: "ses_1" }),
          () => sdkManagedLater.listTranscript({ id: "trn_1" }),
          () => sdkManagedLater.getTranscriptEntry({ entryId: "ent_1" }),
          () =>
            sdkManagedLater.getAttachment({
              attachmentId: "att_1",
              outputPath: untouchedOutFile,
            }),
          () => sdkManagedLater.listLedger({ sessionId: "ses_1" }),
        ]) {
          await assert.rejects(
            call,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "managed_forbidden" &&
              err.code === "MANAGED_RECURSION_FORBIDDEN",
          );
        }
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedSocket), false);
      assert.equal(existsSync(untouchedOutFile), false);

      // 2. Dot-segment IDs fail before daemon connection.
      const sdkNoDaemon = createStarClient({
        env: {
          ...process.env,
          STAR_MANAGED: undefined,
          STAR_NODE_NAME: undefined,
        },
        stateDir: untouchedStateDir,
        socketPath: untouchedSocket,
        cwd: untouchedRoot,
      });
      for (const badId of [".", ".."]) {
        for (const call of [
          () => sdkNoDaemon.listTranscript({ sessionId: badId }),
          () => sdkNoDaemon.listTranscript({ id: badId }),
          () => sdkNoDaemon.getTranscriptEntry({ entryId: badId }),
          () => sdkNoDaemon.getAttachment({ attachmentId: badId }),
          () => sdkNoDaemon.listLedger({ sessionId: badId }),
        ]) {
          await assert.rejects(
            call,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
        }
      }
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      // 3. Mock IPC error / abort / corruption checks for getAttachment & query methods.
      const mockDir = mkdtempSync(path.join(tmpdir(), "star-tx-mock-"));
      const mockSockDir = mkdtempSync(path.join(tmpdir(), "smk-"));
      const mockSocket = path.join(mockSockDir, "m.sock");
      const mockStateDir = path.join(mockDir, "state");
      const mockStateHash = resolveStarPaths(
        { STAR_STATE_DIR: mockStateDir, STAR_SOCKET_PATH: mockSocket },
        mockDir,
      ).stateDirRealpathHash;
      let attMode:
        | "bad_hash"
        | "truncated"
        | "slow_abort"
        | "large_2mb_stream"
        | "bad_json_tx" = "bad_hash";
      const largeStreamEvents: {
        bytesSent: number;
        closedEarly: boolean;
        readonly closePromises: Promise<void>[];
      } = {
        bytesSent: 0,
        closedEarly: false,
        closePromises: [],
      };

      const mockServer = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://star.local").pathname;
        if (reqPath === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "mock-node",
              daemonInstanceId: "dmn_mock_node",
              stateDirRealpathHash: mockStateHash,
            }),
          );
          return;
        }
        if (reqPath === "/v1/attachments/att_mock") {
          if (attMode === "bad_hash") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": "5",
              "x-content-sha256": "0".repeat(64),
            });
            res.end("hello");
            return;
          }
          if (attMode === "truncated") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": "100",
            });
            res.write("short");
            res.destroy();
            return;
          }
          if (attMode === "slow_abort") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
            });
            res.write("part1-");
            const timer = setTimeout(() => {
              if (!res.destroyed) {
                res.end("part2");
              }
            }, 4000);
            res.on("close", () => clearTimeout(timer));
            return;
          }
          if (attMode === "large_2mb_stream") {
            const totalTargetBytes = 2 * 1024 * 1024;
            const chunk = Buffer.alloc(64 * 1024, 0x5a);
            let sent = 0;
            let finishedNormally = false;
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(totalTargetBytes),
            });
            res.write(chunk);
            sent += chunk.byteLength;
            largeStreamEvents.bytesSent = sent;
            const timer = setInterval(() => {
              if (res.destroyed || res.writableEnded) {
                clearInterval(timer);
                return;
              }
              const nextSize = Math.min(
                chunk.byteLength,
                totalTargetBytes - sent,
              );
              if (nextSize > 0) {
                res.write(chunk.subarray(0, nextSize));
                sent += nextSize;
                largeStreamEvents.bytesSent = sent;
              }
              if (sent >= totalTargetBytes) {
                finishedNormally = true;
                clearInterval(timer);
                res.end();
              }
            }, 40);
            largeStreamEvents.closePromises.push(
              new Promise<void>((resolve) => {
                res.on("close", () => {
                  clearInterval(timer);
                  largeStreamEvents.closedEarly = !finishedNormally;
                  resolve();
                });
              }),
            );
            return;
          }
        }
        if (reqPath === "/v1/sessions/ses_mock/transcript") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ badSchema: true }));
          return;
        }
        if (reqPath === "/v1/sessions/ses_cost/ledger") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sessionId: "ses_cost",
              items: [
                {
                  ledgerId: "ldg_cost_1",
                  nodeId: "mock-node",
                  sessionId: "ses_cost",
                  turnId: "trn_cost_1",
                  harness: "opencode",
                  provider: "minimax",
                  model: "minimax/m2",
                  observedAt: "2026-12-14T00:00:00.000Z",
                  tokens: { inputTokens: 30 },
                  usageIncomplete: true,
                  cost: {
                    rawAmount: 0.0125,
                    currency: "USD",
                    source: "harness_reported_actual",
                  },
                  quotaSnapshotId: "qta_cost_1",
                  nativeUsage: { rawStepCost: 0.0125 },
                },
              ],
              quotaSnapshots: [
                {
                  snapshotId: "qta_cost_1",
                  nodeId: "mock-node",
                  harness: "opencode",
                  observedAt: "2026-12-14T00:00:00.000Z",
                  windows: [
                    {
                      scope: "provider",
                      provider: "minimax",
                      windowKey: "5h",
                      remainingPercent: 88,
                    },
                  ],
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "NOT_FOUND", message: "missing" }));
      });
      await new Promise<void>((resolve, reject) => {
        mockServer.once("error", reject);
        mockServer.listen(mockSocket, () => resolve());
      });
      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            mockServer.close(() => resolve());
            mockServer.closeAllConnections();
          });
        } finally {
          rmSync(mockDir, { recursive: true, force: true });
          rmSync(mockSockDir, { recursive: true, force: true });
        }
      });

      const mockSdk = createStarClient({
        env: {
          ...process.env,
          STAR_MANAGED: undefined,
          STAR_NODE_NAME: undefined,
        },
        stateDir: mockStateDir,
        socketPath: mockSocket,
        cwd: mockDir,
      });

      const existingTarget = path.join(mockDir, "keep.bin");
      writeFileSync(existingTarget, "KEEP_EXISTING", "utf8");

      attMode = "bad_hash";
      await assert.rejects(
        () =>
          mockSdk.getAttachment({
            attachmentId: "att_mock",
            outputPath: existingTarget,
          }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "invalid_response",
      );
      assert.equal(readFileSync(existingTarget, "utf8"), "KEEP_EXISTING");

      attMode = "truncated";
      await assert.rejects(
        () =>
          mockSdk.getAttachment({
            attachmentId: "att_mock",
            outputPath: existingTarget,
          }),
        (err: unknown) =>
          isStarClientError(err) &&
          (err.category === "invalid_response" ||
            err.category === "transport_failed"),
      );
      assert.equal(readFileSync(existingTarget, "utf8"), "KEEP_EXISTING");

      attMode = "slow_abort";
      const abortController = new AbortController();
      setTimeout(() => abortController.abort("cancel-download"), 35);
      const abortedOut = path.join(mockDir, "aborted-download.bin");
      await assert.rejects(
        () =>
          mockSdk.getAttachment(
            { attachmentId: "att_mock", outputPath: abortedOut },
            { signal: abortController.signal },
          ),
        (err: unknown) => isStarClientError(err) && err.category === "aborted",
      );
      assert.equal(existsSync(abortedOut), false);
      assert.equal(
        readdirSync(mockDir).some((n) => n.includes(".tmp-")),
        false,
      );

      attMode = "bad_json_tx";
      await assert.rejects(
        () => mockSdk.listTranscript({ sessionId: "ses_mock" }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "invalid_response",
      );

      const conflictDir = path.join(mockDir, "dir-conflict");
      mkdirSync(conflictDir);
      await assert.rejects(
        () =>
          mockSdk.getAttachment({
            attachmentId: "att_mock",
            outputPath: conflictDir,
          }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "invalid_argument",
      );

      // Large 2 MiB streaming attachment into unwritable parent dir (0o555 & ENAMETOOLONG) cancels response.body
      // and closes the underlying Unix socket promptly without leaking handles.
      attMode = "large_2mb_stream";
      largeStreamEvents.closedEarly = false;
      largeStreamEvents.closePromises.length = 0;
      const longFilenameOut = path.join(mockDir, `${"z".repeat(240)}.bin`);
      await assert.rejects(
        () =>
          mockSdk.getAttachment({
            attachmentId: "att_mock",
            outputPath: longFilenameOut,
          }),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_argument" &&
          err.code === "WRITE_FAILED",
      );
      await Promise.race([
        Promise.all(largeStreamEvents.closePromises),
        new Promise<never>((_, reject) =>
          setTimeout(
            () =>
              reject(
                new Error(
                  "Timed out waiting for server Unix socket close after open() WRITE_FAILED",
                ),
              ),
            1000,
          ),
        ),
      ]);
      assert.equal(largeStreamEvents.closedEarly, true);

      // Read-only (0o555) parent directory regression over real Unix socket IPC (drops to nobody when root).
      chmodSync(mockDir, 0o755);
      chmodSync(mockSockDir, 0o755);
      chmodSync(mockSocket, 0o666);
      const roParentDir = path.join(mockDir, "ro-parent");
      mkdirSync(roParentDir);
      chmodSync(roParentDir, 0o555);
      try {
        largeStreamEvents.closedEarly = false;
        largeStreamEvents.closePromises.length = 0;
        const roTargetFile = path.join(roParentDir, "large-2mb.bin");
        if (typeof process.getuid === "function" && process.getuid() === 0) {
          const clientEntryUrl = new URL(
            "../../src/client/index.ts",
            import.meta.url,
          ).href;
          const childScript = `
            import assert from "node:assert/strict";
            const { createStarClient, isStarClientError } = await import(${JSON.stringify(clientEntryUrl)});
            const sdk = createStarClient({
              env: {
                ...process.env,
                STAR_MANAGED: undefined,
                STAR_NODE_NAME: undefined,
              },
              stateDir: ${JSON.stringify(mockStateDir)},
              socketPath: ${JSON.stringify(mockSocket)},
              cwd: ${JSON.stringify(mockDir)},
            });
            let caught;
            try {
              await sdk.getAttachment({
                attachmentId: "att_mock",
                outputPath: ${JSON.stringify(roTargetFile)},
              });
            } catch (err) {
              caught = err;
            }
            assert.equal(isStarClientError(caught), true);
            assert.equal(caught.code, "WRITE_FAILED");
          `;
          const sub = await new Promise<{
            readonly status: number | null;
            readonly stdout: string;
            readonly stderr: string;
          }>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              ["--conditions=source", "--input-type=module", "-e", childScript],
              {
                cwd: path.dirname(fileURLToPath(import.meta.url)),
                uid: 65534,
                gid: 65534,
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
              stdout += chunk;
            });
            child.stderr.on("data", (chunk: string) => {
              stderr += chunk;
            });
            const killTimer = setTimeout(() => {
              child.kill("SIGKILL");
              reject(
                new Error("Timed out waiting for 0o555 child process exit"),
              );
            }, 3000);
            child.once("error", (err) => {
              clearTimeout(killTimer);
              reject(err);
            });
            child.once("exit", (code) => {
              clearTimeout(killTimer);
              resolve({ status: code, stdout, stderr });
            });
          });
          assert.equal(
            sub.status,
            0,
            `Unprivileged 0o555 2MiB attachment check failed:\n${sub.stderr}\n${sub.stdout}`,
          );
        } else {
          await assert.rejects(
            () =>
              mockSdk.getAttachment({
                attachmentId: "att_mock",
                outputPath: roTargetFile,
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "WRITE_FAILED",
          );
        }
        await Promise.race([
          Promise.all(largeStreamEvents.closePromises),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    "Timed out waiting for server Unix socket close after 0o555 WRITE_FAILED",
                  ),
                ),
              1000,
            ),
          ),
        ]);
        assert.equal(largeStreamEvents.closedEarly, true);
      } finally {
        chmodSync(roParentDir, 0o755);
      }

      // Verify ledger cost + sparse token preservation across SDK & CLI (`--output text` & JSON).
      const mockEnv = {
        ...process.env,
        STAR_MANAGED: undefined,
        STAR_NODE_NAME: undefined,
        STAR_STATE_DIR: mockStateDir,
        STAR_SOCKET_PATH: mockSocket,
      };
      const costLedgerSdk = await mockSdk.listLedger({
        sessionId: "ses_cost",
      });
      assert.equal(costLedgerSdk.items[0]?.cost?.rawAmount, 0.0125);
      assert.equal(costLedgerSdk.items[0]?.cost?.currency, "USD");
      assert.equal(costLedgerSdk.items[0]?.tokens?.outputTokens, undefined);
      assert.equal(costLedgerSdk.quotaSnapshots[0]?.snapshotId, "qta_cost_1");

      const costLedgerText = await runSourceCliCommand({
        args: ["ledger", "ses_cost", "--output", "text"],
        cwd: mockDir,
        env: mockEnv,
      });
      assert.equal(costLedgerText.exitCode, 0, costLedgerText.stderr);
      assert.ok(costLedgerText.stdout.includes("0.0125 USD"));
      assert.ok(costLedgerText.stdout.includes("out=unknown"));
      assert.ok(costLedgerText.stdout.includes("QuotaSnapshot qta_cost_1"));
    },
  );

  void it(
    "exposes star transcript, entry, attachment, and ledger CLI commands with JSON/text parity, --help hygiene, usage exit=2, and STAR_MANAGED blocking",
    { timeout: 120_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installAgy: true }, async (envCtx) => {
        const cliHelpCheck = async (cmd: string) => {
          const helpRes = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(helpRes.exitCode, 0, helpRes.stderr);
          for (const internalTerm of [
            "sqlite",
            "hono",
            "ipc",
            "outbox",
            "config.json",
            "defaulthuburl",
            "local node service",
          ]) {
            assert.equal(
              helpRes.stdout.toLowerCase().includes(internalTerm),
              false,
              `Help for '${cmd}' must not leak internal term '${internalTerm}':\n${helpRes.stdout}`,
            );
          }
        };

        for (const cmd of ["transcript", "entry", "attachment", "ledger"]) {
          await cliHelpCheck(cmd);
        }

        // Usage error checks (missing required args/flags or dot-segment IDs exit with 2 before touching daemon).
        for (const badArgs of [
          ["transcript"],
          ["transcript", "."],
          ["transcript", ".."],
          ["entry", "."],
          ["attachment", "att_1"],
          ["attachment", "att_1", "--out", ""],
          ["ledger", ".."],
        ]) {
          const badRes = await runSourceCliCommand({
            args: badArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            badRes.exitCode,
            2,
            `Expected exit=2 for ${badArgs.join(" ")}, got ${String(badRes.exitCode)}: ${badRes.stderr}`,
          );
        }

        // STAR_MANAGED=1 rejects all 4 CLI commands with zero side effects.
        const managedOut = path.join(envCtx.rootDir, "managed-att.bin");
        for (const args of [
          ["transcript", "ses_1"],
          ["entry", "ent_1"],
          ["attachment", "att_1", "--out", managedOut],
          ["ledger", "ses_1"],
        ]) {
          const managedRes = await runSourceCliCommand({
            args,
            cwd: envCtx.repoDir,
            env: { ...envCtx.env, STAR_MANAGED: "1" },
          });
          assert.equal(managedRes.exitCode, 1);
          assert.equal(managedRes.stdout, "");
          assert.equal(
            JSON.parse(managedRes.stderr).data.code,
            "MANAGED_RECURSION_FORBIDDEN",
          );
        }
        assert.equal(existsSync(managedOut), false);

        // Install both fake mcode (ACP) and fake codex binaries for full matrix.
        const largeText = "Z".repeat(12_288);
        const binaryAttachmentBytes = Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe, 0xff, 0x42,
        ]);
        const trapHits: string[] = [];
        const extTrapServer = http.createServer((req, res) => {
          trapHits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
          res.writeHead(200);
          res.end("NOPE");
        });
        await new Promise<void>((resolve, reject) => {
          extTrapServer.once("error", reject);
          extTrapServer.listen(0, "127.0.0.1", () => resolve());
        });
        t.after(async () => {
          await new Promise<void>((resolve) => {
            extTrapServer.close(() => resolve());
            extTrapServer.closeAllConnections();
          });
        });
        const extAddr = extTrapServer.address();
        assert.ok(extAddr !== null && typeof extAddr !== "string");
        const externalUri = `http://127.0.0.1:${String(extAddr.port)}/remote-only.bin`;

        envCtx.writeFakeConfig({
          harnessVersion: "1.5.30",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "5h",
              remainingPercent: 64,
            },
          ],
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
              matchPrompt: "acp-turn-1",
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "agent_thought_chunk",
                  messageId: "thought_acp_1",
                  content: { type: "text", text: "ACP thought fragment" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_acp_p1",
                  title: "run_code",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { cmd: "step1" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_acp_c1",
                  parentToolCallId: "tc_acp_p1",
                  title: "read_file",
                  kind: "read",
                  status: "completed",
                  omittedBytes: 64,
                  rawOutput: { snippet: "truncated-child" },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_acp_p1",
                  status: "completed",
                  rawOutput: { ok: true },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_bin_1",
                  content: {
                    type: "resource",
                    resource: {
                      uri: "file:///patch-diagram.png",
                      mimeType: "image/png",
                      blob: binaryAttachmentBytes.toString("base64"),
                    },
                  },
                },
                {
                  sessionUpdate: "vendor.telemetry_v9",
                  id: "tel_1",
                  customVendorFlag: "v9-alpha",
                  nestedVendorMap: { level: 2 },
                  vendorRawCode: 404,
                },
              ],
              usage: {
                inputTokens: 21,
                outputTokens: 9,
              },
              resultText: "ACP turn 1 done",
            },
            {
              matchPrompt: "acp-turn-2",
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_acp_p2",
                  title: "list_dir",
                  kind: "read",
                  status: "completed",
                  rawOutput: { entries: ["README.md"] },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_large_2",
                  content: { type: "text", text: largeText },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_ext_2",
                  content: {
                    type: "resource_link",
                    uri: externalUri,
                    mimeType: "application/octet-stream",
                    name: "external-bundle.bin",
                  },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "gap_2",
                  _meta: {
                    transcriptGap: true,
                    gapSummary: "Simulated gap in turn 2",
                  },
                  content: { type: "text", text: "" },
                },
              ],
              usage: {
                inputTokens: 30,
                outputTokens: 15,
                totalTokens: 45,
                cost: {
                  rawAmount: 0.0125,
                  currency: "USD",
                  source: "harness_reported_actual",
                },
              },
              resultText: largeText,
            },
          ],
        });

        writeFileSync(
          path.join(envCtx.binDir, "codex"),
          `#!${process.execPath}
import { createInterface } from "node:readline";
let threadSeq = 0;
let turnSeq = 0;
let activeTurn = null;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("close", () => {
  process.exit(0);
});
rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "codex-cli/0.177.0 (Linux)" });
  } else if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
  } else if (msg.method === "account/rateLimits/read") {
    reply(msg.id, {
      rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: 60, resetsAt: 1735689600 },
      },
    });
  } else if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
  } else if (msg.method === "model/list") {
    reply(msg.id, {
      data: [{
        id: "m1",
        model: "mock-model",
        displayName: "Mock Model",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        defaultReasoningEffort: "low",
      }],
      nextCursor: null,
    });
  } else if (msg.method === "thread/start") {
    threadSeq += 1;
    const tid = "thr_codex_" + String(process.pid) + "_" + String(threadSeq);
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  } else if (msg.method === "turn/start") {
    turnSeq += 1;
    const tid = msg.params.threadId;
    const turnId = "trn_codex_" + String(turnSeq);
    const promptText = Array.isArray(msg.params.input) ? msg.params.input.map((p) => p.text || "").join("") : "";
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
    if (promptText.includes("interrupt-thought")) {
      notify("item/reasoning/textDelta", { threadId: tid, turnId, itemId: "rs_int", delta: "Interrupted thought part" });
      notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "msg_int", delta: "Interrupted answer part" });
      notify("item/started", {
        threadId: tid,
        turnId,
        item: {
          id: "cmd_int_1",
          type: "commandExecution",
          command: "sleep 10",
          status: "inProgress",
        },
      });
      notify("item/commandExecution/outputDelta", {
        threadId: tid,
        turnId,
        itemId: "cmd_int_1",
        delta: "Partial command output before interrupt\\n",
      });
      activeTurn = { tid, turnId };
      return;
    }
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "rs_both",
        type: "reasoning",
        summary: ["Summary only reasoning"],
        content: ["Full raw thought text"],
        providerTraceTag: "codex-r1",
      },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "rs_empty",
        type: "reasoning",
        summary: [],
        content: [],
      },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "msg_done",
        type: "agentMessage",
        text: "Codex turn 1 ok",
        phase: "final_answer",
      },
    });
    notify("thread/tokenUsage/updated", {
      threadId: tid,
      turnId,
      tokenUsage: { last: { inputTokens: 100, outputTokens: 25, totalTokens: 125 } },
    });
    notify("turn/completed", {
      threadId: tid,
      turnId,
      turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
    });
  } else if (msg.method === "turn/interrupt") {
    reply(msg.id, {});
    if (activeTurn) {
      const { tid, turnId } = activeTurn;
      activeTurn = null;
      notify("turn/completed", {
        threadId: tid,
        turnId,
        turn: { id: turnId, items: [], itemsView: "summary", status: "interrupted" },
      });
    }
  } else if (msg.id !== undefined) {
    reply(msg.id, {});
  }
});
`,
          "utf8",
        );
        chmodSync(path.join(envCtx.binDir, "codex"), 0o755);

        writeFileSync(
          path.join(envCtx.binDir, "opencode"),
          `#!${process.execPath}
import http from "node:http";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
const expectedAuth = "Basic " + Buffer.from("opencode:" + (process.env.OPENCODE_PASSWORD || ""), "utf8").toString("base64");
const sseClients = new Set();
function emitSse(evt) {
  const payload = "data: " + JSON.stringify(evt) + "\\n\\n";
  for (const res of sseClients) {
    if (!res.destroyed) res.write(payload);
  }
}
function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8").trim();
      resolve(txt ? JSON.parse(txt) : {});
    });
  });
}
const ocSessionModels = new Map();
let ocSessionSeq = 0;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
    return;
  }
  if (u.pathname === "/api/event") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "oc_conn", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "builtin", features: { server: true }, state: { status: "active" } }] }));
    return;
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "opencode-go", activation: "enabled", integrationID: "opencode" },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "glm-5", modelID: "glm-5", providerID: "opencode-go", name: "GLM 5", type: "chat", enabled: true, status: "active", variants: [{ id: "high" }], cost: [{ input: 1, output: 2 }] },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: {
        go: {
          rolling: { percent: 15, limited: false, resetsAt: 1797160332778 },
        },
        budgets: [],
      },
    }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_oc_native_" + String(++ocSessionSeq);
    ocSessionModels.set(sid, body.model ?? { providerID: "opencode-go", id: "glm-5" });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: sid, model: body.model, location: body.location } }));
    return;
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = promptMatch[1];
    const model = ocSessionModels.get(sid) ?? { providerID: "opencode-go", id: "glm-5" };
    const msgId = "msg_oc_" + sid;
    const inbId = "inb_oc_" + sid;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: inbId, sessionID: sid } }));
    emitSse({ id: "e1_" + sid, type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "e2_" + sid, type: "session.inbox.delivered", data: { sessionID: sid, inboxID: inbId } });
    emitSse({
      id: "e3_" + sid,
      type: "session.step.started",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        agent: "build",
        model,
        started: Date.now(),
      },
    });
    emitSse({ id: "e4_" + sid, type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "opencode-cost-ok" } });
    emitSse({
      id: "e5_" + sid,
      type: "session.step.ended",
      data: {
        sessionID: sid,
        assistantMessageID: msgId,
        finish: "stop",
        cost: 0.045,
        tokens: { input: 20, output: 10, reasoning: 2, cache: { read: 3, write: 1 } },
      },
    });
    emitSse({ id: "e6_" + sid, type: "session.execution.succeeded", data: { sessionID: sid } });
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + addr.port }) + "\\n");
});
function shutdownServer() {
  for (const res of sseClients) {
    if (!res.destroyed) res.end();
  }
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
process.stdin.on("end", shutdownServer);
process.stdin.on("close", shutdownServer);
process.stdin.resume();
`,
          "utf8",
        );
        chmodSync(path.join(envCtx.binDir, "opencode"), 0o755);

        const sdk = createStarClient({ env: envCtx.env, cwd: envCtx.repoDir });

        // Refresh quota before running sessions.
        const daemonClient = await envCtx.getDaemonClient();
        await daemonClient.v1.quota.$get({ query: { refresh: "true" } });

        // A. Empty created session -> valid empty transcript & ledger.
        const emptyCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "agy",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyCreate.exitCode, 0, emptyCreate.stderr);
        const emptySid = JSON.parse(emptyCreate.stdout).data
          .sessionId as string;

        const emptyTxCli = await runSourceCliCommand({
          args: ["transcript", emptySid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyTxCli.exitCode, 0, emptyTxCli.stderr);
        assert.deepStrictEqual(
          JSON.parse(emptyTxCli.stdout).data,
          await sdk.listTranscript({ sessionId: emptySid }),
        );
        const emptyTxText = await runSourceCliCommand({
          args: ["transcript", emptySid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyTxText.exitCode, 0);
        assert.ok(emptyTxText.stdout.includes("no transcript entries"));

        const emptyLedgerCli = await runSourceCliCommand({
          args: ["ledger", emptySid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyLedgerCli.exitCode, 0);
        assert.deepStrictEqual(
          JSON.parse(emptyLedgerCli.stdout).data,
          await sdk.listLedger({ sessionId: emptySid }),
        );

        // B. Two-turn ACP session (`local_only`, no Hub configured).
        const acp1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "agy",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "acp-turn-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(acp1.exitCode, 0, acp1.stderr);
        const acpSid = JSON.parse(acp1.stdout).data.sessionId as string;
        const acpT1 = JSON.parse(acp1.stdout).data.turnId as string;

        const acp2 = await runSourceCliCommand({
          args: ["send", acpSid, "-p", "acp-turn-2"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(acp2.exitCode, 0, acp2.stderr);
        const acpT2 = JSON.parse(acp2.stdout).data.turnId as string;

        // Check while open AND after close!
        const checkAcpTranscriptAndArtifacts = async (phaseLabel: string) => {
          // 1. Lightweight status does not carry transcript entries or large content.
          const stCli = await runSourceCliCommand({
            args: ["status", acpSid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(stCli.exitCode, 0);
          const stJson = JSON.parse(stCli.stdout).data as Record<
            string,
            unknown
          >;
          assert.equal("transcriptEntries" in stJson, false, phaseLabel);

          // 2. Session-level transcript index stays lightweight (no contentText / inline bytes).
          const fullTxCli = await runSourceCliCommand({
            args: ["transcript", acpSid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(fullTxCli.exitCode, 0, fullTxCli.stderr);
          const fullTxData = JSON.parse(fullTxCli.stdout).data;
          assert.deepStrictEqual(
            fullTxData,
            await sdk.listTranscript({ id: acpSid }),
          );
          assert.equal(fullTxCli.stdout.includes("ZZZZZZZZZZ"), false);

          // 3. Turn-filtered transcript by positional turnId AND `--turn <turnId>` match SDK and exclude turn 2!
          const t1ByTurnPos = await runSourceCliCommand({
            args: ["transcript", acpT1],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          const t1ByFlag = await runSourceCliCommand({
            args: ["transcript", acpSid, "--turn", acpT1],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(t1ByTurnPos.exitCode, 0);
          assert.equal(t1ByFlag.exitCode, 0);
          const t1Data = JSON.parse(t1ByTurnPos.stdout).data as {
            readonly sessionId: string;
            readonly turnId?: string;
            readonly items: readonly {
              readonly entryId: string;
              readonly turnId?: string;
              readonly kind: string;
              readonly completeness: string;
              readonly attachment?: {
                readonly attachmentId: string;
                readonly delivery: string;
                readonly externalUri?: string;
              };
            }[];
          };
          assert.equal("toolCalls" in t1Data, false);
          assert.equal("turns" in t1Data, false);
          assert.deepStrictEqual(t1Data, JSON.parse(t1ByFlag.stdout).data);
          assert.deepStrictEqual(
            t1Data,
            await sdk.listTranscript({
              sessionId: acpSid,
              turnId: acpT1,
            }),
          );
          assert.equal(t1Data.turnId, acpT1);
          assert.equal(
            t1Data.items.every((i) => i.turnId === acpT1),
            true,
          );
          const t1Tools = await sdk.listToolCalls({ turnId: acpT1 });
          assert.equal(
            t1Tools.items.every((tc) => tc.turnId === acpT1),
            true,
          );
          assert.equal(
            t1Tools.items.some((tc) => tc.toolCallId === "tc_acp_p2"),
            false,
          );
          const parentTc = t1Tools.items.find(
            (tc) => tc.toolCallId === "tc_acp_p1",
          );
          const childTc = t1Tools.items.find(
            (tc) => tc.toolCallId === "tc_acp_c1",
          );
          assert.deepStrictEqual(parentTc?.childToolCallIds, ["tc_acp_c1"]);
          assert.equal(childTc?.parentToolCallId, "tc_acp_p1");

          // Mismatched session + turn rejected cleanly.
          const mismatchTurnCli = await runSourceCliCommand({
            args: ["transcript", emptySid, "--turn", acpT1],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(mismatchTurnCli.exitCode, 1);
          assert.equal(
            JSON.parse(mismatchTurnCli.stderr).data.code,
            "TURN_SESSION_MISMATCH",
          );
          const mismatchPosTurnCli = await runSourceCliCommand({
            args: ["transcript", acpT1, "--turn", acpT2],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(mismatchPosTurnCli.exitCode, 1);
          assert.equal(
            JSON.parse(mismatchPosTurnCli.stderr).data.code,
            "TARGET_MISMATCH",
          );

          // Dual-ID transcript not_found attributes missing sessionId vs missing turnId accurately.
          const missingSessionWithTurnCli = await runSourceCliCommand({
            args: ["transcript", "ses_missing_tx_404", "--turn", acpT1],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(missingSessionWithTurnCli.exitCode, 1);
          const missingSessionWithTurnErr = JSON.parse(
            missingSessionWithTurnCli.stderr,
          );
          assert.equal(missingSessionWithTurnErr.variant, "notFound");
          assert.equal(missingSessionWithTurnErr.data.id, "ses_missing_tx_404");

          const missingTurnWithSessionCli = await runSourceCliCommand({
            args: ["transcript", acpSid, "--turn", "trn_missing_tx_404"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(missingTurnWithSessionCli.exitCode, 1);
          const missingTurnWithSessionErr = JSON.parse(
            missingTurnWithSessionCli.stderr,
          );
          assert.equal(missingTurnWithSessionErr.variant, "notFound");
          assert.equal(missingTurnWithSessionErr.data.id, "trn_missing_tx_404");

          // 4. Entry command preserves unknown fields, nativePayload, gap, and large contentText; rejects seq "1".
          const nativeOtherIdx = fullTxData.items.find(
            (i: { readonly kind: string }) => i.kind === "native_other",
          );
          assert.ok(nativeOtherIdx !== undefined);
          const nativeEntryCli = await runSourceCliCommand({
            args: ["entry", nativeOtherIdx.entryId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(nativeEntryCli.exitCode, 0, nativeEntryCli.stderr);
          const nativeEntryData = JSON.parse(nativeEntryCli.stdout).data;
          assert.equal(nativeEntryData.customVendorFlag, "v9-alpha");
          assert.deepStrictEqual(nativeEntryData.nestedVendorMap, { level: 2 });
          assert.equal(
            nativeEntryData.nativePayload?.update?.vendorRawCode,
            404,
          );
          assert.deepStrictEqual(
            nativeEntryData,
            await sdk.getTranscriptEntry({
              entryId: nativeOtherIdx.entryId,
              sessionId: acpSid,
            }),
          );
          const nativeEntryText = await runSourceCliCommand({
            args: ["entry", nativeOtherIdx.entryId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(nativeEntryText.exitCode, 0);
          assert.ok(
            nativeEntryText.stdout.includes("Extension[customVendorFlag]"),
          );
          assert.ok(nativeEntryText.stdout.includes("NativePayload:"));

          const gapIdx = fullTxData.items.find(
            (i: { readonly kind: string }) => i.kind === "gap",
          );
          assert.ok(gapIdx !== undefined);
          const gapEntryCli = await runSourceCliCommand({
            args: ["entry", gapIdx.entryId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(gapEntryCli.exitCode, 0);
          assert.ok(gapEntryCli.stdout.includes("missing_gap"));
          assert.ok(gapEntryCli.stdout.includes("Content: (none)"));

          const largeIdx = fullTxData.items.find(
            (i) => i.nativeItemId === "msg_large_2",
          );
          assert.ok(largeIdx !== undefined);
          const largeEntryCli = await runSourceCliCommand({
            args: ["entry", largeIdx.entryId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(largeEntryCli.exitCode, 0);
          assert.equal(
            JSON.parse(largeEntryCli.stdout).data.contentText,
            largeText,
          );

          // Milestone seq "1" or milestoneId must return notFound (exit 1).
          const seqAsEntryCli = await runSourceCliCommand({
            args: ["entry", "1"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(seqAsEntryCli.exitCode, 1);
          assert.equal(JSON.parse(seqAsEntryCli.stderr).variant, "notFound");

          // Dual-ID entry not_found attributes missing sessionId vs missing entryId accurately.
          const entryMissingSessionCli = await runSourceCliCommand({
            args: [
              "entry",
              nativeOtherIdx.entryId,
              "--session",
              "ses_missing_ent_404",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(entryMissingSessionCli.exitCode, 1);
          const entryMissingSessionErr = JSON.parse(
            entryMissingSessionCli.stderr,
          );
          assert.equal(entryMissingSessionErr.variant, "notFound");
          assert.equal(entryMissingSessionErr.data.id, "ses_missing_ent_404");

          const entryMissingIdWithSessionCli = await runSourceCliCommand({
            args: ["entry", "ent_missing_404", "--session", acpSid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(entryMissingIdWithSessionCli.exitCode, 1);
          const entryMissingIdWithSessionErr = JSON.parse(
            entryMissingIdWithSessionCli.stderr,
          );
          assert.equal(entryMissingIdWithSessionErr.variant, "notFound");
          assert.equal(entryMissingIdWithSessionErr.data.id, "ent_missing_404");

          // 5. Inline binary attachment delivery via CLI & SDK (both bytes & outputPath) vs external reference.
          const inlineAttIdx = fullTxData.items.find(
            (i) => i.attachment?.delivery === "inline_bytes",
          );
          assert.ok(inlineAttIdx?.attachment !== undefined);
          const inlineAttId = inlineAttIdx.attachment.attachmentId;

          const sdkMemAtt = await sdk.getAttachment({
            attachmentId: inlineAttId,
            sessionId: acpSid,
          });
          assert.equal(sdkMemAtt.bytes instanceof Uint8Array, true);
          assert.equal(Buffer.isBuffer(sdkMemAtt.bytes), false);
          assert.equal(
            sha256Hex(sdkMemAtt.bytes),
            sha256Hex(binaryAttachmentBytes),
          );

          const outAttPath = path.join(envCtx.rootDir, `cli-${phaseLabel}.png`);
          const cliAttRes = await runSourceCliCommand({
            args: [
              "attachment",
              inlineAttId,
              "--out",
              outAttPath,
              "--session",
              acpSid,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliAttRes.exitCode, 0, cliAttRes.stderr);
          const cliAttData = JSON.parse(cliAttRes.stdout).data;
          assert.equal(cliAttData.byteLength, binaryAttachmentBytes.byteLength);
          assert.equal(cliAttData.sha256, sha256Hex(binaryAttachmentBytes));
          assert.deepStrictEqual(
            readFileSync(outAttPath),
            binaryAttachmentBytes,
          );

          // Dual-ID attachment not_found attributes missing sessionId vs missing attachmentId accurately.
          const attMissingSessionOut = path.join(
            envCtx.rootDir,
            `missing-ses-${phaseLabel}.bin`,
          );
          const attMissingSessionCli = await runSourceCliCommand({
            args: [
              "attachment",
              inlineAttId,
              "--out",
              attMissingSessionOut,
              "--session",
              "ses_missing_att_404",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(attMissingSessionCli.exitCode, 1);
          const attMissingSessionErr = JSON.parse(attMissingSessionCli.stderr);
          assert.equal(attMissingSessionErr.variant, "notFound");
          assert.equal(attMissingSessionErr.data.id, "ses_missing_att_404");
          assert.equal(existsSync(attMissingSessionOut), false);

          const attMissingIdWithSessionCli = await runSourceCliCommand({
            args: [
              "attachment",
              "att_missing_404",
              "--out",
              attMissingSessionOut,
              "--session",
              acpSid,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(attMissingIdWithSessionCli.exitCode, 1);
          const attMissingIdWithSessionErr = JSON.parse(
            attMissingIdWithSessionCli.stderr,
          );
          assert.equal(attMissingIdWithSessionErr.variant, "notFound");
          assert.equal(attMissingIdWithSessionErr.data.id, "att_missing_404");
          assert.equal(existsSync(attMissingSessionOut), false);

          const extAttIdx = fullTxData.items.find(
            (i) => i.attachment?.delivery === "external_reference",
          );
          const extAttachment = extAttIdx?.attachment;
          assert.ok(extAttachment !== undefined);
          const extOutPath = path.join(envCtx.rootDir, `ext-${phaseLabel}.bin`);
          const cliExtRes = await runSourceCliCommand({
            args: [
              "attachment",
              extAttachment.attachmentId,
              "--out",
              extOutPath,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliExtRes.exitCode, 1);
          const cliExtErr = JSON.parse(cliExtRes.stderr);
          assert.equal(cliExtErr.variant, "externalReference");
          assert.equal(cliExtErr.data.code, "EXTERNAL_REFERENCE_ONLY");
          assert.equal(cliExtErr.data.attachment?.externalUri, externalUri);
          assert.ok(typeof cliExtErr.data.reason === "string");
          assert.equal(existsSync(extOutPath), false);

          const cliExtText = await runSourceCliCommand({
            args: [
              "attachment",
              extAttachment.attachmentId,
              "--out",
              extOutPath,
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliExtText.exitCode, 1);
          assert.ok(cliExtText.stderr.includes(externalUri));
          assert.deepStrictEqual(trapHits, []);

          await assert.rejects(
            () =>
              sdk.getAttachment({
                attachmentId: extAttachment.attachmentId,
                outputPath: extOutPath,
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "state_conflict" &&
              err.code === "EXTERNAL_REFERENCE_ONLY" &&
              (err.details?.attachment as { readonly externalUri?: string })
                ?.externalUri === externalUri,
          );
          assert.deepStrictEqual(trapHits, []);

          // 6. Sparse ledger preserves turnId, missing fields, cost, and linked quotaSnapshot.
          const ledgerCli = await runSourceCliCommand({
            args: ["ledger", acpSid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(ledgerCli.exitCode, 0, ledgerCli.stderr);
          const ledgerData = JSON.parse(ledgerCli.stdout).data;
          assert.deepStrictEqual(
            ledgerData,
            await sdk.listLedger({ sessionId: acpSid }),
          );
          assert.equal(ledgerData.items.length, 2);
          const ledger0 = ledgerData.items[0];
          const ledger1 = ledgerData.items[1];
          assert.ok(ledger0 !== undefined && ledger1 !== undefined);
          assert.equal(ledger0.turnId, acpT1);
          assert.equal(ledger0.cost, undefined);
          assert.equal(ledger0.tokens?.totalTokens, undefined);
          assert.equal(ledger1.turnId, acpT2);
          assert.equal(ledger1.cost, undefined);
          assert.equal(
            (
              ledger1.nativeUsage as
                | {
                    readonly promptUsage?: {
                      readonly cost?: { readonly rawAmount?: number };
                    };
                  }
                | undefined
            )?.promptUsage?.cost?.rawAmount,
            0.0125,
          );
          assert.equal(ledger1.tokens?.reasoningOutputTokens, undefined);
          assert.ok(ledger0.quotaSnapshotId !== undefined);
          assert.ok(
            ledgerData.quotaSnapshots.some(
              (q) => q.snapshotId === ledger0.quotaSnapshotId,
            ),
          );

          const ledgerText = await runSourceCliCommand({
            args: ["ledger", acpSid, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(ledgerText.exitCode, 0);
          assert.ok(ledgerText.stdout.includes(`turn=${acpT1}`));
          assert.ok(ledgerText.stdout.includes(`turn=${acpT2}`));
          assert.ok(ledgerText.stdout.includes("cost=unknown"));
          assert.ok(ledgerText.stdout.includes("NativeUsage:"));
          assert.ok(ledgerText.stdout.includes("QuotaSnapshot "));
        };

        await checkAcpTranscriptAndArtifacts("open");

        const closeAcp = await runSourceCliCommand({
          args: ["close", acpSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeAcp.exitCode, 0, closeAcp.stderr);

        await checkAcpTranscriptAndArtifacts("closed");

        // C. Codex session covering thought vs thought_summary, empty thought, and partial_interrupted delta!
        const codex1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "codex",
            "--model",
            "mock-model",
            "--workspace",
            "inherit",
            "-p",
            "codex-turn-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(codex1.exitCode, 0, codex1.stderr);
        const codexSid = JSON.parse(codex1.stdout).data.sessionId as string;

        const codex2Detach = await runSourceCliCommand({
          args: ["send", codexSid, "-p", "interrupt-thought", "--detach"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(codex2Detach.exitCode, 0, codex2Detach.stderr);
        const codexT2 = JSON.parse(codex2Detach.stdout).data.turnId as string;

        // Wait briefly until interrupted delta entries are persisted before interrupting.
        const waitDeadline = Date.now() + 5000;
        while (Date.now() < waitDeadline) {
          const t2Tx = await sdk.listTranscript({
            sessionId: codexSid,
            turnId: codexT2,
          });
          if (t2Tx.items.some((i) => i.kind === "thought")) {
            break;
          }
          await new Promise((r) => setTimeout(r, 20));
        }

        const intRes = await runSourceCliCommand({
          args: ["interrupt", codexT2],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(intRes.exitCode, 0, intRes.stderr);
        const waitRes = await runSourceCliCommand({
          args: ["wait", codexT2],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitRes.exitCode, 0, waitRes.stderr);

        const codexTx = await sdk.listTranscript({ sessionId: codexSid });
        const summaryIdx = codexTx.items.find(
          (i) => i.kind === "thought_summary",
        );
        const fullThoughtIdx = codexTx.items.find(
          (i) => i.kind === "thought" && i.completeness === "complete",
        );
        const emptyThoughtIdx = codexTx.items.find(
          (i) => i.kind === "thought" && i.completeness === "empty",
        );
        const partialThoughtIdx = codexTx.items.find(
          (i) =>
            i.kind === "thought" && i.role === "delta" && i.turnId === codexT2,
        );
        const interruptedToolIdx = codexTx.items.find(
          (i) =>
            i.kind === "tool_call" &&
            i.completeness === "partial_interrupted" &&
            i.turnId === codexT2,
        );
        assert.ok(summaryIdx !== undefined);
        assert.ok(fullThoughtIdx !== undefined);
        assert.ok(emptyThoughtIdx !== undefined);
        assert.ok(partialThoughtIdx !== undefined);
        assert.ok(interruptedToolIdx !== undefined);

        const summaryText = await runSourceCliCommand({
          args: ["entry", summaryIdx.entryId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(summaryText.exitCode, 0);
        assert.ok(
          summaryText.stdout.includes("thought_summary (summary-only)"),
        );
        assert.equal(summaryText.stdout.includes("full-text"), false);

        const fullThoughtText = await runSourceCliCommand({
          args: ["entry", fullThoughtIdx.entryId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(fullThoughtText.exitCode, 0);
        assert.ok(fullThoughtText.stdout.includes("thought (full-text)"));

        const emptyThoughtText = await runSourceCliCommand({
          args: ["entry", emptyThoughtIdx.entryId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyThoughtText.exitCode, 0);
        assert.ok(
          emptyThoughtText.stdout.includes("thought (counts-only/no-text)"),
        );

        const partialThoughtText = await runSourceCliCommand({
          args: ["entry", partialThoughtIdx.entryId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(partialThoughtText.exitCode, 0);
        assert.ok(
          partialThoughtText.stdout.includes(
            "thought (delta-fragment/partial-text",
          ),
        );
        assert.equal(partialThoughtText.stdout.includes("full-text"), false);

        const interruptedToolText = await runSourceCliCommand({
          args: ["entry", interruptedToolIdx.entryId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(interruptedToolText.exitCode, 0);
        assert.ok(interruptedToolText.stdout.includes("partial_interrupted"));
        assert.equal(interruptedToolText.stdout.includes("full-text"), false);

        // Close remaining open sessions (including kill/abort on codexSid -> still queryable after abort!).
        await runSourceCliCommand({
          args: ["close", emptySid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const killCodex = await runSourceCliCommand({
          args: ["kill", codexSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(killCodex.exitCode, 0, killCodex.stderr);

        const abortedTx = await sdk.listTranscript({
          sessionId: codexSid,
        });
        assert.ok(abortedTx.items.length >= 4);

        // D. OpenCode session producing structured UsageCost persisted in SQLite usage_ledger
        // and read back verbatim by both `star ledger` and `sdk.listLedger`.
        const ocInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "opencode",
            "--model",
            "opencode-go/glm-5",
            "--workspace",
            "inherit",
            "-p",
            "opencode-cost-turn",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(ocInvoke.exitCode, 0, ocInvoke.stderr);
        const ocSid = JSON.parse(ocInvoke.stdout).data.sessionId as string;
        const ocTurnId = JSON.parse(ocInvoke.stdout).data.turnId as string;

        const ocClose = await runSourceCliCommand({
          args: ["close", ocSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(ocClose.exitCode, 0, ocClose.stderr);

        const ocLedgerCli = await runSourceCliCommand({
          args: ["ledger", ocSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(ocLedgerCli.exitCode, 0, ocLedgerCli.stderr);
        const ocLedgerCliData = JSON.parse(ocLedgerCli.stdout).data;
        const ocLedgerSdk = await sdk.listLedger({ sessionId: ocSid });
        assert.deepStrictEqual(ocLedgerCliData, ocLedgerSdk);
        assert.equal(ocLedgerSdk.items.length, 1);
        assert.equal(ocLedgerSdk.items[0]?.turnId, ocTurnId);
        assert.equal(ocLedgerSdk.items[0]?.harness, "opencode");
        assert.deepStrictEqual(ocLedgerSdk.items[0]?.cost, {
          rawAmount: 0.045,
          currency: "USD",
          source: "harness_reported_estimate",
        });
        assert.equal(ocLedgerSdk.items[0]?.tokens?.inputTokens, 20);
        assert.equal(ocLedgerSdk.items[0]?.tokens?.outputTokens, 10);
        assert.equal(ocLedgerSdk.items[0]?.tokens?.reasoningOutputTokens, 2);
        assert.equal(ocLedgerSdk.items[0]?.tokens?.cachedInputTokens, 3);
        assert.equal(ocLedgerSdk.items[0]?.tokens?.cacheWriteInputTokens, 1);
        assert.equal(ocLedgerSdk.items[0]?.tokens?.totalTokens, 36);

        const ocLedgerText = await runSourceCliCommand({
          args: ["ledger", ocSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(ocLedgerText.exitCode, 0, ocLedgerText.stderr);
        assert.ok(
          ocLedgerText.stdout.includes("0.045 USD (harness_reported_estimate)"),
        );
      });
    },
  );
});
