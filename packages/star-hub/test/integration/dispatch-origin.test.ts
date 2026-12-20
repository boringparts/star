import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  hubDispatchedPageResponseSchema,
  hubSessionDetailResponseSchema,
  hubTurnDetailResponseSchema,
  type AgentSession,
  type Turn,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  startBuiltHubServer,
  TEST_READ_TOKEN,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

async function runHubCli(options: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: process.cwd(),
    env: options.env,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") {
        stdout += chunk;
      } else {
        stderr += chunk;
      }
    },
    identity,
  };
  const exitCode = await runCli(runtime);
  return { exitCode, stdout, stderr };
}

function parseStructuredData(stdout: string): unknown {
  const envelope = JSON.parse(stdout) as {
    readonly kind: string;
    readonly data: unknown;
  };
  assert.equal(envelope.kind, "data");
  return envelope.data;
}

void describe("star-hub dispatched, session, and turn dispatchOrigin integration", () => {
  void it("queries nested dispatch relationships by ses_/trn_ prefix with pagination, text output, --help/--schema, and managed rejection", async () => {
    const hub = await startBuiltHubServer();
    try {
      const readEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
      };
      const ingestClient = hc<HubApi>(hub.baseUrl);
      const ingestHeaders = { authorization: `Bearer ${hub.ingestToken}` };
      const t0 = "2026-12-20T04:20:00.000Z";
      const t1 = "2026-12-20T04:20:01.000Z";
      const t2 = "2026-12-20T04:20:02.000Z";
      const t3 = "2026-12-20T04:20:03.000Z";
      const target = { harness: "mcode", model: "acme/review-v1" };
      const workspace = {
        mode: "inherit" as const,
        requestedCwd: "/tmp/repo",
        effectiveCwd: "/tmp/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      const parentSession: AgentSession = {
        sessionId: "ses_do_parent",
        nodeId: "node-do-cli",
        lifecycle: "open",
        summaryStatus: "idle",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace,
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: true,
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnId: "trn_do_parent",
        latestTurnStatus: "completed",
        createdAt: t0,
        updatedAt: t3,
      };
      const parentTurn: Turn = {
        turnId: "trn_do_parent",
        sessionId: parentSession.sessionId,
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: target,
        effortSelection: "harness_default",
        promptText: "Delegate ticket 04",
        resultText: "Done",
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t3,
      };
      const childSession: AgentSession = {
        sessionId: "ses_do_child",
        nodeId: "node-do-cli",
        lifecycle: "open",
        summaryStatus: "idle",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace,
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        dispatchOrigin: {
          sessionId: "ses_do_parent",
          turnId: "trn_do_parent",
        },
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnId: "trn_do_child",
        latestTurnStatus: "completed",
        createdAt: t1,
        updatedAt: t3,
      };
      const childTurn: Turn = {
        turnId: "trn_do_child",
        sessionId: childSession.sessionId,
        turnSeq: 1,
        status: "completed",
        replyDeliveryStatus: "delivered",
        requestedTarget: target,
        effortSelection: "harness_default",
        dispatchOrigin: {
          sessionId: "ses_do_parent",
          turnId: "trn_do_parent",
        },
        promptText: "Check ticket 04 verbatim",
        resultText: "Verified",
        hasTranscriptGap: false,
        startedAt: t2,
        endedAt: t3,
      };
      const childSessionOnly: AgentSession = {
        sessionId: "ses_do_child_session_only",
        nodeId: "node-do-cli",
        lifecycle: "open",
        summaryStatus: "created",
        executionTarget: target,
        effortSelection: "harness_default",
        workspace,
        archiveMode: "hub",
        archiveHubUrl: hub.baseUrl,
        allowNestedDispatch: false,
        dispatchOrigin: {
          sessionId: "ses_do_parent",
        },
        nativeContextRecoverable: false,
        turnCount: 0,
        createdAt: t2,
        updatedAt: t2,
      };

      const batch = buildTestBatch({
        nodeId: "node-do-cli",
        sentAt: t3,
        sessions: [
          {
            factId: "fct_000000000000000000002221",
            observedAt: t0,
            session: parentSession,
          },
          {
            factId: "fct_000000000000000000002222",
            observedAt: t1,
            session: childSession,
          },
          {
            factId: "fct_000000000000000000002223",
            observedAt: t2,
            session: childSessionOnly,
          },
        ],
        turns: [
          {
            factId: "fct_000000000000000000002224",
            observedAt: t0,
            turn: parentTurn,
          },
          {
            factId: "fct_000000000000000000002225",
            observedAt: t2,
            turn: childTurn,
          },
        ],
      });
      const ingestRes = await ingestClient.api.v2.ingest.batch.$post(
        { json: batch },
        { headers: ingestHeaders },
      );
      assert.equal(ingestRes.status, 200);

      // 1. --help and --schema contract checks.
      const helpRun = await runHubCli({
        args: ["dispatched", "--help"],
        env: {},
      });
      assert.equal(helpRun.exitCode, 0, helpRun.stderr);
      assert.match(helpRun.stdout, /--cursor <nextCursor>/u);
      assert.match(helpRun.stdout, /--limit <n>/u);

      const schemaRun = await runHubCli({
        args: ["dispatched", "--schema"],
        env: {},
      });
      assert.equal(schemaRun.exitCode, 0, schemaRun.stderr);
      const schemaDoc = JSON.parse(schemaRun.stdout) as {
        readonly name: string;
        readonly examples: readonly unknown[];
      };
      assert.equal(schemaDoc.name, "dispatched");
      assert.ok(schemaDoc.examples.length >= 1);

      // 2. Paginated session-scoped dispatched query (structured + NextCursor text).
      const p1Run = await runHubCli({
        args: ["dispatched", "ses_do_parent", "--limit", "1"],
        env: readEnv,
      });
      assert.equal(p1Run.exitCode, 0, p1Run.stderr);
      const p1 = hubDispatchedPageResponseSchema.parse(
        parseStructuredData(p1Run.stdout),
      );
      assert.equal(p1.scope, "session");
      assert.equal(p1.items.length, 1);
      assert.equal(p1.items[0]?.childSessionId, "ses_do_child");
      assert.equal(p1.items[0]?.childArchived, true);
      assert.ok(p1.nextCursor !== undefined);

      const p1TextRun = await runHubCli({
        args: [
          "dispatched",
          "ses_do_parent",
          "--limit",
          "1",
          "--output",
          "text",
        ],
        env: readEnv,
      });
      assert.equal(p1TextRun.exitCode, 0, p1TextRun.stderr);
      assert.match(
        p1TextRun.stdout,
        /Dispatched \(scope=session id=ses_do_parent/u,
      );
      assert.match(p1TextRun.stdout, /child=ses_do_child/u);
      assert.match(p1TextRun.stdout, /childArchived=true/u);
      assert.match(p1TextRun.stdout, /NextCursor: /u);

      const p2Run = await runHubCli({
        args: [
          "dispatched",
          "ses_do_parent",
          "--limit",
          "2",
          "--cursor",
          p1.nextCursor,
        ],
        env: readEnv,
      });
      assert.equal(p2Run.exitCode, 0, p2Run.stderr);
      const p2 = hubDispatchedPageResponseSchema.parse(
        parseStructuredData(p2Run.stdout),
      );
      assert.equal(p2.items.length, 2);
      assert.equal(p2.nextCursor, undefined);
      assert.equal(p2.items[0]?.childTurnId, "trn_do_child");
      assert.equal(p2.items[1]?.childSessionId, "ses_do_child_session_only");
      assert.equal(p2.items[1]?.parentTurnId, undefined);

      // 3. Turn-scoped dispatched query routes by trn_ prefix.
      const turnDispatchedRun = await runHubCli({
        args: ["dispatched", "trn_do_parent"],
        env: readEnv,
      });
      assert.equal(turnDispatchedRun.exitCode, 0, turnDispatchedRun.stderr);
      const turnDispatched = hubDispatchedPageResponseSchema.parse(
        parseStructuredData(turnDispatchedRun.stdout),
      );
      assert.equal(turnDispatched.scope, "turn");
      assert.equal(turnDispatched.items.length, 2);

      // 4. session and turn details expose DispatchOrigin and InspectMore hint.
      const sesRun = await runHubCli({
        args: ["session", "ses_do_child"],
        env: readEnv,
      });
      assert.equal(sesRun.exitCode, 0, sesRun.stderr);
      const sesDetail = hubSessionDetailResponseSchema.parse(
        parseStructuredData(sesRun.stdout),
      );
      assert.deepStrictEqual(sesDetail.session.dispatchOrigin, {
        sessionId: "ses_do_parent",
        turnId: "trn_do_parent",
      });

      const sesTextRun = await runHubCli({
        args: ["session", "ses_do_child", "--output", "text"],
        env: readEnv,
      });
      assert.equal(sesTextRun.exitCode, 0, sesTextRun.stderr);
      assert.match(
        sesTextRun.stdout,
        /DispatchOrigin: session=ses_do_parent turn=trn_do_parent/u,
      );
      assert.match(
        sesTextRun.stdout,
        /InspectMore:.*star-hub dispatched ses_do_child/u,
      );

      const sesOnlyTextRun = await runHubCli({
        args: ["session", "ses_do_child_session_only", "--output", "text"],
        env: readEnv,
      });
      assert.equal(sesOnlyTextRun.exitCode, 0, sesOnlyTextRun.stderr);
      assert.match(
        sesOnlyTextRun.stdout,
        /DispatchOrigin: session=ses_do_parent \(turn unknown\)/u,
      );

      const turnRun = await runHubCli({
        args: ["turn", "trn_do_child"],
        env: readEnv,
      });
      assert.equal(turnRun.exitCode, 0, turnRun.stderr);
      const turnDetail = hubTurnDetailResponseSchema.parse(
        parseStructuredData(turnRun.stdout),
      );
      assert.deepStrictEqual(turnDetail.turn.dispatchOrigin, {
        sessionId: "ses_do_parent",
        turnId: "trn_do_parent",
      });

      const turnTextRun = await runHubCli({
        args: ["turn", "trn_do_child", "--output", "text"],
        env: readEnv,
      });
      assert.equal(turnTextRun.exitCode, 0, turnTextRun.stderr);
      assert.match(
        turnTextRun.stdout,
        /DispatchOrigin: session=ses_do_parent turn=trn_do_parent/u,
      );
      assert.match(
        turnTextRun.stdout,
        /InspectMore:.*star-hub dispatched trn_do_child/u,
      );

      // 5. Missing ID returns exit 1 notFound / NOT_FOUND.
      const missingRun = await runHubCli({
        args: ["dispatched", "ses_missing_do"],
        env: readEnv,
      });
      assert.equal(missingRun.exitCode, 1);
      assert.match(missingRun.stderr, /NOT_FOUND/u);

      // 6. STAR_MANAGED=1 rejects dispatched with zero side effects.
      const managedRun = await runHubCli({
        args: ["dispatched", "ses_do_parent"],
        env: { ...readEnv, STAR_MANAGED: "1" },
      });
      assert.equal(managedRun.exitCode, 1);
      assert.equal(managedRun.stdout, "");
      assert.match(managedRun.stderr, /MANAGED_RECURSION_FORBIDDEN/u);
    } finally {
      await hub.stop();
    }
  });
});
