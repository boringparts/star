import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { z } from "zod";

import { CodexAdapter } from "../../src/adapters/codex-adapter.ts";
import { StdioWorkerPool } from "../../src/adapters/jsonrpc-stdio.ts";
import type { HarnessStreamEvent } from "../../src/adapters/types.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
  withPackageTempDir,
} from "../support/codex-test-env.ts";

function writeMockCodexBinary(binDir: string, scriptBody: string): string {
  const binPath = path.join(binDir, "codex");
  writeFileSync(
    binPath,
    `#!${process.execPath} --disable-warning=ExperimentalWarning\n${scriptBody}`,
    "utf8",
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

const statefulMockCodexScript = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

const codexHome = process.env.CODEX_HOME;
const rolloutsDir = path.join(codexHome, "rollouts");
mkdirSync(rolloutsDir, { recursive: true });

let threadSeq = 0;
let turnSeq = 0;
const loadedThreads = new Map();

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function rpcError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
function rolloutPath(tid) {
  return path.join(rolloutsDir, tid + ".json");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome });
    return;
  }
  if (msg.method === "initialized") {
    return;
  }
  if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
    return;
  }
  if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
    return;
  }
  if (msg.method === "model/list") {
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
    return;
  }
  if (msg.method === "account/rateLimits/read") {
    reply(msg.id, {
      rateLimits: {
        limitId: "codex",
        planType: "plus",
        primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1797200000 },
        secondary: null,
      },
    });
    return;
  }
  if (msg.method === "thread/start") {
    threadSeq += 1;
    const tid = "thr_mock_" + String(process.pid) + "_" + String(threadSeq);
    const history = [];
    loadedThreads.set(tid, history);
    writeFileSync(rolloutPath(tid), JSON.stringify(history), "utf8");
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: null,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
    return;
  }
  if (msg.method === "thread/resume") {
    const tid = msg.params.threadId;
    const history = existsSync(rolloutPath(tid))
      ? JSON.parse(readFileSync(rolloutPath(tid), "utf8"))
      : [];
    history.push("RESUMED@" + String(process.pid));
    loadedThreads.set(tid, history);
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: null,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const prompt = msg.params.input?.[0]?.text ?? "";
    if (prompt === "fail-rpc") {
      rpcError(msg.id, -32602, "Simulated invalid turn/start");
      return;
    }
    turnSeq += 1;
    const turnId = "trn_mock_" + String(process.pid) + "_" + String(turnSeq);
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });

    const runScenario = async () => {
      notify("turn/started", {
        threadId: tid,
        turn: { id: turnId, items: [], status: "inProgress" },
      });

      if (prompt.startsWith("wait-file:")) {
        const filePath = prompt.slice("wait-file:".length);
        while (!existsSync(filePath)) {
          await new Promise((r) => setTimeout(r, 15));
        }
      }

      if (prompt === "reroute-and-settings") {
        notify("thread/settings/updated", {
          threadId: tid,
          threadSettings: {
            model: "mock-model",
            modelProvider: "rerouted-provider",
            effort: "low",
          },
        });
        notify("model/rerouted", {
          threadId: tid,
          turnId,
          fromModel: "mock-model",
          toModel: "mock-model-v2",
          reason: "highRiskCyberActivity",
        });
        notify("thread/tokenUsage/updated", {
          threadId: tid,
          turnId,
          tokenUsage: {
            last: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 1, outputTokens: 5, reasoningOutputTokens: 1, totalTokens: 16 },
            total: { inputTokens: 10, cachedInputTokens: 2, cacheWriteInputTokens: 1, outputTokens: 5, reasoningOutputTokens: 1, totalTokens: 16 },
          },
        });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_reroute", type: "agentMessage", text: "Done on rerouted model", phase: "final_answer" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
        return;
      }

      if (prompt === "tool-fold-and-empty-reasoning") {
        // 1. Equivalent outputDelta + final commandExecution
        notify("item/started", {
          threadId: tid,
          turnId,
          item: { id: "cmd_eq", type: "commandExecution", command: "echo hi", cwd: ".", commandActions: [], status: "inProgress" },
        });
        notify("item/commandExecution/outputDelta", { threadId: tid, turnId, itemId: "cmd_eq", delta: "hello " });
        notify("item/commandExecution/outputDelta", { threadId: tid, turnId, itemId: "cmd_eq", delta: "world\\n" });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "cmd_eq", type: "commandExecution", command: "echo hi", cwd: ".", commandActions: [], status: "completed", exitCode: 0, aggregatedOutput: "hello world\\n", durationMs: 4 },
        });

        // 2. Mismatching outputDelta + final commandExecution
        notify("item/started", {
          threadId: tid,
          turnId,
          item: { id: "cmd_diff", type: "commandExecution", command: "echo diff", cwd: ".", commandActions: [], status: "inProgress" },
        });
        notify("item/commandExecution/outputDelta", { threadId: tid, turnId, itemId: "cmd_diff", delta: "partial-stream\\n" });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "cmd_diff", type: "commandExecution", command: "echo diff", cwd: ".", commandActions: [], status: "completed", exitCode: 0, aggregatedOutput: "different-final\\n", durationMs: 3 },
        });

        // 3. Failed command with aggregatedOutput: null -> completeness must be "unknown"
        notify("item/started", {
          threadId: tid,
          turnId,
          item: { id: "cmd_null", type: "commandExecution", command: "denied", cwd: ".", commandActions: [], status: "inProgress" },
        });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "cmd_null", type: "commandExecution", command: "denied", cwd: ".", commandActions: [], status: "failed", exitCode: 1, aggregatedOutput: null, durationMs: 1 },
        });

        // 4. Empty reasoning item with encrypted extension fields
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "rs_empty_mock", type: "reasoning", summary: [], content: [], encrypted_content: "enc_999" },
        });

        notify("turn/completed", {
          threadId: tid,
          turnId,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
        return;
      }

      if (prompt === "not-loaded-preserve") {
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "rs_nl", type: "reasoning", summary: ["Preserved summary"], content: [] },
        });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_nl", type: "agentMessage", text: "Streamed before notLoaded", phase: "commentary" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "notLoaded", status: "completed" },
        });
        return;
      }

      if (prompt === "hang-forever") {
        return;
      }

      const history = loadedThreads.get(tid) ?? [];
      history.push(prompt);
      loadedThreads.set(tid, history);
      writeFileSync(rolloutPath(tid), JSON.stringify(history), "utf8");
      const text = history.join("|");
      notify("item/completed", {
        threadId: tid,
        turnId,
        item: { id: "msg_" + turnId, type: "agentMessage", text, phase: "final_answer" },
      });
      notify("turn/completed", {
        threadId: tid,
        turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
      });
    };

    void runScenario();
  }
});
`;

void describe("CodexAdapter & DaemonCoordinator contract invariants", () => {
  void it("never echoes requested effort on failure and updates observedTarget + records divergence on thread/settings/updated and model/rerouted", async () => {
    await withPackageTempDir("codex-unit-obs-", async (dir) => {
      const binDir = path.join(dir, "bin");
      const homeDir = path.join(dir, "home");
      const codexHome = path.join(dir, "codex-home");
      const stateDir = path.join(dir, "state");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      writeMockCodexBinary(binDir, statefulMockCodexScript);

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        STAR_STATE_DIR: stateDir,
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "mcode"]),
          dir,
        ),
        CODEX_HOME: codexHome,
      });
      const pool = new StdioWorkerPool();
      const adapter = new CodexAdapter({ daemonEnv: env, pool });

      try {
        // 1. Failed turn/start must not echo caller's requested effort.
        const failEvents: HarnessStreamEvent[] = [];
        const failOutcome = await adapter.runTurn(
          {
            sessionId: "ses_fail_eff",
            turnId: "trn_fail_eff",
            target: { harness: "codex", model: "mock-model", effort: "high" },
            prompt: "fail-rpc",
            cwd: dir,
            tracingEnabled: false,
          },
          (ev) => failEvents.push(ev),
        );
        assert.equal(failOutcome.status, "failed");
        assert.equal(failOutcome.observedTarget?.effort, undefined);
        assert.ok(
          failEvents.every(
            (ev) =>
              ev.kind !== "observed_target" ||
              ev.observedTarget.effort === undefined,
          ),
        );
      } finally {
        await pool.shutdownAll();
      }

      // 2. Through DaemonCoordinator + StarStorage: thread/settings/updated (without turnId)
      //    and model/rerouted update observedTarget in SQLite and record divergence + trace.
      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-unit",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: { ...env, STAR_TRACE: "1" },
        dbInitMs: 1,
      });
      try {
        // Temporarily override PATH-discovered codex inside coordinator by passing env with binDir
        const inv = await coordinator.invoke({
          harness: "codex",
          model: "mock-model",
          effort: "high",
          workspace: "inherit",
          cwd: dir,
          prompt: "reroute-and-settings",
        });
        assert.equal(inv.ok, true);
        if (!inv.ok) return;

        const waited = await coordinator.waitForTurns({
          targets: [inv.body.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waited.ok, true);
        if (!waited.ok) return;
        assert.equal(waited.body.turns[0]?.status, "completed");
        assert.deepStrictEqual(waited.body.turns[0]?.observedTarget, {
          harnessVersion: "0.177.0",
          provider: "rerouted-provider",
          model: "mock-model-v2",
          effort: "low",
          nativeSessionId:
            waited.body.turns[0]?.observedTarget?.nativeSessionId,
        });

        const detail = await coordinator.getSessionStatusLive(
          inv.body.session.sessionId,
        );
        assert.equal(detail?.session.observedTarget?.model, "mock-model-v2");
        assert.equal(detail?.session.observedTarget?.effort, "low");
        assert.equal(
          detail?.session.observedTarget?.provider,
          "rerouted-provider",
        );

        const txOutcome = coordinator.listSessionTranscriptChecked(
          inv.body.session.sessionId,
          {},
        );
        assert.equal(txOutcome.ok, true);
        if (!txOutcome.ok) return;
        const tx = txOutcome.body;
        const divergenceEntries = tx.items.filter(
          (item) =>
            item.kind === "native_other" &&
            (item.nativeType === "thread/settings/updated" ||
              item.nativeType === "model/rerouted"),
        );
        assert.equal(divergenceEntries.length, 2);
        const rerouteOutcome = coordinator.getTranscriptRecordChecked(
          divergenceEntries[1]!.entryId,
        );
        assert.equal(rerouteOutcome.ok, true);
        if (!rerouteOutcome.ok) return;
        const rerouteRecord = z
          .looseObject({
            targetDivergence: z.boolean().optional(),
            toModel: z.string().optional(),
          })
          .parse(rerouteOutcome.body);
        assert.equal(rerouteRecord.targetDivergence, true);
        assert.equal(rerouteRecord.toModel, "mock-model-v2");

        const ledger = coordinator.listSessionLedgerChecked(
          inv.body.session.sessionId,
          {},
        );
        assert.equal(ledger.ok, true);
        if (!ledger.ok) return;
        assert.equal(ledger.body.items[0]?.model, "mock-model-v2");

        const diag = await coordinator.getDiagnostics({ cwd: dir });
        assert.ok(
          diag.traceEventCount !== undefined && diag.traceEventCount >= 2,
        );
      } finally {
        await coordinator.shutdown();
      }
    });
  });

  void it("invalidates stale worker thread cache across concurrent sessions so thread/resume is never skipped", async () => {
    await withPackageTempDir("codex-unit-pool-race-", async (dir) => {
      const binDir = path.join(dir, "bin");
      const homeDir = path.join(dir, "home");
      const codexHome = path.join(dir, "codex-home");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      writeMockCodexBinary(binDir, statefulMockCodexScript);

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        STAR_STATE_DIR: path.join(dir, "state"),
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "mcode"]),
          dir,
        ),
        CODEX_HOME: codexHome,
      });
      const pool = new StdioWorkerPool();
      const adapter = new CodexAdapter({
        daemonEnv: env,
        pool,
        allowMultiplexIfSessionOwned: false,
      });

      try {
        // Step 1: Session A turn 1 on worker_1
        let w1Id = "";
        const s1t1 = await adapter.runTurn(
          {
            sessionId: "ses_a",
            turnId: "trn_a_1",
            target: { harness: "codex", model: "mock-model" },
            prompt: "TURN1_CTX",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            w1Id = w.workerId;
          },
        );
        assert.equal(s1t1.status, "completed");
        const s1NativeId = s1t1.observedTarget?.nativeSessionId;
        assert.ok(s1NativeId !== undefined);

        // Step 2: Session B occupies worker_1 while Session A runs turn 2 on worker_2 (must thread/resume)
        const sesBGate = path.join(dir, "release-b.flag");
        let s2WorkerId = "";
        const s2Promise = adapter.runTurn(
          {
            sessionId: "ses_b",
            turnId: "trn_b_1",
            target: { harness: "codex", model: "mock-model" },
            prompt: `wait-file:${sesBGate}`,
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            s2WorkerId = w.workerId;
          },
        );
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(s2WorkerId, w1Id);

        let w2Id = "";
        const s1t2 = await adapter.runTurn(
          {
            sessionId: "ses_a",
            turnId: "trn_a_2",
            nativeSessionId: s1NativeId,
            target: { harness: "codex", model: "mock-model" },
            prompt: "TURN2_CTX",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            w2Id = w.workerId;
          },
        );
        assert.equal(s1t2.status, "completed");
        assert.notEqual(w2Id, w1Id);
        assert.ok(s1t2.resultText?.includes("RESUMED@"));
        assert.ok(s1t2.resultText?.includes("TURN2_CTX"));

        // Release Session B so both worker_1 and worker_2 are idle
        writeFileSync(sesBGate, "go", "utf8");
        const s2Out = await s2Promise;
        assert.equal(s2Out.status, "completed");

        // Step 3a: Both workers idle -> acquireWorker prefers latest worker (worker_2) and retains turn 2 context
        let w3Id = "";
        const s1t3 = await adapter.runTurn(
          {
            sessionId: "ses_a",
            turnId: "trn_a_3",
            nativeSessionId: s1NativeId,
            target: { harness: "codex", model: "mock-model" },
            prompt: "TURN3_CTX",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            w3Id = w.workerId;
          },
        );
        assert.equal(s1t3.status, "completed");
        assert.equal(w3Id, w2Id);
        assert.ok(s1t3.resultText?.includes("TURN1_CTX"));
        assert.ok(s1t3.resultText?.includes("TURN2_CTX"));
        assert.ok(s1t3.resultText?.includes("TURN3_CTX"));

        // Step 3b: Now occupy worker_1 with Session B, occupy worker_2 with Session C, release Session B so worker_1 is idle while worker_2 is busy ->
        // Session A turn 4 MUST fall back to worker_1 AND execute thread/resume (never skip!)
        const sesBGate2 = path.join(dir, "release-b-2.flag");
        let s2bWorkerId = "";
        const s2bPromise = adapter.runTurn(
          {
            sessionId: "ses_b",
            turnId: "trn_b_2",
            nativeSessionId: s2Out.observedTarget?.nativeSessionId,
            target: { harness: "codex", model: "mock-model" },
            prompt: `wait-file:${sesBGate2}`,
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            s2bWorkerId = w.workerId;
          },
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(s2bWorkerId, w1Id);

        const sesCGate = path.join(dir, "release-c.flag");
        let s3WorkerId = "";
        const s3Promise = adapter.runTurn(
          {
            sessionId: "ses_c",
            turnId: "trn_c_1",
            target: { harness: "codex", model: "mock-model" },
            prompt: `wait-file:${sesCGate}`,
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            s3WorkerId = w.workerId;
          },
        );
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(s3WorkerId, w2Id);

        writeFileSync(sesBGate2, "go", "utf8");
        await s2bPromise;

        let w4Id = "";
        const s1t4 = await adapter.runTurn(
          {
            sessionId: "ses_a",
            turnId: "trn_a_4",
            nativeSessionId: s1NativeId,
            target: { harness: "codex", model: "mock-model" },
            prompt: "TURN4_CTX",
            cwd: dir,
            tracingEnabled: false,
          },
          () => {},
          (w) => {
            w4Id = w.workerId;
          },
        );
        writeFileSync(sesCGate, "go", "utf8");
        await s3Promise;

        assert.equal(s1t4.status, "completed");
        assert.equal(w4Id, w1Id);
        assert.ok(s1t4.resultText?.includes("TURN1_CTX"));
        assert.ok(s1t4.resultText?.includes("TURN2_CTX"));
        assert.ok(s1t4.resultText?.includes("TURN3_CTX"));
        assert.ok(s1t4.resultText?.includes("TURN4_CTX"));
      } finally {
        await pool.shutdownAll();
      }
    });
  });

  void it("folds equivalent commandExecution outputDelta, retains mismatches/empty reasoning/notLoaded items, falls back PWD in probeQuota, and drains shutdown", async () => {
    await withPackageTempDir("codex-unit-fold-", async (dir) => {
      const binDir = path.join(dir, "bin");
      const homeDir = path.join(dir, "home");
      const codexHome = path.join(dir, "codex-home");
      const stateDir = path.join(dir, "state");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(codexHome, { recursive: true });
      mkdirSync(stateDir, { recursive: true });
      writeMockCodexBinary(binDir, statefulMockCodexScript);

      const env = sanitizeIsolatedBaseEnv(process.env, {
        HOME: homeDir,
        MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
        STAR_STATE_DIR: stateDir,
        PATH: buildIsolatedPathWithoutHarnesses(
          `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          new Set(["agy", "mcode"]),
          dir,
        ),
        CODEX_HOME: codexHome,
        PWD: path.join(dir, "deleted-nonexistent-cwd"),
      });

      // probeQuota succeeds even when PWD does not exist
      const quotaPool = new StdioWorkerPool();
      const quotaAdapter = new CodexAdapter({
        daemonEnv: env,
        pool: quotaPool,
      });
      const quota = await quotaAdapter.probeQuota();
      assert.ok(quota !== undefined);
      assert.equal(quota.windows.length, 1);
      assert.equal(quota.windows[0]?.windowDurationMins, 300);

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.sqlite"),
        stateDir,
        nodeId: "node-fold",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: { ...env },
        dbInitMs: 1,
      });

      try {
        // 1. Tool folding + mismatch + null output + empty reasoning
        const inv1 = await coordinator.invoke({
          harness: "codex",
          model: "mock-model",
          workspace: "inherit",
          cwd: dir,
          prompt: "tool-fold-and-empty-reasoning",
        });
        assert.equal(inv1.ok, true);
        if (!inv1.ok) return;

        const w1 = await coordinator.waitForTurns({
          targets: [inv1.body.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(w1.ok, true);
        if (!w1.ok) return;
        assert.equal(w1.body.turns[0]?.status, "completed");

        const tx1Outcome = coordinator.listSessionTranscriptChecked(
          inv1.body.session.sessionId,
          {},
        );
        const tools1Outcome = coordinator.listSessionToolCallsChecked(
          inv1.body.session.sessionId,
          {},
        );
        assert.equal(tx1Outcome.ok, true);
        assert.equal(tools1Outcome.ok, true);
        if (!tx1Outcome.ok || !tools1Outcome.ok) return;
        const tx1 = {
          ...tx1Outcome.body,
          toolCalls: tools1Outcome.body.items,
        };

        // cmd_eq: 2 deltas + final collapsed into 1 final output entry (plus 1 input entry)
        const eqEntries = tx1.items.filter((i) => i.nativeItemId === "cmd_eq");
        assert.equal(eqEntries.length, 2);
        assert.deepStrictEqual(
          eqEntries.map((i) => i.role),
          ["standalone", "final"],
        );
        assert.equal(eqEntries[1]?.nativeType, "commandExecution");
        const eqFinalOutcome = coordinator.getTranscriptRecordChecked(
          eqEntries[1].entryId,
        );
        assert.equal(eqFinalOutcome.ok, true);
        if (!eqFinalOutcome.ok) return;
        const eqFinalRec = z
          .looseObject({
            contentText: z.string().optional(),
            starFoldMetadata: z
              .object({
                deltaCount: z.number().optional(),
                firstObservedAt: z.string().optional(),
                lastObservedAt: z.string().optional(),
                collapsedDeltaEntryIds: z.array(z.string()).optional(),
              })
              .optional(),
            nativePayload: z
              .object({
                exitCode: z.number().optional(),
              })
              .optional(),
          })
          .parse(eqFinalOutcome.body);
        assert.equal(eqFinalRec.contentText, "hello world\n");
        const foldMeta = eqFinalRec.starFoldMetadata;
        assert.equal(foldMeta?.deltaCount, 2);
        assert.equal(typeof foldMeta?.firstObservedAt, "string");
        assert.equal(typeof foldMeta?.lastObservedAt, "string");
        assert.equal(foldMeta?.collapsedDeltaEntryIds?.length, 2);
        assert.equal(eqFinalRec.nativePayload?.exitCode, 0);

        // cmd_diff: mismatch keeps input + delta + final
        const diffEntries = tx1.items.filter(
          (i) => i.nativeItemId === "cmd_diff",
        );
        assert.deepStrictEqual(
          diffEntries.map((i) => i.role),
          ["standalone", "delta", "final"],
        );

        // cmd_null: completeness unknown
        const nullTool = tx1.toolCalls.find(
          (tc) => tc.toolCallId === "cmd_null",
        );
        assert.equal(nullTool?.completeness, "unknown");
        const nullOutEntry = tx1.items.find(
          (i) => i.entryId === nullTool?.outputEntryId,
        );
        assert.equal(nullOutEntry?.completeness, "unknown");
        assert.equal(nullOutEntry?.nativeType, "commandExecution");
        assert.equal(nullOutEntry?.nativeItemId, "cmd_null");

        // rs_empty_mock: preserved with completeness empty + extraFields
        const emptyReasonIdx = tx1.items.find(
          (i) => i.nativeItemId === "rs_empty_mock",
        );
        assert.ok(emptyReasonIdx !== undefined);
        assert.equal(emptyReasonIdx.kind, "thought");
        assert.equal(emptyReasonIdx.completeness, "empty");
        const emptyReasonOutcome = coordinator.getTranscriptRecordChecked(
          emptyReasonIdx.entryId,
        );
        assert.equal(emptyReasonOutcome.ok, true);
        const emptyReasonRec = emptyReasonOutcome.ok
          ? emptyReasonOutcome.body
          : undefined;
        assert.equal(
          (emptyReasonRec as Record<string, unknown> | undefined)
            ?.encrypted_content,
          "enc_999",
        );

        // 2. itemsView: "notLoaded" preserves streamed items
        const inv2 = await coordinator.invoke({
          harness: "codex",
          model: "mock-model",
          workspace: "inherit",
          cwd: dir,
          prompt: "not-loaded-preserve",
        });
        assert.equal(inv2.ok, true);
        if (!inv2.ok) return;
        const w2 = await coordinator.waitForTurns({
          targets: [inv2.body.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(w2.ok, true);
        const tx2Outcome = coordinator.listSessionTranscriptChecked(
          inv2.body.session.sessionId,
          {},
        );
        assert.equal(tx2Outcome.ok, true);
        if (!tx2Outcome.ok) return;
        const tx2 = tx2Outcome.body;
        assert.ok(tx2.items.some((i) => i.nativeItemId === "rs_nl"));
        assert.ok(tx2.items.some((i) => i.nativeItemId === "msg_nl"));

        // 3. shutdown() while a turn is inflight drains settleTurn before closing SQLite
        const invHang = await coordinator.invoke({
          harness: "codex",
          model: "mock-model",
          workspace: "inherit",
          cwd: dir,
          prompt: "hang-forever",
        });
        assert.equal(invHang.ok, true);
        await new Promise((r) => setTimeout(r, 120));
      } finally {
        await coordinator.shutdown();
      }
    });
  });

  void it("recovers completed, interrupted, and failed turn outcomes via thread/read only when completedAt is non-null", async () => {
    await withPackageTempDir("codex-recover-outcome-", async (dir) => {
      const binDir = path.join(dir, "bin");
      const codexHome = path.join(dir, "codex-home");
      const stateFile = path.join(dir, "threads.json");
      mkdirSync(binDir, { recursive: true });
      mkdirSync(codexHome, { recursive: true });

      writeFileSync(
        stateFile,
        JSON.stringify({
          thr_inprogress: {
            id: "thr_inprogress",
            cliVersion: "0.177.0",
            cwd: dir,
            modelProvider: "mock",
            turns: [
              {
                id: "trn_ip",
                status: "inProgress",
                completedAt: null,
                durationMs: null,
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "still running" }],
                  },
                ],
              },
            ],
          },
          thr_unclosed_rollout: {
            id: "thr_unclosed_rollout",
            cliVersion: "0.177.0",
            cwd: dir,
            modelProvider: "mock",
            turns: [
              {
                id: "trn_unclosed",
                status: "interrupted",
                completedAt: null,
                durationMs: null,
                error: null,
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "crashed mid-turn" }],
                  },
                ],
              },
            ],
          },
          thr_completed: {
            id: "thr_completed",
            cliVersion: "0.177.0",
            cwd: dir,
            modelProvider: "mock",
            turns: [
              {
                id: "trn_done",
                status: "completed",
                completedAt: 1_797_218_055,
                durationMs: 43,
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "finish after crash" }],
                  },
                  {
                    id: "a1",
                    type: "agentMessage",
                    phase: "commentary",
                    text: "Checking...",
                  },
                  {
                    id: "a2",
                    type: "agentMessage",
                    phase: "final_answer",
                    text: "Recovered final answer",
                  },
                ],
              },
            ],
          },
          thr_interrupted: {
            id: "thr_interrupted",
            cliVersion: "0.177.0",
            cwd: dir,
            modelProvider: "mock",
            turns: [
              {
                id: "trn_int",
                status: "interrupted",
                completedAt: 1_797_218_056,
                durationMs: 9,
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "cancel me" }],
                  },
                ],
              },
            ],
          },
          thr_failed: {
            id: "thr_failed",
            cliVersion: "0.177.0",
            cwd: dir,
            modelProvider: "mock",
            turns: [
              {
                id: "trn_fail",
                status: "failed",
                completedAt: 1_797_218_057,
                durationMs: 40,
                error: {
                  message: "Upstream rate limit hit",
                  codexErrorInfo: "usageLimitExceeded",
                },
                items: [
                  {
                    id: "u1",
                    type: "userMessage",
                    content: [{ type: "text", text: "fail me" }],
                  },
                ],
              },
            ],
          },
        }),
        "utf8",
      );

      writeMockCodexBinary(
        binDir,
        `
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const statePath = ${JSON.stringify(stateFile)};
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function rpcError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");
}
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/read") {
    const threads = JSON.parse(readFileSync(statePath, "utf8"));
    const thread = threads[msg.params.threadId];
    if (!thread) {
      rpcError(msg.id, -32600, "thread not found");
      return;
    }
    reply(msg.id, { thread });
    return;
  }
});
`,
      );

      const sanitized = buildIsolatedPathWithoutHarnesses(
        process.env.PATH,
        new Set(["codex"]),
        dir,
      );
      const daemonEnv = sanitizeIsolatedBaseEnv(process.env, {
        HOME: dir,
        CODEX_HOME: codexHome,
        PATH: [binDir, ...(sanitized ? [sanitized] : [])].join(path.delimiter),
      });

      const pool = new StdioWorkerPool();
      const adapter = new CodexAdapter({ daemonEnv, pool });
      try {
        assert.equal(typeof adapter.recoverTurnOutcome, "function");
        const inProgress = await adapter.recoverTurnOutcome({
          sessionId: "ses_1",
          turnId: "trn_1",
          turnSeq: 1,
          nativeSessionId: "thr_inprogress",
          nativeTurnId: "trn_ip",
          promptText: "still running",
          cwd: dir,
        });
        assert.equal(inProgress, undefined);

        const unclosedRollout = await adapter.recoverTurnOutcome({
          sessionId: "ses_1b",
          turnId: "trn_1b",
          turnSeq: 1,
          nativeSessionId: "thr_unclosed_rollout",
          nativeTurnId: "trn_unclosed",
          promptText: "crashed mid-turn",
          cwd: dir,
        });
        assert.equal(unclosedRollout, undefined);

        const missingThread = await adapter.recoverTurnOutcome({
          sessionId: "ses_2",
          turnId: "trn_2",
          turnSeq: 1,
          nativeSessionId: "thr_nonexistent",
          promptText: "missing",
          cwd: dir,
        });
        assert.equal(missingThread, undefined);

        const completed = await adapter.recoverTurnOutcome({
          sessionId: "ses_3",
          turnId: "trn_3",
          turnSeq: 1,
          nativeSessionId: "thr_completed",
          nativeTurnId: "trn_done",
          promptText: "finish after crash",
          cwd: dir,
        });
        assert.equal(completed?.status, "completed");
        assert.equal(completed?.resultText, "Recovered final answer");
        assert.equal(completed?.nativeContextRecoverable, true);

        // Without nativeTurnId, matches by turnSeq + promptText, and rejects mismatched promptText!
        const matchedBySeq = await adapter.recoverTurnOutcome({
          sessionId: "ses_3",
          turnId: "trn_3",
          turnSeq: 1,
          nativeSessionId: "thr_completed",
          promptText: "finish after crash",
          cwd: dir,
        });
        assert.equal(matchedBySeq?.status, "completed");
        assert.equal(matchedBySeq?.resultText, "Recovered final answer");

        const mismatchedPrompt = await adapter.recoverTurnOutcome({
          sessionId: "ses_3",
          turnId: "trn_3",
          turnSeq: 1,
          nativeSessionId: "thr_completed",
          promptText: "different prompt",
          cwd: dir,
        });
        assert.equal(mismatchedPrompt, undefined);

        const interrupted = await adapter.recoverTurnOutcome({
          sessionId: "ses_4",
          turnId: "trn_4",
          turnSeq: 1,
          nativeSessionId: "thr_interrupted",
          nativeTurnId: "trn_int",
          promptText: "cancel me",
          cwd: dir,
        });
        assert.equal(interrupted?.status, "interrupted");
        assert.equal(interrupted?.error?.code, "interrupted");

        const failed = await adapter.recoverTurnOutcome({
          sessionId: "ses_5",
          turnId: "trn_5",
          turnSeq: 1,
          nativeSessionId: "thr_failed",
          nativeTurnId: "trn_fail",
          promptText: "fail me",
          cwd: dir,
        });
        assert.equal(failed?.status, "failed");
        assert.equal(failed?.error?.code, "rate_limited");
      } finally {
        await pool.shutdownAll();
      }
    });
  });

  void it(
    "protects workspace during codex dispatch_ack_timeout, keeps ownership before write, blocks send/close/gc, settles once on late result, and blocks lost while pgid tool writes",
    { timeout: 30_000 },
    async () => {
      await withPackageTempDir("codex-dispatch-uncertain-", async (dir) => {
        const binDir = path.join(dir, "bin");
        const homeDir = path.join(dir, "home");
        const codexHome = path.join(dir, "codex-home");
        const stateDir = path.join(dir, "state");
        const worktreesDir = path.join(dir, "worktrees");
        const repoDir = path.join(dir, "repo");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(codexHome, { recursive: true });
        mkdirSync(stateDir, { recursive: true });
        mkdirSync(worktreesDir, { recursive: true });
        mkdirSync(repoDir, { recursive: true });

        execFileSync("git", ["init", "-q"], { cwd: repoDir });
        execFileSync("git", ["config", "user.email", "t@star.local"], {
          cwd: repoDir,
        });
        execFileSync("git", ["config", "user.name", "Star Test"], {
          cwd: repoDir,
        });
        writeFileSync(
          path.join(repoDir, "README.md"),
          "# codex repo\n",
          "utf8",
        );
        execFileSync("git", ["add", "README.md"], { cwd: repoDir });
        execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

        const turnStartLogPath = path.join(dir, "turn-start-count.log");
        const releaseGatePath = path.join(dir, "release-late-ack.gate");
        const grandchildPidPath = path.join(dir, "grandchild-tool.pid");
        const grandchildGatePath = path.join(dir, "grandchild-tool.gate");

        writeMockCodexBinary(
          binDir,
          `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";

const turnStartLogPath = ${JSON.stringify(turnStartLogPath)};
const releaseGatePath = ${JSON.stringify(releaseGatePath)};
const grandchildPidPath = ${JSON.stringify(grandchildPidPath)};
const grandchildGatePath = ${JSON.stringify(grandchildGatePath)};

let threadSeq = 0;
let turnSeq = 0;

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function rpcError(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
    return;
  }
  if (msg.method === "initialized") return;
  if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
    return;
  }
  if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "mock" }, origins: {} });
    return;
  }
  if (msg.method === "model/list") {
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
    return;
  }
  if (msg.method === "thread/start") {
    threadSeq += 1;
    const tid = "thr_uc_" + String(process.pid) + "_" + String(threadSeq);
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
    return;
  }
  if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const cwd = msg.params.cwd;
    const prompt = msg.params.input?.[0]?.text ?? "";
    appendFileSync(turnStartLogPath, prompt + "\\n", "utf8");

    if (prompt === "explicit-reject") {
      rpcError(msg.id, -32602, "Explicit invalid turn/start rejection");
      return;
    }

    turnSeq += 1;
    const turnId = "trn_uc_" + String(process.pid) + "_" + String(turnSeq);

    if (prompt === "crash-with-live-tool") {
      const toolTarget = path.join(cwd, "tool-bg-output.txt");
      const child = spawn(
        process.execPath,
        [
          "-e",
          "const fs = require('fs'); let i = 0; const iv = setInterval(() => { i += 1; fs.appendFileSync(process.argv[1], 'tick:' + i + ';'); if (fs.existsSync(process.argv[2])) { clearInterval(iv); process.exit(0); } }, 25);",
          toolTarget,
          grandchildGatePath,
        ],
        { stdio: "ignore" },
      );
      writeFileSync(grandchildPidPath, String(child.pid), "utf8");
      setTimeout(() => process.exit(1), 80);
      return;
    }

    // Delayed ACK scenario: omit turn/start reply until gate file exists, continuously write workspace file.
    const progressFile = path.join(cwd, "codex-progress.txt");
    let count = 0;
    const writer = setInterval(() => {
      count += 1;
      appendFileSync(progressFile, "write-" + String(count) + "\\n", "utf8");
      if (existsSync(releaseGatePath)) {
        clearInterval(writer);
        reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
        notify("turn/started", {
          threadId: tid,
          turn: { id: turnId, items: [], status: "inProgress" },
        });
        notify("model/rerouted", {
          threadId: tid,
          turnId,
          fromModel: "mock-model",
          toModel: "mock-model-v2",
          reason: "highRiskCyberActivity",
        });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_late", type: "agentMessage", text: "Late ACK settled cleanly", phase: "final_answer" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
      }
    }, 30);
    return;
  }
});
`,
        );

        const env = sanitizeIsolatedBaseEnv(process.env, {
          HOME: homeDir,
          MINIMAX_DATA_DIR: path.join(dir, "minimax-data"),
          STAR_STATE_DIR: stateDir,
          STAR_WORKTREES_DIR: worktreesDir,
          PATH: buildIsolatedPathWithoutHarnesses(
            `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
            new Set(["agy", "mcode", "opencode"]),
            dir,
          ),
          CODEX_HOME: codexHome,
        });

        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.sqlite"),
          stateDir,
          nodeId: "node-codex-contract",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: env,
          dbInitMs: 1,
          dispatchAckTimeoutMs: 250,
        });

        try {
          // 1. Explicit pre-execution rejection settles normally as `failed` (NOT unknown).
          const rejected = await coordinator.invoke({
            harness: "codex",
            model: "mock-model",
            effort: "high",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "explicit-reject",
          });
          assert.equal(rejected.ok, true);
          if (!rejected.ok) return;
          const waitRejected = await coordinator.waitForTurns({
            targets: [rejected.body.turn.turnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitRejected.ok, true);
          if (!waitRejected.ok) return;
          assert.equal(waitRejected.body.satisfied, true);
          assert.equal(waitRejected.body.turns[0]?.status, "failed");
          assert.deepStrictEqual(waitRejected.body.unknownTurnIds, []);

          // 2. Delayed turn/start ACK in isolated worktree: becomes `unknown`, blocks send/close/gc while writing file, then settles ONCE on late result!
          const delayedInv = await coordinator.invoke({
            harness: "codex",
            model: "mock-model",
            effort: "high",
            workspace: "worktree",
            cwd: repoDir,
            prompt: "delay-ack-and-write",
          });
          assert.equal(delayedInv.ok, true);
          if (!delayedInv.ok) return;
          const delayedSessionId = delayedInv.body.session.sessionId;
          const delayedTurnId = delayedInv.body.turn.turnId;
          const wtPath = delayedInv.body.session.workspace.worktreePath!;

          // Wait should return IMMEDIATELY with satisfied=false, unknownTurnIds=[delayedTurnId]!
          const waitUnknown = await coordinator.waitForTurns({
            targets: [delayedTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitUnknown.ok, true);
          if (!waitUnknown.ok) return;
          assert.equal(waitUnknown.body.satisfied, false);
          assert.deepStrictEqual(waitUnknown.body.unknownTurnIds, [
            delayedTurnId,
          ]);
          assert.equal(waitUnknown.body.turns[0]?.status, "unknown");
          assert.ok(
            waitUnknown.body.unknownReasons?.[delayedTurnId] !== undefined,
          );

          // Ownership evidence (workerPid, workerPgid, workerStartTicks, nativeSessionId) & dispatchState='uncertain' must be persisted!
          const ownership = storage.getTurnOwnership(delayedTurnId);
          assert.ok(
            ownership?.workerPid !== undefined && ownership.workerPid > 0,
          );
          if (process.platform !== "win32") {
            assert.ok(
              ownership?.workerPgid !== undefined && ownership.workerPgid > 0,
            );
          }
          if (process.platform === "linux") {
            assert.ok(ownership?.workerStartTicks !== undefined);
          }
          assert.ok(ownership?.nativeSessionId !== undefined);
          assert.equal(ownership?.dispatchState, "uncertain");
          assert.equal(ownership?.unknownReason, "dispatch_ack_timeout");

          // Verify workspace file is actually still changing while status is unknown!
          const progressPath = path.join(wtPath, "codex-progress.txt");
          while (!existsSync(progressPath)) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const snap1 = readFileSync(progressPath, "utf8");
          let snap2 = snap1;
          const writeDeadline = Date.now() + 1000;
          while (snap2 === snap1 && Date.now() < writeDeadline) {
            await new Promise((r) => setTimeout(r, 25));
            snap2 = readFileSync(progressPath, "utf8");
          }
          assert.notEqual(
            snap2,
            snap1,
            "Workspace file must still be actively updated while protected as unknown",
          );

          // Follow-up send, normal close, and gc MUST ALL block/retain while unknown!
          const sendBlocked = await coordinator.sendTurn(delayedSessionId, {
            prompt: "concurrent-turn-must-block",
          });
          assert.equal(sendBlocked.ok, false);
          if (!sendBlocked.ok) {
            assert.equal(sendBlocked.error.status, 409);
          }

          const closeBlocked = await coordinator.closeSession(delayedSessionId);
          assert.equal(closeBlocked.ok, false);
          if (!closeBlocked.ok) {
            assert.equal(closeBlocked.error.status, 409);
          }

          const gcRetained = await coordinator.runGcOutcome();
          assert.equal(gcRetained.ok, true);
          if (!gcRetained.ok) return;
          assert.equal(
            gcRetained.body.removedWorktreePaths.includes(wtPath),
            false,
          );
          assert.equal(existsSync(wtPath), true);

          // Release delayed turn/start ACK + completion -> settles ONCE cleanly!
          writeFileSync(releaseGatePath, "release\n", "utf8");
          const lateDeadline = Date.now() + 3000;
          while (Date.now() < lateDeadline) {
            const detail = await coordinator.getTurnStatusLive(delayedTurnId);
            if (detail?.turn.status === "completed") {
              break;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          const waitSettled = await coordinator.waitForTurns({
            targets: [delayedTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitSettled.ok, true);
          if (!waitSettled.ok) return;
          assert.equal(waitSettled.body.satisfied, true);
          assert.deepStrictEqual(waitSettled.body.unknownTurnIds, []);
          const finalTurn = waitSettled.body.turns[0]!;
          assert.equal(finalTurn.status, "completed");
          assert.equal(finalTurn.resultText, "Late ACK settled cleanly");
          assert.equal(finalTurn.hasTranscriptGap, true);
          assert.equal(finalTurn.observedTarget?.model, "mock-model-v2");
          assert.equal(
            finalTurn.targetDivergence?.reason,
            "model_and_effort_changed",
          );

          // Verify single settlement & single dispatch (no auto-retry).
          const milestones = storage.getMilestones(delayedSessionId, {});
          const terminalMilestones = milestones.filter(
            (m) =>
              m.turnId === delayedTurnId &&
              m.kind === "turn.status_changed" &&
              m.turnStatus === "completed",
          );
          assert.equal(terminalMilestones.length, 1);
          assert.equal(terminalMilestones[0]?.completeness, "missing_gap");
          const sentPrompts = readFileSync(turnStartLogPath, "utf8")
            .trim()
            .split("\n");
          assert.equal(
            sentPrompts.filter((p) => p === "delay-ack-and-write").length,
            1,
            "Must never implicitly retry turn/start",
          );

          // Clean close now succeeds (worktree retained safely due to dirty file).
          const closeFinal = await coordinator.closeSession(delayedSessionId, {
            keepWorktree: true,
          });
          assert.equal(closeFinal.ok, true);

          // 3. Worker exits while grandchild tool in -pgid is still alive writing workspace -> stays `unknown` until tool exits!
          const liveToolInv = await coordinator.invoke({
            harness: "codex",
            model: "mock-model",
            effort: "high",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "crash-with-live-tool",
          });
          assert.equal(liveToolInv.ok, true);
          if (!liveToolInv.ok) return;
          const liveToolTurnId = liveToolInv.body.turn.turnId;

          const waitWhileToolWrites = await coordinator.waitForTurns({
            targets: [liveToolTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitWhileToolWrites.ok, true);
          if (!waitWhileToolWrites.ok) return;
          assert.equal(waitWhileToolWrites.body.satisfied, false);
          assert.deepStrictEqual(waitWhileToolWrites.body.unknownTurnIds, [
            liveToolTurnId,
          ]);

          // Even after worker leader PID exited, grandchild tool in -pgid is still writing -> status MUST remain unknown!
          await new Promise((r) => setTimeout(r, 150));
          const liveStatus =
            await coordinator.getTurnStatusLive(liveToolTurnId);
          assert.equal(liveStatus?.turn.status, "unknown");
          const gcPid = Number(readFileSync(grandchildPidPath, "utf8").trim());
          assert.doesNotThrow(() => process.kill(gcPid, 0));

          // Release grandchild tool -> exits -> auto-reverifies cleanly to `lost`!
          writeFileSync(grandchildGatePath, "stop\n", "utf8");
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            try {
              process.kill(gcPid, 0);
              await new Promise((r) => setTimeout(r, 25));
            } catch {
              break;
            }
          }
          const waitAfterToolExit = await coordinator.waitForTurns({
            targets: [liveToolTurnId],
            mode: "all",
            timeoutMs: 5000,
          });
          assert.equal(waitAfterToolExit.ok, true);
          if (!waitAfterToolExit.ok) return;
          assert.equal(waitAfterToolExit.body.satisfied, true);
          assert.equal(waitAfterToolExit.body.turns[0]?.status, "lost");
        } finally {
          writeFileSync(releaseGatePath, "release\n", "utf8");
          writeFileSync(grandchildGatePath, "stop\n", "utf8");
          await coordinator.shutdown();
        }
      });
    },
  );

  void it(
    "does not misclassify Codex turns streaming turn/started or item/* before delayed turn/start response as dispatch_ack_timeout",
    { timeout: 15_000 },
    async () => {
      await withPackageTempDir("codex-stream-before-ack-", async (dir) => {
        const binDir = path.join(dir, "bin");
        const homeDir = path.join(dir, "home");
        const codexHome = path.join(dir, "codex-home");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(codexHome, { recursive: true });

        writeMockCodexBinary(
          binDir,
          `
import { createInterface } from "node:readline";
let thr = 0;
let trn = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    thr += 1;
    return reply(msg.id, {
      thread: { id: "thr_sba_" + thr, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  }
  if (msg.method === "turn/start") {
    trn += 1;
    const turnId = "trn_sba_" + trn;
    const tid = msg.params.threadId;
    const text = msg.params.input?.[0]?.text ?? "";
    if (text === "stream-turn-started-before-ack") {
      notify("turn/started", {
        threadId: tid,
        turn: { id: turnId, items: [], status: "inProgress" },
      });
      setTimeout(() => {
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_1", type: "agentMessage", text: "Streamed via turn/started", phase: "final_answer" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
        reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
      }, 320);
      return;
    }
    if (text === "stream-item-delta-before-ack") {
      notify("item/agentMessage/delta", {
        threadId: tid,
        turnId,
        itemId: "msg_2",
        delta: "First delta ",
      });
      setTimeout(() => {
        reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
        notify("item/completed", {
          threadId: tid,
          turnId,
          item: { id: "msg_2", type: "agentMessage", text: "First delta completed", phase: "final_answer" },
        });
        notify("turn/completed", {
          threadId: tid,
          turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
        });
      }, 320);
      return;
    }
  }
});
`,
        );

        const pool = new StdioWorkerPool();
        const adapter = new CodexAdapter({
          pool,
          dispatchAckTimeoutMs: 120,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: homeDir,
            CODEX_HOME: codexHome,
            PATH: buildIsolatedPathWithoutHarnesses(
              `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
              new Set(["agy", "mcode", "opencode"]),
              dir,
            ),
          }),
        });

        try {
          for (const [idx, prompt] of [
            "stream-turn-started-before-ack",
            "stream-item-delta-before-ack",
          ].entries()) {
            const events: HarnessStreamEvent[] = [];
            let dispatchedCount = 0;
            const out = await adapter.runTurn(
              {
                sessionId: `ses_sba_${String(idx)}`,
                turnId: `trn_sba_${String(idx)}`,
                target: { harness: "codex", model: "mock-model" },
                prompt,
                cwd: dir,
                tracingEnabled: false,
              },
              (e) => events.push(e),
              undefined,
              () => {
                dispatchedCount += 1;
              },
            );
            assert.equal(out.status, "completed");
            assert.equal(dispatchedCount, 1);
            assert.equal(
              events.some((e) => e.kind === "dispatch_uncertain"),
              false,
              `Prompt '${prompt}' must NOT emit dispatch_uncertain after streaming started`,
            );
            assert.equal(
              out.hasTranscriptGap,
              undefined,
              `Prompt '${prompt}' must NOT mark hasTranscriptGap after healthy streaming`,
            );
          }
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "treats stdin.write EPIPE and ultra-fast post-write crash as requestWritten=true and settles Turn 1 as lost with gap, while keeping pre-write exited child as failed",
    { timeout: 15_000 },
    async () => {
      await withPackageTempDir("codex-epipe-lost-", async (dir) => {
        const binDir = path.join(dir, "bin");
        const homeDir = path.join(dir, "home");
        const codexHome = path.join(dir, "codex-home");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(codexHome, { recursive: true });

        // 1. Direct JsonRpcStdioClient check: pre-write dead child -> requestWritten=false;
        //    chunked EPIPE during stdin.write -> requestWritten=true!
        const { JsonRpcStdioClient } =
          await import("../../src/adapters/jsonrpc-stdio.ts");
        const fastExitClient = new JsonRpcStdioClient({
          command: process.execPath,
          args: [
            "-e",
            "const rl = require('readline').createInterface({ input: process.stdin }); rl.on('line', (l) => { const m = JSON.parse(l); if (m.method === 'initialize') { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } }) + '\\n'); process.stdin.once('data', () => process.exit(1)); } });",
          ],
          cwd: dir,
          env: { PATH: process.env.PATH ?? "" },
        });
        try {
          await fastExitClient.request("initialize", {});
          await assert.rejects(
            () =>
              fastExitClient.request("turn/start", {
                largePayload: "x".repeat(512 * 1024),
              }),
            (err: unknown) => {
              assert.equal(
                (err as { readonly requestWritten?: unknown }).requestWritten,
                true,
              );
              return true;
            },
          );
          await assert.rejects(
            () => fastExitClient.request("turn/start", { afterExit: true }),
            (err: unknown) => {
              assert.equal(
                (err as { readonly requestWritten?: unknown }).requestWritten,
                false,
              );
              return true;
            },
          );
        } finally {
          await fastExitClient.terminate();
        }

        // 2. CodexAdapter Turn 1 where child exits immediately on first chunk of turn/start -> EPIPE -> MUST settle as lost (not failed)!
        writeMockCodexBinary(
          binDir,
          `
let buf = "";
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const idx = buf.indexOf("\\n");
    if (idx === -1) break;
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
      continue;
    }
    if (msg.method === "thread/start") {
      reply(msg.id, {
        thread: { id: "thr_epipe_1", cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
        model: msg.params.model,
        modelProvider: "mock",
        reasoningEffort: "low",
        approvalPolicy: "never",
        approvalsReviewer: "user",
        cwd: msg.params.cwd,
        sandbox: { type: "dangerFullAccess" },
      });
      // Immediately exit on first byte of turn/start (before large stdin.write completes -> EPIPE).
      process.stdin.once("data", () => {
        process.exit(1);
      });
      return;
    }
  }
});
`,
        );

        const pool = new StdioWorkerPool();
        const adapter = new CodexAdapter({
          pool,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: homeDir,
            CODEX_HOME: codexHome,
            PATH: buildIsolatedPathWithoutHarnesses(
              `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
              new Set(["agy", "mcode", "opencode"]),
              dir,
            ),
          }),
        });

        try {
          const out = await adapter.runTurn(
            {
              sessionId: "ses_epipe_codex",
              turnId: "trn_epipe_codex",
              target: { harness: "codex", model: "mock-model" },
              prompt: "x".repeat(512 * 1024),
              cwd: dir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(out.status, "lost");
          assert.equal(out.hasTranscriptGap, true);
          assert.equal(out.nativeContextRecoverable, false);

          // 3. Small prompt ultra-fast crash right after stdin.write -> also settles as lost (NOT failed).
          const outSmall = await adapter.runTurn(
            {
              sessionId: "ses_epipe_codex_small",
              turnId: "trn_epipe_codex_small",
              target: { harness: "codex", model: "mock-model" },
              prompt: "fast-crash-small",
              cwd: dir,
              tracingEnabled: false,
            },
            () => {},
          );
          assert.equal(outSmall.status, "lost");
          assert.equal(outSmall.hasTranscriptGap, true);
          assert.equal(outSmall.nativeContextRecoverable, false);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "emits turn_interrupt_receipt even when turn/completed arrives before turn/interrupt RPC response resolves",
    { timeout: 15_000 },
    async () => {
      await withPackageTempDir("codex-int-race-", async (dir) => {
        const binDir = path.join(dir, "bin");
        const homeDir = path.join(dir, "home");
        const codexHome = path.join(dir, "codex-home");
        mkdirSync(binDir, { recursive: true });
        mkdirSync(homeDir, { recursive: true });
        mkdirSync(codexHome, { recursive: true });

        writeMockCodexBinary(
          binDir,
          `
import { createInterface } from "node:readline";
let thr = 0;
let trn = 0;
let interruptReqCount = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.method === "initialize") {
    return reply(msg.id, { userAgent: "star/0.177.0 (Linux)", codexHome: process.env.CODEX_HOME });
  }
  if (msg.method === "initialized") return;
  if (msg.method === "thread/start") {
    thr += 1;
    return reply(msg.id, {
      thread: { id: "thr_int_race_" + thr, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "mock" },
      model: msg.params.model,
      modelProvider: "mock",
      reasoningEffort: "low",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  }
  if (msg.method === "turn/start") {
    trn += 1;
    const turnId = "trn_int_race_" + trn;
    const tid = msg.params.threadId;
    const text = msg.params.input?.[0]?.text ?? "";
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", {
      threadId: tid,
      turn: { id: turnId, items: [], status: "inProgress" },
    });
    if (text === "race-interrupt") {
      notify("item/started", {
        threadId: tid,
        turnId,
        item: {
          id: "call_race_1",
          type: "commandExecution",
          command: "sleep 15",
          status: "inProgress",
        },
      });
      return;
    }
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "msg_after_" + trn, type: "agentMessage", text: "Completed ok: " + interruptReqCount, phase: "final_answer" },
    });
    notify("turn/completed", {
      threadId: tid,
      turnId,
      turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
    });
    return;
  }
  if (msg.method === "turn/interrupt") {
    interruptReqCount += 1;
    // Emit turn/completed BEFORE returning the JSON-RPC response to turn/interrupt.
    notify("turn/completed", {
      threadId: msg.params.threadId,
      turn: { id: msg.params.turnId, items: [], itemsView: "notLoaded", status: "interrupted" },
    });
    setTimeout(() => {
      reply(msg.id, {});
    }, 30);
    return;
  }
});
`,
        );

        const pool = new StdioWorkerPool();
        const adapter = new CodexAdapter({
          pool,
          daemonEnv: sanitizeIsolatedBaseEnv(process.env, {
            HOME: homeDir,
            CODEX_HOME: codexHome,
            PATH: buildIsolatedPathWithoutHarnesses(
              `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
              new Set(["agy", "mcode", "opencode"]),
              dir,
            ),
          }),
        });

        try {
          let dispatchedResolve: (() => void) | undefined;
          const dispatchedPromise = new Promise<void>((resolve) => {
            dispatchedResolve = resolve;
          });
          let toolStartedResolve: (() => void) | undefined;
          const toolStartedPromise = new Promise<void>((resolve) => {
            toolStartedResolve = resolve;
          });
          const events: HarnessStreamEvent[] = [];
          let settled = false;

          const turnPromise = adapter
            .runTurn(
              {
                sessionId: "ses_int_race",
                turnId: "trn_int_race_star_1",
                target: { harness: "codex", model: "mock-model" },
                prompt: "race-interrupt",
                cwd: dir,
                tracingEnabled: true,
              },
              (ev) => {
                events.push(ev);
                if (ev.kind === "tool_call" && ev.status === "started") {
                  toolStartedResolve?.();
                }
              },
              undefined,
              () => {
                dispatchedResolve?.();
              },
            )
            .then((res) => {
              settled = true;
              return res;
            });

          await Promise.all([dispatchedPromise, toolStartedPromise]);
          assert.equal(settled, false);

          await adapter.interruptTurn("trn_int_race_star_1");
          assert.equal(
            settled,
            true,
            "Expected racing turn/completed notification to have settled runTurn before delayed turn/interrupt response resolved",
          );
          assert.equal(
            events.some(
              (ev) =>
                ev.kind === "trace" &&
                ev.phase === "turn_interrupt_receipt" &&
                ev.detail === "trn_int_race_1",
            ),
            true,
            "Expected turn_interrupt_receipt trace event even when turn/completed beat turn/interrupt RPC response",
          );

          const interruptedOutcome = await turnPromise;
          assert.equal(interruptedOutcome.status, "interrupted");

          // Verify worker remains healthy for a follow-up turn and calling interruptTurn after settlement does not dispatch turn/interrupt.
          const followEvents: HarnessStreamEvent[] = [];
          const followOutcome = await adapter.runTurn(
            {
              sessionId: "ses_int_race",
              turnId: "trn_int_race_star_2",
              target: { harness: "codex", model: "mock-model" },
              prompt: "after-race",
              cwd: dir,
              tracingEnabled: true,
            },
            (ev) => followEvents.push(ev),
          );
          assert.equal(followOutcome.status, "completed");
          assert.equal(followOutcome.resultText, "Completed ok: 1");

          await adapter.interruptTurn("trn_int_race_star_2");
          assert.equal(
            followEvents.some(
              (ev) =>
                ev.kind === "trace" && ev.phase === "turn_interrupt_receipt",
            ),
            false,
          );
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );
});
