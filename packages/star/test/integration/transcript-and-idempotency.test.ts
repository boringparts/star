import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  packageRoot,
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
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
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(filePath), true, `Timed out waiting for ${filePath}`);
}

void describe("Transcript completeness, folding, and invoke requestId idempotency", () => {
  void it(
    "preserves full transcripts, attachments, parent-child tools, unknown fields, and completeness distinctions while keeping large text out of logs",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const largeOutput = "L".repeat(16_384);
        const inlineAttachmentBytes = Buffer.from(
          "binary-patch-artifact-\u0000\u00ff",
          "binary",
        );

        envCtx.writeFakeConfig({
          harnessVersion: "2.1.0",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "full-transcript-matrix",
              observedTarget: {
                provider: "acme",
                model: "acme/shared-model",
                effort: "medium",
              },
              emitResultAsDelta: false,
              updates: [
                {
                  sessionUpdate: "agent_thought_chunk",
                  messageId: "thought_1",
                  content: { type: "text", text: "Summarized reasoning step" },
                },
                {
                  sessionUpdate: "plan",
                  entries: [
                    {
                      content: "1. Inspect files\n2. Apply patch",
                      status: "completed",
                      priority: "high",
                    },
                  ],
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_parent",
                  title: "run_code",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { script: "read()" },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_child",
                  parentToolCallId: "tc_parent",
                  title: "tools.read",
                  kind: "read",
                  status: "completed",
                  omittedBytes: 128,
                  rawOutput: { preview: "truncated output" },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_parent",
                  status: "completed",
                  rawOutput: "",
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_sync",
                  title: "list_dir",
                  status: "completed",
                  rawInput: { dir: ".", recursive: false },
                  rawOutput: { entries: ["README.md"] },
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_late_input",
                  title: "read_file",
                  status: "in_progress",
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_late_input",
                  status: "completed",
                  rawInput: { path: "README.md" },
                  rawOutput: { fileBody: "# test repo\n" },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_inline",
                  content: {
                    type: "resource",
                    resource: {
                      uri: "file:///artifact.bin",
                      mimeType: "application/octet-stream",
                      blob: inlineAttachmentBytes.toString("base64"),
                    },
                  },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "att_ext",
                  content: {
                    type: "resource_link",
                    uri: "https://example.invalid/not-fetched.png",
                    mimeType: "image/png",
                    name: "remote.png",
                  },
                },
                {
                  sessionUpdate: "vendor.telemetry_v9",
                  id: "telemetry_1",
                  omittedBytes: 251434,
                  futureExtensionFlag: true,
                  nestedMeta: { tag: "alpha" },
                  rawVendorCode: 77,
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "gap_stream",
                  _meta: {
                    transcriptGap: true,
                    gapSummary: "Simulated stream gap",
                  },
                  content: { type: "text", text: "" },
                },
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "msg_large",
                  content: { type: "text", text: largeOutput },
                },
              ],
              usage: {
                inputTokens: 10,
                outputTokens: 5,
                totalTokens: 15,
              },
              resultText: largeOutput,
            },
          ],
        });

        const invRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "full-transcript-matrix",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invRes.exitCode, 0, invRes.stderr);
        const completed = JSON.parse(invRes.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly effortSelection: string;
            readonly observedTarget?: {
              readonly effort?: string;
              readonly harnessVersion?: string;
            };
          };
        };
        assert.equal(completed.data.effortSelection, "harness_default");
        assert.equal(completed.data.observedTarget?.effort, "medium");
        assert.equal(completed.data.observedTarget?.harnessVersion, "2.1.0");

        const client = await envCtx.getDaemonClient();
        const txRes = await client.v1.sessions[":sessionId"].transcript.$get({
          param: { sessionId: completed.data.sessionId },
          query: {},
        });
        assert.equal(txRes.status, 200);
        const tx = await txRes.json();

        // Every harness transcript entry must retain non-empty harnessVersion.
        const harnessEntries = tx.items.filter(
          (item) => item.source === "harness",
        );
        assert.ok(harnessEntries.length > 0);
        for (const entry of harnessEntries) {
          assert.equal(
            entry.harnessVersion,
            "2.1.0",
            `Missing or mismatched harnessVersion on ${entry.entryId} (${entry.kind})`,
          );
        }

        // First-turn usage ledger must also retain non-empty harnessVersion.
        const ledgerRes = await client.v1.sessions[":sessionId"].ledger.$get({
          param: { sessionId: completed.data.sessionId },
          query: {},
        });
        assert.equal(ledgerRes.status, 200);
        const ledger = await ledgerRes.json();
        assert.equal(ledger.items.length, 1);
        assert.equal(ledger.items[0]?.harnessVersion, "2.1.0");

        // Verify parent-child toolCalls via paginated tools endpoint.
        const toolsAllRes = await client.v1.sessions[":sessionId"].tools.$get({
          param: { sessionId: completed.data.sessionId },
          query: {},
        });
        assert.equal(toolsAllRes.status, 200);
        const toolsAll = await toolsAllRes.json();
        const childTool = toolsAll.items.find(
          (tc) => tc.toolCallId === "tc_child",
        );
        assert.equal(childTool?.parentToolCallId, "tc_parent");
        assert.equal(childTool?.completeness, "truncated_by_harness");
        const parentTool = toolsAll.items.find(
          (tc) => tc.toolCallId === "tc_parent",
        );
        assert.equal(parentTool?.completeness, "empty");

        // Verify tool_call with both inputPayload & outputPayload on a single event (and late inputPayload) preserves both entries.
        for (const expectedTool of [
          {
            toolCallId: "tc_sync",
            expectedInput: { dir: ".", recursive: false },
            expectedOutput: { entries: ["README.md"] },
          },
          {
            toolCallId: "tc_late_input",
            expectedInput: { path: "README.md" },
            expectedOutput: { fileBody: "# test repo\n" },
          },
        ]) {
          const tc = toolsAll.items.find(
            (item) => item.toolCallId === expectedTool.toolCallId,
          );
          assert.ok(tc !== undefined, `Missing ${expectedTool.toolCallId}`);
          assert.ok(
            tc.inputEntryId !== undefined,
            `Missing inputEntryId on ${expectedTool.toolCallId}`,
          );
          assert.ok(
            tc.outputEntryId !== undefined,
            `Missing outputEntryId on ${expectedTool.toolCallId}`,
          );
          assert.notEqual(tc.inputEntryId, tc.outputEntryId);

          const inRecRes = await client.v1["transcript-entries"][
            ":entryId"
          ].$get({
            param: { entryId: tc.inputEntryId },
          });
          assert.equal(inRecRes.status, 200);
          const inRec = await inRecRes.json();
          assert.equal(inRec.harnessVersion, "2.1.0");
          assert.deepStrictEqual(
            JSON.parse(inRec.contentText ?? ""),
            expectedTool.expectedInput,
          );

          const outRecRes = await client.v1["transcript-entries"][
            ":entryId"
          ].$get({
            param: { entryId: tc.outputEntryId },
          });
          assert.equal(outRecRes.status, 200);
          const outRec = await outRecRes.json();
          assert.equal(outRec.harnessVersion, "2.1.0");
          assert.deepStrictEqual(
            JSON.parse(outRec.contentText ?? ""),
            expectedTool.expectedOutput,
          );
        }

        // Verify unknown native_other record with extraFields & omittedBytes.
        const nativeOtherIdx = tx.items.find(
          (item) => item.kind === "native_other",
        );
        assert.ok(nativeOtherIdx !== undefined);
        assert.equal(nativeOtherIdx.omittedBytes, 251434);
        const nativeOtherRecRes = await client.v1["transcript-entries"][
          ":entryId"
        ].$get({
          param: { entryId: nativeOtherIdx.entryId },
        });
        assert.equal(nativeOtherRecRes.status, 200);
        const nativeOtherRec = (await nativeOtherRecRes.json()) as Record<
          string,
          unknown
        >;
        assert.equal(nativeOtherRec.futureExtensionFlag, true);
        assert.deepStrictEqual(nativeOtherRec.nestedMeta, { tag: "alpha" });
        const nativePayloadUpdate = (
          nativeOtherRec.nativePayload as {
            readonly update?: Record<string, unknown>;
          }
        )?.update;
        assert.equal(nativePayloadUpdate?.rawVendorCode, 77);

        // Verify inline attachment raw bytes & sha256 vs external reference attachment.
        const inlineIdx = tx.items.find(
          (item) =>
            item.kind === "attachment" &&
            item.attachment?.delivery === "inline_bytes",
        );
        assert.ok(inlineIdx?.attachment !== undefined);
        const attRes = await client.v1.attachments[":attachmentId"].$get({
          param: { attachmentId: inlineIdx.attachment.attachmentId },
        });
        assert.equal(attRes.status, 200);
        const fetchedBytes = new Uint8Array(await attRes.arrayBuffer());
        assert.equal(sha256Hex(fetchedBytes), sha256Hex(inlineAttachmentBytes));

        const extIdx = tx.items.find(
          (item) =>
            item.kind === "attachment" &&
            item.attachment?.delivery === "external_reference",
        );
        assert.equal(
          extIdx?.attachment?.externalUri,
          "https://example.invalid/not-fetched.png",
        );

        // Verify large output is retrievable in full via transcript record, NOT dumped into `star logs`.
        const largeMsgIdx = tx.items.find(
          (item) => item.nativeItemId === "msg_large",
        );
        assert.ok(largeMsgIdx !== undefined);
        const largeMsgRec = await client.v1["transcript-entries"][
          ":entryId"
        ].$get({
          param: { entryId: largeMsgIdx.entryId },
        });
        if (largeMsgRec.status !== 200) {
          assert.fail(
            `Expected 200 for largeMsgRec, got ${String(largeMsgRec.status)}`,
          );
        }
        assert.equal((await largeMsgRec.json()).contentText, largeOutput);

        const logsRes = await runSourceCliCommand({
          args: ["logs", completed.data.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsRes.exitCode, 0);
        assert.equal(logsRes.stdout.includes("LLLLLLLLLL"), false);

        const closed = await runSourceCliCommand({
          args: ["close", completed.data.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closed.exitCode, 0);
      });
    },
  );

  void it(
    "folds equivalent deltas once, preserves delta-only/interleaved/mismatches/independent calls, and handles crash->lost",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        writeFileSync(
          path.join(envCtx.binDir, "codex"),
          `#!${process.execPath}
import { createInterface } from "node:readline";
let threadSeq = 0;
let turnSeq = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "codex-cli/0.177.0 (Linux)" });
  } else if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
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
    const tid = "thr_fold_" + String(process.pid) + "_" + String(threadSeq);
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
    const turnId = "trn_fold_" + String(turnSeq);
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
    notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "eq-item", delta: "Equiv " });
    notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "eq-item", delta: "Message" });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "eq-item", type: "agentMessage", text: "Equiv Message", phase: "final_answer" },
    });
    notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "interleave-a", delta: "A1-" });
    notify("item/reasoning/summaryTextDelta", { threadId: tid, turnId, itemId: "interleave-b", delta: "B1-" });
    notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "interleave-a", delta: "A2" });
    notify("item/agentMessage/delta", { threadId: tid, turnId, itemId: "mismatch-item", delta: "draft-text" });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "mismatch-item", type: "agentMessage", text: "revised-final-text", phase: "final_answer" },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "dup_1",
        type: "commandExecution",
        command: "echo same",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "same-payload",
      },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: {
        id: "dup_2",
        type: "commandExecution",
        command: "echo same",
        status: "completed",
        exitCode: 0,
        aggregatedOutput: "same-payload",
      },
    });
    notify("turn/completed", {
      threadId: tid,
      turnId,
      turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
    });
  }
});
`,
          "utf8",
        );
        chmodSync(path.join(envCtx.binDir, "codex"), 0o755);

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
              matchPrompt: "crash-lost",
              crashMidTurn: true,
              crashDelayMs: 30,
              observedTarget: {
                provider: "acme",
                model: "acme/shared-model",
                effort: "high",
              },
              updates: [
                {
                  sessionUpdate: "agent_message_chunk",
                  messageId: "partial-crash",
                  content: { type: "text", text: "partial before crash" },
                },
              ],
            },
          ],
        });

        const foldRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "codex",
            "--model",
            "mock-model",
            "--workspace",
            "inherit",
            "-p",
            "folding-matrix",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(foldRes.exitCode, 0, foldRes.stderr);
        const foldSid = (
          JSON.parse(foldRes.stdout) as {
            readonly data: { readonly sessionId: string };
          }
        ).data.sessionId;

        const client = await envCtx.getDaemonClient();
        const txRes = await client.v1.sessions[":sessionId"].transcript.$get({
          param: { sessionId: foldSid },
          query: {},
        });
        assert.equal(txRes.status, 200);
        const tx = await txRes.json();

        const foldHarnessEntries = tx.items.filter(
          (item) => item.source === "harness",
        );
        assert.ok(foldHarnessEntries.length > 0);
        for (const entry of foldHarnessEntries) {
          assert.equal(entry.harnessVersion, "0.177.0");
        }

        // Equivalent item folded into 1 final entry and pruned delta blobs (1 prompt + 1 folded + 3 interleaved + 2 mismatch + 2 shared dup in/out = 9).
        const eqEntries = tx.items.filter((i) => i.nativeItemId === "eq-item");
        assert.equal(eqEntries.length, 1);
        assert.equal(eqEntries[0]?.role, "final");
        assert.equal(
          new Set(
            tx.items
              .map((i) => i.contentBlobHash)
              .filter((h) => h !== undefined),
          ).size,
          9,
        );

        // Interleaved delta-only entries remain in observed sequence order.
        const interleaveEntries = tx.items.filter(
          (i) =>
            i.nativeItemId === "interleave-a" ||
            i.nativeItemId === "interleave-b",
        );
        assert.deepStrictEqual(
          interleaveEntries.map((i) => i.nativeItemId),
          ["interleave-a", "interleave-b", "interleave-a"],
        );

        // Mismatch keeps both delta and final.
        const mismatchEntries = tx.items.filter(
          (i) => i.nativeItemId === "mismatch-item",
        );
        assert.equal(mismatchEntries.length, 2);
        assert.deepStrictEqual(
          mismatchEntries.map((i) => i.role),
          ["delta", "final"],
        );

        // Two identical tool calls keep separate records while sharing content blob hash.
        const toolsRes = await client.v1.sessions[":sessionId"].tools.$get({
          param: { sessionId: foldSid },
          query: {},
        });
        assert.equal(toolsRes.status, 200);
        const toolsPage = await toolsRes.json();
        const dupToolCalls = toolsPage.items.filter(
          (tc) => tc.toolCallId === "dup_1" || tc.toolCallId === "dup_2",
        );
        assert.equal(dupToolCalls.length, 2);
        const dupToolEntries = dupToolCalls.map((tc) => {
          const entry = tx.items.find((i) => i.entryId === tc.outputEntryId);
          assert.ok(
            entry !== undefined,
            `Missing output entry for ${tc.toolCallId}`,
          );
          return entry;
        });
        assert.notEqual(dupToolEntries[0]?.entryId, dupToolEntries[1]?.entryId);
        assert.equal(
          dupToolEntries[0]?.contentBlobHash,
          dupToolEntries[1]?.contentBlobHash,
        );

        // Crash mid-turn settles turn to `lost` while preserving observedTarget & nativeSessionId reported before crash.
        const crashRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "crash-lost",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(crashRes.exitCode, 1);
        const crashErr = JSON.parse(crashRes.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly status: string;
          };
        };
        assert.equal(crashErr.data.status, "lost");

        // Mid-turn crash->lost must preserve observedTarget & nativeSessionId reported before crash.
        const lostDetailRes = await client.v1.sessions[
          ":sessionId"
        ].status.$get({
          param: { sessionId: crashErr.data.sessionId },
        });
        assert.equal(lostDetailRes.status, 200);
        const lostDetail = await lostDetailRes.json();
        assert.equal(
          lostDetail.session.observedTarget?.harnessVersion,
          "0.8.8",
        );
        assert.equal(lostDetail.session.observedTarget?.provider, "acme");
        assert.equal(
          lostDetail.session.observedTarget?.model,
          "acme/shared-model",
        );
        assert.equal(lostDetail.session.observedTarget?.effort, "high");
        assert.ok(
          lostDetail.session.observedTarget?.nativeSessionId !== undefined &&
            lostDetail.session.observedTarget.nativeSessionId.length > 0,
        );
        assert.deepStrictEqual(
          lostDetail.latestTurn?.observedTarget,
          lostDetail.session.observedTarget,
        );

        for (const sid of [foldSid, crashErr.data.sessionId]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0);
        }
      });
    },
  );

  void it(
    "enforces requestId idempotency across concurrent duplicates, provider conflict, and disconnect recovery",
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
            {
              model: "globex/shared-model",
              provider: "globex",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "idempotent-slow",
              delayMs: 250,
              resultText: "Survived disconnect",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();

        // 1. Concurrent duplicate arrivals with identical requestId -> only 1 session/turn created.
        const [r1, r2] = await Promise.all([
          client.v1.sessions.invoke.$post({
            json: {
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "idempotent-slow",
              requestId: "req-concurrent-1",
            },
          }),
          client.v1.sessions.invoke.$post({
            json: {
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "idempotent-slow",
              requestId: "req-concurrent-1",
            },
          }),
        ]);
        if (
          (r1.status !== 200 && r1.status !== 201) ||
          (r2.status !== 200 && r2.status !== 201)
        ) {
          assert.fail(
            `Expected 200/201 for concurrent invoke, got ${String(r1.status)} and ${String(r2.status)}`,
          );
        }
        const b1 = await r1.json();
        const b2 = await r2.json();
        assert.equal(b1.session.sessionId, b2.session.sessionId);
        assert.equal(b1.turn.turnId, b2.turn.turnId);
        assert.equal(
          [b1.idempotentReplay, b2.idempotentReplay].filter(Boolean).length,
          1,
        );

        // 2. Changing only the provider with the same requestId returns 409 conflict.
        const providerConflict = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "globex/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "idempotent-slow",
            requestId: "req-concurrent-1",
          },
        });
        assert.equal(providerConflict.status, 409);

        // 3. Simulate foreground stdout EPIPE during CLI execution: turn finishes and retry recovers receipt.
        const { cliCommandIdentity } =
          await import("../../src/cli-command-identity.ts");
        const { runCli } = await import("../../src/main.ts");
        const { readFileSync } = await import("node:fs");
        const pathMod = await import("node:path");
        const manifest = JSON.parse(
          readFileSync(pathMod.join(packageRoot, "package.json"), "utf8"),
        ) as {
          readonly bin: Readonly<Record<string, string>>;
          readonly version?: string;
        };
        const identity = cliCommandIdentity(manifest);
        const epipeExit = await runCli({
          argv: [
            "node",
            identity.commandName,
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "idempotent-slow",
            "--request-id",
            "req-epipe-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          identity,
          write: async () => {
            throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
          },
        });
        assert.equal(epipeExit, 0);

        // Recover receipt using same requestId and verify turn result via `star status <turnId>`.
        const retryCli = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "idempotent-slow",
            "--request-id",
            "req-epipe-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(retryCli.exitCode, 0);
        const recovered = JSON.parse(retryCli.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly idempotentReplay: boolean;
            readonly resultText?: string;
          };
        };
        assert.equal(recovered.data.idempotentReplay, true);
        assert.equal(recovered.data.resultText, "Survived disconnect");

        const statusByTurn = await runSourceCliCommand({
          args: ["status", recovered.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusByTurn.exitCode, 0);

        for (const sid of [b1.session.sessionId, recovered.data.sessionId]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0);
        }
      });
    },
  );

  void it(
    "persists acceptance before harness delivery and finishes mid-turn disconnected or EPIPE invocations",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const startGate = path.join(envCtx.rootDir, "start.gate");
        const ipcStarted = path.join(envCtx.rootDir, "ipc.started");
        const ipcDoneGate = path.join(envCtx.rootDir, "ipc.done");
        const epipeStarted = path.join(envCtx.rootDir, "epipe.started");
        const epipeDoneGate = path.join(envCtx.rootDir, "epipe.done");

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
              matchPrompt: "blocked-before-delivery",
              waitForFileBeforeTurnStart: startGate,
              resultText: "Delivered once after acceptance",
            },
            {
              matchPrompt: "mid-turn-ipc-drop",
              turnStartedFile: ipcStarted,
              waitForFileBeforeTurnComplete: ipcDoneGate,
              resultText: "Survived mid-turn IPC drop",
            },
            {
              matchPrompt: "mid-turn-epipe-close",
              turnStartedFile: epipeStarted,
              waitForFileBeforeTurnComplete: epipeDoneGate,
              resultText: "Survived mid-turn EPIPE",
            },
          ],
        });

        const client = await envCtx.getDaemonClient();

        // 1. Acceptance & requestId durability BEFORE harness turn/start completes.
        const acceptRes = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "blocked-before-delivery",
            requestId: "req-durable-pre-delivery",
          },
        });
        assert.equal(acceptRes.status, 201);
        const accepted = await acceptRes.json();

        // While turn/start is STILL blocked (gate absent), SQLite already has session/turn & deduplicates requestId.
        const preDeliveryStatus = await client.v1.turns[":turnId"].status.$get({
          param: { turnId: accepted.turn.turnId },
        });
        assert.equal(preDeliveryStatus.status, 200);
        assert.equal((await preDeliveryStatus.json()).turn.status, "running");

        const preDeliveryReplay = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "blocked-before-delivery",
            requestId: "req-durable-pre-delivery",
          },
        });
        assert.equal(preDeliveryReplay.status, 200);
        const replayBody = await preDeliveryReplay.json();
        assert.equal(replayBody.idempotentReplay, true);
        assert.equal(replayBody.turn.turnId, accepted.turn.turnId);

        const preDeliveryConflict = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "different-prompt",
            requestId: "req-durable-pre-delivery",
          },
        });
        assert.equal(preDeliveryConflict.status, 409);

        // Unblock delivery gate and verify turn finishes cleanly.
        writeFileSync(startGate, "go\n", "utf8");
        const waitPre = await client.v1.turns.wait.$post({
          json: {
            targets: [accepted.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          },
        });
        assert.equal(waitPre.status, 200);
        const preDone = await waitPre.json();
        assert.equal(preDone.turns[0]?.status, "completed");
        assert.equal(
          preDone.turns[0]?.resultText,
          "Delivered once after acceptance",
        );

        // 2. Real mid-turn non-signal foreground CLI disconnect (SIGKILL on CLI child while turn is actively running).
        const cliEntry = path.join(packageRoot, "src", "cli.ts");
        const fgDisconnectChild = spawn(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            cliEntry,
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "mid-turn-ipc-drop",
            "--request-id",
            "req-mid-ipc-drop",
          ],
          {
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        await waitForFile(ipcStarted);

        // Kill foreground CLI process mid-turn (closes IPC wait socket without sending interrupt).
        const fgKilledExit = new Promise<void>((resolve) => {
          fgDisconnectChild.once("close", () => resolve());
        });
        fgDisconnectChild.kill("SIGKILL");
        await fgKilledExit;
        await new Promise((r) => setTimeout(r, 60));

        // Verify turn was NOT interrupted and is still running until gate releases.
        const midReplay = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "mid-turn-ipc-drop",
            requestId: "req-mid-ipc-drop",
          },
        });
        assert.equal(midReplay.status, 200);
        const midBody = await midReplay.json();
        assert.equal(midBody.idempotentReplay, true);
        assert.equal(midBody.turn.status, "running");

        writeFileSync(ipcDoneGate, "go\n", "utf8");
        const recoverIpcDrop = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "mid-turn-ipc-drop",
            "--request-id",
            "req-mid-ipc-drop",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(recoverIpcDrop.exitCode, 0, recoverIpcDrop.stderr);
        const ipcRecovered = JSON.parse(recoverIpcDrop.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly idempotentReplay: boolean;
            readonly resultText?: string;
          };
        };
        assert.equal(ipcRecovered.data.idempotentReplay, true);
        assert.equal(
          ipcRecovered.data.resultText,
          "Survived mid-turn IPC drop",
        );

        // 3. Real mid-turn downstream stdout pipe close (destroy stdout WHILE turn is actively running).
        const epipeChild = spawn(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            cliEntry,
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "mid-turn-epipe-close",
            "--request-id",
            "req-mid-epipe-close",
          ],
          {
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        await waitForFile(epipeStarted);

        // Destroy downstream stdout pipe WHILE turn is actively running in background.
        epipeChild.stdout.destroy();
        await new Promise((r) => setTimeout(r, 60));

        const midEpipeReplay = await client.v1.sessions.invoke.$post({
          json: {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "mid-turn-epipe-close",
            requestId: "req-mid-epipe-close",
          },
        });
        assert.equal(midEpipeReplay.status, 200);
        assert.equal((await midEpipeReplay.json()).turn.status, "running");

        // Release completion gate; child attempts to write stdout -> EPIPE handled cleanly (exit 0).
        const epipeChildExit = new Promise<number>((resolve, reject) => {
          epipeChild.once("error", reject);
          epipeChild.once("close", (code) => resolve(code ?? 1));
        });
        writeFileSync(epipeDoneGate, "go\n", "utf8");
        assert.equal(await epipeChildExit, 0);

        const recoverEpipe = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "mid-turn-epipe-close",
            "--request-id",
            "req-mid-epipe-close",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(recoverEpipe.exitCode, 0, recoverEpipe.stderr);
        const epipeRecovered = JSON.parse(recoverEpipe.stdout) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly idempotentReplay: boolean;
            readonly resultText?: string;
          };
        };
        assert.equal(epipeRecovered.data.idempotentReplay, true);
        assert.equal(epipeRecovered.data.resultText, "Survived mid-turn EPIPE");

        const statusEpipe = await runSourceCliCommand({
          args: ["status", epipeRecovered.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusEpipe.exitCode, 0);
        assert.equal(
          (
            JSON.parse(statusEpipe.stdout) as {
              readonly data: {
                readonly turn: { readonly resultText?: string };
              };
            }
          ).data.turn.resultText,
          "Survived mid-turn EPIPE",
        );

        for (const sid of [
          accepted.session.sessionId,
          ipcRecovered.data.sessionId,
          epipeRecovered.data.sessionId,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0);
        }
      });
    },
  );
});
