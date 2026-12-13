import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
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

async function waitForFile(filePath: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(filePath), true, `Timed out waiting for ${filePath}`);
}

void describe("S1 transcript completeness, folding, and invoke requestId idempotency", () => {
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
          harnessVersion: "fake-2.1.0",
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
                harnessVersion: "fake-2.1.0",
                provider: "acme",
                model: "acme/shared-model",
                effort: "medium",
              },
              events: [
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "thought_summary",
                    role: "standalone",
                    contentText: "Summarized reasoning step",
                    completeness: "complete",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "plan",
                    role: "standalone",
                    contentText: "1. Inspect files\n2. Apply patch",
                    completeness: "complete",
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_parent",
                    toolName: "run_code",
                    status: "started",
                    completeness: "unknown",
                    inputPayload: { script: "read()" },
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_child",
                    parentToolCallId: "tc_parent",
                    toolName: "tools.read",
                    status: "completed",
                    durationMs: 7,
                    completeness: "truncated_by_harness",
                    outputPayload: { preview: "truncated output" },
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_parent",
                    toolName: "run_code",
                    status: "completed",
                    durationMs: 12,
                    completeness: "empty",
                    outputPayload: "",
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_sync",
                    toolName: "list_dir",
                    status: "completed",
                    durationMs: 4,
                    completeness: "complete",
                    inputPayload: { dir: ".", recursive: false },
                    outputPayload: { entries: ["README.md"] },
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_late_input",
                    toolName: "read_file",
                    status: "started",
                    completeness: "unknown",
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "tc_late_input",
                    toolName: "read_file",
                    status: "completed",
                    durationMs: 5,
                    completeness: "complete",
                    inputPayload: { path: "README.md" },
                    outputPayload: { content: "# test repo\n" },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "patch",
                    role: "standalone",
                    contentText: "--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n",
                    completeness: "complete",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "attachment",
                    role: "standalone",
                    completeness: "complete",
                    attachment: {
                      delivery: "inline_bytes",
                      mediaType: "application/octet-stream",
                      originalName: "artifact.bin",
                      bytesBase64: inlineAttachmentBytes.toString("base64"),
                    },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "attachment",
                    role: "standalone",
                    completeness: "unknown",
                    attachment: {
                      delivery: "external_reference",
                      mediaType: "image/png",
                      originalName: "remote.png",
                      externalUri: "https://example.invalid/not-fetched.png",
                    },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "native_other",
                    nativeType: "vendor.telemetry_v9",
                    role: "standalone",
                    contentText: "vendor custom text",
                    completeness: "truncated_by_harness",
                    omittedBytes: 251434,
                    nativePayload: { rawVendorCode: 77 },
                    extraFields: {
                      futureExtensionFlag: true,
                      nestedMeta: { tag: "alpha" },
                    },
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "gap",
                    role: "gap",
                    completeness: "missing_gap",
                    summary: "Simulated stream gap",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "msg_large",
                    role: "final",
                    contentText: largeOutput,
                    completeness: "complete",
                  },
                },
                {
                  method: "turn/usage",
                  event: {
                    kind: "usage",
                    observedAt: "2026-12-13T03:00:00.000Z",
                    provider: "acme",
                    model: "acme/shared-model",
                    tokens: {
                      inputTokens: 10,
                      outputTokens: 5,
                      totalTokens: 15,
                    },
                  },
                },
              ],
              resultText: largeOutput,
            },
          ],
        });

        const invRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "fake",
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
        assert.equal(
          completed.data.observedTarget?.harnessVersion,
          "fake-2.1.0",
        );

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
            "fake-2.1.0",
            `Missing or mismatched harnessVersion on ${entry.entryId} (${entry.kind})`,
          );
        }

        // First-turn usage ledger must also retain non-empty harnessVersion.
        const ledgerRes = await client.v1.sessions[":sessionId"].ledger.$get({
          param: { sessionId: completed.data.sessionId },
        });
        assert.equal(ledgerRes.status, 200);
        const ledger = await ledgerRes.json();
        assert.equal(ledger.items.length, 1);
        assert.equal(ledger.items[0]?.harnessVersion, "fake-2.1.0");

        // Verify parent-child toolCalls.
        const childTool = tx.toolCalls.find(
          (tc) => tc.toolCallId === "tc_child",
        );
        assert.equal(childTool?.parentToolCallId, "tc_parent");
        assert.equal(childTool?.completeness, "truncated_by_harness");
        const parentTool = tx.toolCalls.find(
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
            expectedOutput: { content: "# test repo\n" },
          },
        ]) {
          const tc = tx.toolCalls.find(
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
          assert.equal(inRec.harnessVersion, "fake-2.1.0");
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
          assert.equal(outRec.harnessVersion, "fake-2.1.0");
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
        assert.deepStrictEqual(nativeOtherRec.nativePayload, {
          rawVendorCode: 77,
        });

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
        envCtx.writeFakeConfig({
          harnessVersion: "fake-1.0.0",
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
              matchPrompt: "folding-matrix",
              events: [
                // 1. Equivalent deltas + final -> folds into 1 final entry, 1 blob.
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "eq-item",
                    role: "delta",
                    contentText: "Equiv ",
                    completeness: "unknown",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "eq-item",
                    role: "delta",
                    contentText: "Message",
                    completeness: "unknown",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "eq-item",
                    role: "final",
                    contentText: "Equiv Message",
                    completeness: "complete",
                  },
                },
                // 2. Interleaved delta-only items -> preserved in observed order without mixing.
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "interleave-a",
                    role: "delta",
                    contentText: "A1-",
                    completeness: "unknown",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "thought",
                    nativeItemId: "interleave-b",
                    role: "delta",
                    contentText: "B1-",
                    completeness: "unknown",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "interleave-a",
                    role: "delta",
                    contentText: "A2",
                    completeness: "unknown",
                  },
                },
                // 3. Mismatching delta + final -> both preserved in observed order.
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "mismatch-item",
                    role: "delta",
                    contentText: "draft-text",
                    completeness: "unknown",
                  },
                },
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "mismatch-item",
                    role: "final",
                    contentText: "revised-final-text",
                    completeness: "complete",
                  },
                },
                // 4. Two independent calls with identical payload -> two distinct entryIds & sequences.
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "dup_1",
                    toolName: "echo",
                    status: "completed",
                    completeness: "complete",
                    outputPayload: { same: "payload" },
                  },
                },
                {
                  method: "tool/event",
                  event: {
                    kind: "tool_call",
                    toolCallId: "dup_2",
                    toolName: "echo",
                    status: "completed",
                    completeness: "complete",
                    outputPayload: { same: "payload" },
                  },
                },
              ],
              resultText: "done",
            },
            {
              matchPrompt: "crash-lost",
              crashMidTurn: true,
              observedTarget: {
                harnessVersion: "fake-1.0.0",
                provider: "acme",
                model: "acme/shared-model",
                effort: "high",
              },
              events: [
                {
                  method: "item/event",
                  event: {
                    kind: "transcript_item",
                    itemKind: "assistant_message",
                    nativeItemId: "partial-crash",
                    role: "delta",
                    contentText: "partial before crash",
                    completeness: "partial_interrupted",
                  },
                },
              ],
            },
          ],
        });

        const foldRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "fake",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "folding-matrix",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(foldRes.exitCode, 0);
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
          assert.equal(entry.harnessVersion, "fake-1.0.0");
        }

        // Equivalent item folded into 1 final entry and pruned delta blobs (1 prompt + 1 folded + 3 interleaved + 2 mismatch + 1 shared dup = 8).
        const eqEntries = tx.items.filter((i) => i.nativeItemId === "eq-item");
        assert.equal(eqEntries.length, 1);
        assert.equal(eqEntries[0]?.role, "final");
        assert.equal(tx.uniqueBlobCount, 8);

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
        const dupToolEntries = tx.items.filter(
          (i) => i.toolCallId === "dup_1" || i.toolCallId === "dup_2",
        );
        assert.equal(dupToolEntries.length, 2);
        assert.notEqual(dupToolEntries[0]?.entryId, dupToolEntries[1]?.entryId);
        assert.equal(
          dupToolEntries[0]?.contentBlobHash,
          dupToolEntries[1]?.contentBlobHash,
        );

        // Crash mid-turn settles turn to `lost` while preserving partial delta.
        const crashRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "fake",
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
        const lostDetailRes = await client.v1.sessions[":sessionId"].$get({
          param: { sessionId: crashErr.data.sessionId },
        });
        assert.equal(lostDetailRes.status, 200);
        const lostDetail = await lostDetailRes.json();
        assert.equal(
          lostDetail.session.observedTarget?.harnessVersion,
          "fake-1.0.0",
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
          harnessVersion: "fake-1.0.0",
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
              harness: "fake",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "idempotent-slow",
              requestId: "req-concurrent-1",
            },
          }),
          client.v1.sessions.invoke.$post({
            json: {
              harness: "fake",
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
            harness: "fake",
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
          readFileSync(pathMod.join(process.cwd(), "package.json"), "utf8"),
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
            "fake",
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
            "fake",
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
          harnessVersion: "fake-1.0.0",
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
            harness: "fake",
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
        const preDeliveryStatus = await client.v1.turns[":turnId"].$get({
          param: { turnId: accepted.turn.turnId },
        });
        assert.equal(preDeliveryStatus.status, 200);
        assert.equal((await preDeliveryStatus.json()).turn.status, "running");

        const preDeliveryReplay = await client.v1.sessions.invoke.$post({
          json: {
            harness: "fake",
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
            harness: "fake",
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
            "fake",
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
            harness: "fake",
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
            "fake",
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
            "fake",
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
            harness: "fake",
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
            "fake",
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
