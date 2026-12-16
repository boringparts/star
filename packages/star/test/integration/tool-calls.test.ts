import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import {
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
} from "@star/protocol";
import { hc } from "hono/client";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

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
    async stop() {
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (server.exitCode === null && server.signalCode === null) {
              server.kill("SIGKILL");
            }
            resolve();
          }, 5000);
          server.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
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

void describe("Local tool calls pagination and detail queries (SDK & storage)", () => {
  void it(
    "paginates >50 tool calls across pages/turns with parent-child links, enforces session/turn ownership without fallback, and preserves empty/truncated/interrupted/unlinked evidence",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sharedId = "mcp/ns:shared/../call:1";
        const interruptStartedFile = path.join(
          envCtx.rootDir,
          "interrupt-turn-started.flag",
        );

        const turn1Updates: Record<string, unknown>[] = [
          // Root parent tool call with confirmed empty string output and slash/colon ID.
          {
            sessionUpdate: "tool_call",
            toolCallId: sharedId,
            title: "run_shared",
            kind: "execute",
            status: "in_progress",
            rawInput: { origin: "session-a" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: sharedId,
            title: "run_shared",
            kind: "execute",
            status: "completed",
            rawOutput: "",
          },
          // Truncated tool call with omittedBytes.
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc_truncated",
            title: "read_big_file",
            kind: "read",
            status: "in_progress",
            rawInput: { path: "big.log" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc_truncated",
            title: "read_big_file",
            kind: "read",
            status: "completed",
            rawOutput: "truncated-prefix",
            _meta: { truncated: true, omittedBytes: 8192 },
          },
          // One-sided input-only tool call (no output reported).
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc_input_only",
            title: "fire_and_forget",
            kind: "execute",
            status: "in_progress",
            rawInput: { signal: "ping" },
          },
        ];

        // Add 49 more tool calls in turn 1 so total in turn 1 = 52 (> 50 default page size).
        for (let i = 1; i <= 49; i += 1) {
          const id = `tc_bulk_${String(i).padStart(3, "0")}`;
          turn1Updates.push(
            {
              sessionUpdate: "tool_call",
              toolCallId: id,
              title: `bulk_${String(i)}`,
              kind: "read",
              status: "in_progress",
              rawInput: { idx: i },
              // Make the 49th bulk call (on page 2!) a child of sharedId (on page 1!).
              ...(i === 49 ? { _meta: { parentToolCallId: sharedId } } : {}),
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: id,
              title: `bulk_${String(i)}`,
              kind: "read",
              status: "completed",
              rawOutput: `ok-${String(i)}`,
            },
          );
        }

        envCtx.writeFakeConfig({
          harnessVersion: "2.1.0",
          authenticated: true,
          models: [
            {
              model: "acme/tool-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "session-a-turn-1",
              emitResultAsDelta: false,
              updates: turn1Updates,
              resultText: "turn 1 done",
            },
            {
              matchPrompt: "session-a-turn-2",
              emitResultAsDelta: false,
              updates: [
                // Cross-turn child of sharedId from turn 1!
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_turn2_child",
                  title: "follow_up_tool",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { step: 2 },
                  _meta: { parentToolCallId: sharedId },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "tc_turn2_child",
                  title: "follow_up_tool",
                  kind: "execute",
                  status: "completed",
                  rawOutput: "turn2-child-output",
                },
              ],
              resultText: "turn 2 done",
            },
            {
              matchPrompt: "session-a-turn-3-interrupt",
              turnStartedFile: interruptStartedFile,
              hangUntilInterrupt: true,
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_interrupted",
                  title: "long_running_tool",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { task: "hang" },
                },
              ],
            },
            {
              matchPrompt: "session-b-turn-1",
              emitResultAsDelta: false,
              updates: [
                // Identical toolCallId in a DIFFERENT session with completely different content!
                {
                  sessionUpdate: "tool_call",
                  toolCallId: sharedId,
                  title: "run_shared_in_b",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { origin: "session-b" },
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: sharedId,
                  title: "run_shared_in_b",
                  kind: "execute",
                  status: "completed",
                  rawOutput: "output-from-session-b",
                },
              ],
              resultText: "session b done",
            },
          ],
        });

        const client = createStarClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        // Session A: turn 1 (52 tool calls), turn 2 (1 cross-turn child), turn 3 (interrupted tool call).
        const sesATurn1 = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/tool-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "session-a-turn-1",
        });
        const sessionAId = sesATurn1.session.sessionId;
        const turnA1Id = sesATurn1.turn.turnId;

        const sesATurn2 = await client.sendTurnAndWait({
          sessionId: sessionAId,
          prompt: "session-a-turn-2",
        });
        const turnA2Id = sesATurn2.turn.turnId;

        const sesATurn3Start = await client.sendTurn({
          sessionId: sessionAId,
          prompt: "session-a-turn-3-interrupt",
        });
        const turnA3Id = sesATurn3Start.turn.turnId;
        await waitForFile(interruptStartedFile);
        await client.interrupt({ turnId: turnA3Id });
        const waitInterrupted = await client.waitForTurns({
          ids: [turnA3Id],
          mode: "all",
          timeoutMs: 15_000,
        });
        assert.equal(waitInterrupted.satisfied, true);
        assert.equal(waitInterrupted.turns[0]?.status, "interrupted");

        // Session B: same toolCallId as Session A.
        const sesBTurn1 = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/tool-model",
          workspace: "inherit",
          cwd: envCtx.repoDir,
          prompt: "session-b-turn-1",
        });
        const sessionBId = sesBTurn1.session.sessionId;
        const turnB1Id = sesBTurn1.turn.turnId;

        // 1. Default pagination (50) on Session A (54 total tool calls).
        const page1 = await client.listToolCalls({ id: sessionAId });
        assert.equal(page1.sessionId, sessionAId);
        assert.equal(page1.turnId, undefined);
        assert.equal(page1.items.length, 50);
        assert.ok(page1.nextCursor !== undefined);

        const sharedOnPage1 = page1.items.find(
          (item) => item.toolCallId === sharedId,
        );
        assert.ok(sharedOnPage1 !== undefined);
        // Must include BOTH page-2 child (tc_bulk_049) AND turn-2 child (tc_turn2_child)!
        assert.deepStrictEqual(sharedOnPage1.childToolCallIds, [
          "tc_bulk_049",
          "tc_turn2_child",
        ]);
        assert.equal("contentText" in sharedOnPage1, false);

        const page2 = await client.listToolCalls({
          id: sessionAId,
          cursor: page1.nextCursor,
        });
        assert.equal(page2.items.length, 4);
        assert.equal(page2.nextCursor, undefined);
        const allIds = [...page1.items, ...page2.items].map(
          (item) => item.toolCallId,
        );
        assert.equal(new Set(allIds).size, 54);

        // 2. Turn-scoped pagination via turn ID prefix auto-detection preserves cross-turn children.
        const turn1Page = await client.listToolCalls({
          id: turnA1Id,
          limit: 5,
        });
        assert.equal(turn1Page.sessionId, sessionAId);
        assert.equal(turn1Page.turnId, turnA1Id);
        assert.equal(turn1Page.items.length, 5);
        assert.ok(turn1Page.nextCursor !== undefined);
        assert.deepStrictEqual(
          turn1Page.items.find((item) => item.toolCallId === sharedId)
            ?.childToolCallIds,
          ["tc_bulk_049", "tc_turn2_child"],
        );

        // 3. Invalid limit and cross-scope / non-existent cursor validation.
        await assert.rejects(
          () => client.listToolCalls({ id: sessionAId, limit: 1001 }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );
        await assert.rejects(
          () =>
            client.listToolCalls({
              id: sessionBId,
              cursor: page1.nextCursor,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CURSOR",
        );
        await assert.rejects(
          () =>
            client.listToolCalls({
              sessionId: "ses_does_not_exist",
              cursor: "garbage-cursor",
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "not_found" &&
            err.code === "SESSION_NOT_FOUND",
        );

        // 4. Two sessions with identical slash/colon toolCallId stay isolated.
        const detA = await client.getToolCall({
          id: sessionAId,
          toolCallId: sharedId,
        });
        assert.equal(detA.sessionId, sessionAId);
        assert.equal(detA.turnId, turnA1Id);
        assert.equal(detA.input.state, "present");
        assert.match(detA.input.contentText ?? "", /session-a/u);
        assert.equal(detA.output.state, "empty");
        assert.equal(detA.output.contentText, "");
        assert.ok(detA.transcriptEntryIds.length >= 2);
        // Entry IDs returned in detail can be fetched with getTranscriptEntry.
        const rawInputEntry = await client.getTranscriptEntry({
          entryId: detA.input.entryId!,
          sessionId: sessionAId,
        });
        assert.equal(rawInputEntry.contentText, detA.input.contentText);

        const detB = await client.getToolCall({
          id: sessionBId,
          toolCallId: sharedId,
        });
        assert.equal(detB.sessionId, sessionBId);
        assert.equal(detB.turnId, turnB1Id);
        assert.match(detB.input.contentText ?? "", /session-b/u);
        assert.equal(detB.output.state, "present");
        assert.equal(detB.output.contentText, "output-from-session-b");

        // 5. Same session different turn -> 409 TOOL_CALL_TURN_MISMATCH (NEVER falls back to session).
        await assert.rejects(
          () =>
            client.getToolCall({
              id: turnA2Id,
              toolCallId: sharedId,
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "state_conflict" &&
            err.code === "TOOL_CALL_TURN_MISMATCH",
        );

        // 6. Missing tool call in valid turn -> 404 TOOL_CALL_NOT_FOUND (NEVER falls back to session).
        await assert.rejects(
          () =>
            client.getToolCall({
              id: turnB1Id,
              toolCallId: "tc_truncated",
            }),
          (err) =>
            isStarClientError(err) &&
            err.category === "not_found" &&
            err.code === "TOOL_CALL_NOT_FOUND",
        );

        // 7. Truncated, one-sided input-only, and interrupted tool call details.
        const detTrunc = await client.getToolCall({
          id: turnA1Id,
          toolCallId: "tc_truncated",
        });
        assert.equal(detTrunc.output.state, "truncated");
        assert.equal(detTrunc.output.omittedBytes, 8192);
        assert.equal(detTrunc.result.hasTruncation, true);

        const detInputOnly = await client.getToolCall({
          id: turnA1Id,
          toolCallId: "tc_input_only",
        });
        assert.equal(detInputOnly.input.state, "present");
        assert.equal(detInputOnly.output.state, "unlinked");

        const detInterrupted = await client.getToolCall({
          id: turnA3Id,
          toolCallId: "tc_interrupted",
        });
        assert.equal(detInterrupted.result.status, "interrupted");
        assert.equal(detInterrupted.input.state, "present");
        assert.equal(detInterrupted.output.state, "unlinked");

        // 8. Local CLI `star tools` and `star tool` in structured and text modes.
        const cliToolsSchema = await runSourceCliCommand({
          args: ["tools", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliToolsSchema.exitCode, 0);
        const toolsSchemaDoc = JSON.parse(cliToolsSchema.stdout) as {
          schemaVersion: string;
          outputs: { default: string; modes: Record<string, unknown> };
        };
        assert.equal(toolsSchemaDoc.schemaVersion, "7");
        assert.equal(toolsSchemaDoc.outputs.default, "structured");
        assert.deepStrictEqual(
          Object.keys(toolsSchemaDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );

        const cliToolsPage1 = await runSourceCliCommand({
          args: ["tools", sessionAId, "--limit", "2"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliToolsPage1.exitCode, 0);
        const cliToolsPage1Env = JSON.parse(cliToolsPage1.stdout) as {
          schemaVersion: string;
          kind: string;
          variant: string;
          data: {
            sessionId: string;
            items: { toolCallId: string; childToolCallIds: string[] }[];
            nextCursor?: string;
          };
        };
        assert.equal(cliToolsPage1Env.schemaVersion, "3");
        assert.equal(cliToolsPage1Env.kind, "data");
        assert.equal(cliToolsPage1Env.data.items.length, 2);
        assert.ok(cliToolsPage1Env.data.nextCursor !== undefined);

        const cliToolsText = await runSourceCliCommand({
          args: ["tools", sessionAId, "--limit", "2", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliToolsText.exitCode, 0);
        assert.match(cliToolsText.stdout, /NextCursor:\s+\S+/u);
        assert.match(
          cliToolsText.stdout,
          /children=tc_bulk_049,tc_turn2_child/u,
        );

        const cliToolStructured = await runSourceCliCommand({
          args: ["tool", turnA1Id, sharedId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliToolStructured.exitCode, 0);
        const cliToolEnv = JSON.parse(cliToolStructured.stdout) as {
          schemaVersion: string;
          kind: string;
          data: {
            sessionId: string;
            turnId: string;
            input: { state: string };
            output: { state: string; contentText?: string };
            transcriptEntryIds: string[];
          };
        };
        assert.equal(cliToolEnv.schemaVersion, "3");
        assert.equal(cliToolEnv.data.sessionId, sessionAId);
        assert.equal(cliToolEnv.data.turnId, turnA1Id);
        assert.equal(cliToolEnv.data.input.state, "present");
        assert.equal(cliToolEnv.data.output.state, "empty");
        assert.equal(cliToolEnv.data.output.contentText, "");

        const cliToolText = await runSourceCliCommand({
          args: ["tool", turnA1Id, "tc_truncated", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliToolText.exitCode, 0);
        assert.match(cliToolText.stdout, /state=truncated/u);
        assert.match(cliToolText.stdout, /omittedBytes=8192/u);
        assert.match(cliToolText.stdout, /TranscriptEntryIds:/u);

        // Turn mismatch -> conflict exit 1; invalid --limit 0 -> usageFailure exit 2; --limit 1001 -> requestFailed exit 1.
        const cliMismatch = await runSourceCliCommand({
          args: ["tool", turnA2Id, sharedId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliMismatch.exitCode, 1);
        const mismatchEnv = JSON.parse(cliMismatch.stderr) as {
          variant: string;
          data: { code: string };
        };
        assert.equal(mismatchEnv.variant, "conflict");
        assert.equal(mismatchEnv.data.code, "TOOL_CALL_TURN_MISMATCH");

        const cliLimitZero = await runSourceCliCommand({
          args: ["tools", sessionAId, "--limit", "0"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliLimitZero.exitCode, 2);

        const cliLimitOver = await runSourceCliCommand({
          args: ["tools", sessionAId, "--limit", "1001"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliLimitOver.exitCode, 1);

        await client.closeSession({ sessionId: sessionAId });
        await client.closeSession({ sessionId: sessionBId });
        await client.gc({ idleMs: 0 });
      });
    },
  );

  void it("backfills started_at_ms on legacy local SQLite databases and orders timezone offsets by instant", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "star-legacy-tools-"));
    const dbPath = path.join(dir, "star.sqlite");
    try {
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          node_id TEXT NOT NULL,
          lifecycle TEXT NOT NULL,
          harness TEXT NOT NULL,
          model TEXT NOT NULL,
          effort TEXT,
          effort_selection TEXT NOT NULL,
          observed_harness_version TEXT,
          observed_provider TEXT,
          observed_model TEXT,
          observed_effort TEXT,
          observed_native_session_id TEXT,
          workspace_mode TEXT NOT NULL,
          requested_cwd TEXT NOT NULL,
          effective_cwd TEXT NOT NULL,
          repo_root TEXT,
          repo_relative_cwd TEXT,
          worktree_path TEXT,
          base_commit TEXT,
          head_commit TEXT,
          dirty_tracked INTEGER,
          dirty_untracked INTEGER,
          keep_worktree INTEGER NOT NULL,
          worktree_retained INTEGER NOT NULL,
          preserved_git_ref TEXT,
          archive_mode TEXT NOT NULL,
          archive_hub_url TEXT,
          native_context_recoverable INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE tool_calls (
          session_id TEXT NOT NULL REFERENCES sessions(session_id),
          tool_call_id TEXT NOT NULL,
          turn_id TEXT NOT NULL,
          parent_tool_call_id TEXT,
          tool_name TEXT NOT NULL,
          status TEXT NOT NULL,
          started_at TEXT NOT NULL,
          ended_at TEXT,
          duration_ms INTEGER,
          input_entry_id TEXT,
          output_entry_id TEXT,
          completeness TEXT NOT NULL,
          PRIMARY KEY (session_id, tool_call_id)
        ) STRICT;
      `);
      const now = "2026-12-16T00:00:00.000Z";
      legacy
        .prepare(
          `INSERT INTO sessions (
            session_id, node_id, lifecycle, harness, model, effort_selection,
            workspace_mode, requested_cwd, effective_cwd, keep_worktree, worktree_retained,
            archive_mode, native_context_recoverable, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_legacy_local",
          "node-local",
          "open",
          "mcode",
          "acme/tool-model",
          "harness_default",
          "inherit",
          "/tmp/repo",
          "/tmp/repo",
          0,
          0,
          "local_only",
          1,
          now,
          now,
        );
      legacy
        .prepare(
          `INSERT INTO tool_calls (
            session_id, tool_call_id, turn_id, tool_name, status, started_at, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_legacy_local",
          "tc_late_utc",
          "trn_1",
          "late",
          "completed",
          "2026-12-16T01:00:05.000Z",
          "complete",
        );
      legacy
        .prepare(
          `INSERT INTO tool_calls (
            session_id, tool_call_id, turn_id, tool_name, status, started_at, completeness
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "ses_legacy_local",
          "tc_early_offset",
          "trn_1",
          "early",
          "completed",
          "2026-12-16T09:00:01.000+08:00",
          "complete",
        );
      legacy.close();

      const storage = new StarStorage({
        stateDir: dir,
        dbPath,
        nodeId: "node-local",
      });
      try {
        const res = storage.listToolCallsPage({
          scope: "session",
          sessionId: "ses_legacy_local",
        });
        assert.equal(res.ok, true);
        assert.deepStrictEqual(
          res.page.items.map((item) => item.toolCallId),
          ["tc_early_offset", "tc_late_utc"],
        );
      } finally {
        storage.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  void it(
    "matches local and Hub tool-call lists and details identically across pages/turns/interruption even after stopping the local node daemon",
    { timeout: 60_000 },
    async (t) => {
      const hubDir = mkdtempSync(path.join(tmpdir(), "star-parity-hub-"));
      const ingestToken = "parity-ingest-token";
      const readToken = "parity-read-token";
      const hub = await startBuiltHubServer({
        dbPath: path.join(hubDir, "hub.sqlite"),
        ingestToken,
        readToken,
      });
      try {
        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              STAR_HUB_INGEST_URL: hub.baseUrl,
              STAR_HUB_INGEST_TOKEN: ingestToken,
            },
          },
          async (envCtx) => {
            const parentId = "mcp/ns:parity/../parent:1";
            const interruptFlag = path.join(
              envCtx.rootDir,
              "parity-interrupt.flag",
            );

            const turn1Updates: Record<string, unknown>[] = [
              {
                sessionUpdate: "tool_call",
                toolCallId: parentId,
                title: "parent_cmd",
                kind: "execute",
                status: "in_progress",
                rawInput: { cmd: "true" },
              },
              {
                sessionUpdate: "tool_call_update",
                toolCallId: parentId,
                title: "parent_cmd",
                kind: "execute",
                status: "completed",
                rawOutput: "",
              },
              {
                sessionUpdate: "tool_call",
                toolCallId: "tc_parity_trunc",
                title: "cat_huge",
                kind: "read",
                status: "in_progress",
                rawInput: { path: "huge.txt" },
              },
              {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc_parity_trunc",
                title: "cat_huge",
                kind: "read",
                status: "completed",
                rawOutput: "head-bytes",
                _meta: { truncated: true, omittedBytes: 4096 },
              },
              {
                sessionUpdate: "tool_call",
                toolCallId: "tc_parity_input_only",
                title: "ping_only",
                kind: "execute",
                status: "in_progress",
                rawInput: { ping: true },
              },
            ];
            for (let i = 1; i <= 50; i += 1) {
              const id = `tc_p_bulk_${String(i).padStart(3, "0")}`;
              turn1Updates.push(
                {
                  sessionUpdate: "tool_call",
                  toolCallId: id,
                  title: `b_${String(i)}`,
                  kind: "read",
                  status: "in_progress",
                  rawInput: { n: i },
                  ...(i === 50
                    ? { _meta: { parentToolCallId: parentId } }
                    : {}),
                },
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: id,
                  title: `b_${String(i)}`,
                  kind: "read",
                  status: "completed",
                  rawOutput: `out-${String(i)}`,
                },
              );
            }

            envCtx.writeFakeConfig({
              harnessVersion: "2.1.0",
              authenticated: true,
              models: [
                {
                  model: "acme/parity-model",
                  provider: "acme",
                  supportedEfforts: ["low"],
                  defaultEffort: "low",
                  enabled: true,
                },
              ],
              turns: [
                {
                  matchPrompt: "parity-turn-1",
                  emitResultAsDelta: false,
                  updates: turn1Updates,
                  resultText: "t1 ok",
                },
                {
                  matchPrompt: "parity-turn-2",
                  emitResultAsDelta: false,
                  updates: [
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc_parity_turn2_child",
                      title: "child_t2",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: { step: 2 },
                      _meta: { parentToolCallId: parentId },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "tc_parity_turn2_child",
                      title: "child_t2",
                      kind: "execute",
                      status: "completed",
                      rawOutput: "child-t2-ok",
                    },
                  ],
                  resultText: "t2 ok",
                },
                {
                  matchPrompt: "parity-turn-3-interrupt",
                  turnStartedFile: interruptFlag,
                  hangUntilInterrupt: true,
                  updates: [
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "tc_parity_interrupted",
                      title: "slow_op",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: { slow: true },
                    },
                  ],
                },
              ],
            });

            const client = createStarClient({
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            const t1 = await client.invokeAndWait({
              harness: "mcode",
              model: "acme/parity-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
              prompt: "parity-turn-1",
            });
            const sessionId = t1.session.sessionId;
            const turn1Id = t1.turn.turnId;

            // Capture page 2 items before turn 2/3 to confirm earlier page size stays independent of later history growth.
            const beforeGrowthPage = await client.listToolCalls({
              id: sessionId,
              limit: 2,
            });
            const secondCallBefore = beforeGrowthPage.items[1];
            assert.equal(secondCallBefore?.toolCallId, "tc_parity_trunc");

            const t2 = await client.sendTurnAndWait({
              sessionId,
              prompt: "parity-turn-2",
            });
            const turn2Id = t2.turn.turnId;

            const t3Start = await client.sendTurn({
              sessionId,
              prompt: "parity-turn-3-interrupt",
            });
            const turn3Id = t3Start.turn.turnId;
            await waitForFile(interruptFlag);
            await client.interrupt({ turnId: turn3Id });
            await client.waitForTurns({
              ids: [turn3Id],
              mode: "all",
              timeoutMs: 15_000,
            });

            // Page 1 (limit=2) stays bounded at 2 items regardless of later turns.
            const afterGrowthPage = await client.listToolCalls({
              id: sessionId,
              limit: 2,
            });
            assert.equal(afterGrowthPage.items.length, 2);
            assert.deepStrictEqual(afterGrowthPage.items[1], secondCallBefore);

            // Capture local pages and details before closing & stopping daemon.
            const localSessionPage1 = await client.listToolCalls({
              id: sessionId,
            });
            assert.equal(localSessionPage1.items.length, 50);
            assert.ok(localSessionPage1.nextCursor !== undefined);
            const localSessionPage2 = await client.listToolCalls({
              id: sessionId,
              cursor: localSessionPage1.nextCursor,
            });
            const localTurn1Page = await client.listToolCalls({
              id: turn1Id,
              limit: 5,
            });

            const inspectedIds = [
              parentId,
              "tc_parity_trunc",
              "tc_parity_input_only",
              "tc_parity_turn2_child",
              "tc_parity_interrupted",
            ] as const;
            const localDetails = new Map<string, unknown>();
            for (const tcId of inspectedIds) {
              localDetails.set(
                tcId,
                await client.getToolCall({ id: sessionId, toolCallId: tcId }),
              );
            }

            await client.closeSession({ sessionId });
            await client.gc({ idleMs: 0 });

            // Wait for Hub archive confirmation so all tool calls & entries are durable on Hub.
            const deadline = Date.now() + 20_000;
            let confirmed = false;
            while (Date.now() < deadline) {
              const status = await client.getSessionStatus({ sessionId });
              if (status.archiveSync?.state === "confirmed") {
                confirmed = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 100));
            }
            assert.equal(confirmed, true, "Expected Hub archive confirmation");

            // Stop the local daemon completely before verifying Hub queries!
            await envCtx.stopDaemonGracefully();

            const hubRpc = hc<HubApi>(hub.baseUrl);
            const readHeaders = { authorization: `Bearer ${readToken}` };

            const hubSesPage1Res = await hubRpc.api.v1.sessions[
              ":sessionId"
            ].tools.$get(
              { param: { sessionId }, query: {} },
              { headers: readHeaders },
            );
            assert.equal(hubSesPage1Res.status, 200);
            const hubSesPage1 = toolsPageResponseSchema.parse(
              await hubSesPage1Res.json(),
            );
            assert.deepStrictEqual(hubSesPage1.items, localSessionPage1.items);
            assert.ok(hubSesPage1.nextCursor !== undefined);

            const hubSesPage2Res = await hubRpc.api.v1.sessions[
              ":sessionId"
            ].tools.$get(
              {
                param: { sessionId },
                query: { cursor: hubSesPage1.nextCursor },
              },
              { headers: readHeaders },
            );
            assert.equal(hubSesPage2Res.status, 200);
            const hubSesPage2 = toolsPageResponseSchema.parse(
              await hubSesPage2Res.json(),
            );
            assert.deepStrictEqual(hubSesPage2.items, localSessionPage2.items);
            assert.equal(hubSesPage2.nextCursor, undefined);

            const hubTurn1Res = await hubRpc.api.v1.turns[":turnId"].tools.$get(
              { param: { turnId: turn1Id }, query: { limit: "5" } },
              { headers: readHeaders },
            );
            assert.equal(hubTurn1Res.status, 200);
            const hubTurn1Page = toolsPageResponseSchema.parse(
              await hubTurn1Res.json(),
            );
            assert.deepStrictEqual(hubTurn1Page.items, localTurn1Page.items);

            // Every single detail response matches identically between local daemon and Hub after node stop!
            for (const tcId of inspectedIds) {
              const hubDetRes = await hubRpc.api.v1.sessions[
                ":sessionId"
              ].tool.$get(
                { param: { sessionId }, query: { toolCallId: tcId } },
                { headers: readHeaders },
              );
              assert.equal(hubDetRes.status, 200);
              const hubDet = toolCallDetailResponseSchema.parse(
                await hubDetRes.json(),
              );
              assert.deepStrictEqual(hubDet, localDetails.get(tcId));
            }

            // Cross-turn ownership check on Hub also returns 409 TOOL_CALL_TURN_MISMATCH.
            const hubMismatchRes = await hubRpc.api.v1.turns[
              ":turnId"
            ].tool.$get(
              { param: { turnId: turn2Id }, query: { toolCallId: parentId } },
              { headers: readHeaders },
            );
            assert.equal(hubMismatchRes.status, 409);
            assert.equal(
              ((await hubMismatchRes.json()) as { code: string }).code,
              "TOOL_CALL_TURN_MISMATCH",
            );
          },
        );
      } finally {
        await hub.stop();
        rmSync(hubDir, { recursive: true, force: true });
      }
    },
  );
});
