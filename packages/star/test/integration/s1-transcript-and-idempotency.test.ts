import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";

import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

void describe("S1 transcript completeness, folding, and invoke requestId idempotency", () => {
  void it("preserves full transcripts, attachments, parent-child tools, unknown fields, and completeness distinctions while keeping large text out of logs", async (t) => {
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
      assert.equal(completed.data.observedTarget?.harnessVersion, "fake-2.1.0");

      const client = await envCtx.getDaemonClient();
      const txRes = await client.v1.sessions[":sessionId"].transcript.$get({
        param: { sessionId: completed.data.sessionId },
        query: {},
      });
      assert.equal(txRes.status, 200);
      const tx = await txRes.json();

      // Verify parent-child toolCalls.
      const childTool = tx.toolCalls.find((tc) => tc.toolCallId === "tc_child");
      assert.equal(childTool?.parentToolCallId, "tc_parent");
      assert.equal(childTool?.completeness, "truncated_by_harness");
      const parentTool = tx.toolCalls.find(
        (tc) => tc.toolCallId === "tc_parent",
      );
      assert.equal(parentTool?.completeness, "empty");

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
  });

  void it("folds equivalent deltas once, preserves delta-only/interleaved/mismatches/independent calls, and handles crash->lost", async (t) => {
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

      // Equivalent item folded into 1 final entry.
      const eqEntries = tx.items.filter((i) => i.nativeItemId === "eq-item");
      assert.equal(eqEntries.length, 1);
      assert.equal(eqEntries[0]?.role, "final");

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
        readonly data: { readonly sessionId: string; readonly status: string };
      };
      assert.equal(crashErr.data.status, "lost");

      for (const sid of [foldSid, crashErr.data.sessionId]) {
        const closed = await runSourceCliCommand({
          args: ["close", sid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closed.exitCode, 0);
      }
    });
  });

  void it("enforces requestId idempotency across concurrent duplicates, provider conflict, and disconnect recovery", async (t) => {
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
  });
});
