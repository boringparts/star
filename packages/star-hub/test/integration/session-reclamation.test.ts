import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, it } from "node:test";

import {
  archiveFactSchema,
  computeArchiveFactContentSha256,
  hubExecutionEventsPageResponseSchema,
  hubSessionDetailResponseSchema,
  type AgentSession,
  type ArchiveFact,
} from "@star/protocol";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  TEST_INGEST_TOKEN,
  TEST_READ_TOKEN,
  startBuiltHubServer,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function testRuntime(options: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: process.cwd(),
    env: options.env,
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

function makeFact(options: {
  readonly factId: string;
  readonly factType: "session_state" | "worktree_reclamation";
  readonly nodeId: string;
  readonly observedAt: string;
  readonly subject: Record<string, unknown>;
  readonly payload: Record<string, unknown>;
}): ArchiveFact {
  const placeholder = "0".repeat(64);
  const normalized = archiveFactSchema.parse({
    ...options,
    contentSha256: placeholder,
  });
  return {
    ...normalized,
    contentSha256: computeArchiveFactContentSha256({
      factId: normalized.factId,
      factType: normalized.factType,
      nodeId: normalized.nodeId,
      observedAt: normalized.observedAt,
      subject: normalized.subject,
      payload: normalized.payload,
    }),
  };
}

function parseData<T>(stdout: string): T {
  const env = JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly data: T;
  };
  assert.equal(env.schemaVersion, "3");
  assert.equal(env.kind, "data");
  return env.data;
}

void describe("star-hub execution-events session facts and upgraded session summary", () => {
  void it("queries separate close and reclamation facts via execution-events with pagination, text output, and non-regressive session view", async (t) => {
    const hub = await startBuiltHubServer();
    t.after(async () => {
      await hub.stop();
    });

    const sid = "ses_cli_hist_1";
    const closeSession: AgentSession = {
      sessionId: sid,
      nodeId: "node-cli-17",
      lifecycle: "closed",
      summaryStatus: "closed",
      executionTarget: { harness: "mcode", model: "acme/shared-model" },
      effortSelection: "harness_default",
      workspace: {
        mode: "worktree",
        requestedCwd: "/tmp/repo",
        effectiveCwd: `/tmp/wt/${sid}`,
        repoRoot: "/tmp/repo",
        worktreePath: `/tmp/wt/${sid}`,
        baseCommit: "1111111111111111111111111111111111111111",
        keepWorktree: false,
        worktreeRetained: true,
        worktreeRetainedReason: "shared_in_use",
        worktreeRetainedDetail: "Retained while shared reviewer is active.",
      },
      archiveMode: "hub",
      archiveHubUrl: hub.baseUrl,
      allowNestedDispatch: false,
      nativeContextRecoverable: false,
      turnCount: 0,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:05:00.000Z",
      closedAt: "2026-12-01T09:05:00.000Z",
    };

    const closeFact = makeFact({
      factId: "fct_000000000000000000001701",
      factType: "session_state",
      nodeId: "node-cli-17",
      observedAt: "2026-12-01T09:05:00.000Z",
      subject: { sessionId: sid },
      payload: closeSession,
    });
    const reclaimFact = makeFact({
      factId: "fct_000000000000000000001702",
      factType: "worktree_reclamation",
      nodeId: "node-cli-17",
      observedAt: "2026-12-01T09:10:00.000Z",
      subject: { sessionId: sid },
      payload: {
        worktreePath: `/tmp/wt/${sid}`,
        repoRoot: "/tmp/repo",
        baseCommit: "1111111111111111111111111111111111111111",
        outcome: "reclaimed",
        reclamation: {
          reclaimedAt: "2026-12-01T09:09:59.000Z",
          commitHash: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          preservedGitRef: `refs/star/sessions/${sid}`,
        },
      },
    });

    // Deliver out of order: reclamation arrives before close!
    const ingestRes = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_INGEST_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        nodeId: "node-cli-17",
        sentAt: "2026-12-01T09:10:01.000Z",
        blobs: [],
        facts: [reclaimFact, closeFact],
      }),
    });
    assert.equal(ingestRes.status, 200);

    const env = {
      STAR_HUB_READ_URL: hub.baseUrl,
      STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
    };

    // Structured pagination with limit=1
    const p1Run = testRuntime({
      args: ["execution-events", "--session", sid, "--limit", "1"],
      env,
    });
    assert.equal(await runCli(p1Run.runtime), 0, p1Run.stderr());
    const p1 = hubExecutionEventsPageResponseSchema.parse(
      parseData(p1Run.stdout()),
    );
    assert.equal(p1.items.length, 1);
    assert.equal(p1.items[0]?.factId, closeFact.factId);
    assert.equal(p1.items[0]?.factType, "session_state");
    assert.ok(p1.nextCursor !== undefined);

    // Text mode exposes copy-pasteable NextCursor:
    const p1TextRun = testRuntime({
      args: [
        "execution-events",
        "--session",
        sid,
        "--limit",
        "1",
        "--output",
        "text",
      ],
      env,
    });
    assert.equal(await runCli(p1TextRun.runtime), 0, p1TextRun.stderr());
    assert.match(p1TextRun.stdout(), /\[session_state\]/u);
    assert.match(p1TextRun.stdout(), /lifecycle=closed/u);
    const cursorMatch = /^NextCursor: (.+)$/mu.exec(p1TextRun.stdout());
    assert.ok(cursorMatch?.[1] !== undefined);

    const p2Run = testRuntime({
      args: [
        "execution-events",
        "--session",
        sid,
        "--limit",
        "1",
        "--cursor",
        cursorMatch[1],
      ],
      env,
    });
    assert.equal(await runCli(p2Run.runtime), 0, p2Run.stderr());
    const p2 = hubExecutionEventsPageResponseSchema.parse(
      parseData(p2Run.stdout()),
    );
    assert.equal(p2.items.length, 1);
    assert.equal(p2.items[0]?.factId, reclaimFact.factId);
    assert.equal(p2.items[0]?.factType, "worktree_reclamation");
    assert.equal(p2.nextCursor, undefined);

    // Text mode for reclamation line
    const p2TextRun = testRuntime({
      args: [
        "execution-events",
        "--session",
        sid,
        "--limit",
        "1",
        "--cursor",
        cursorMatch[1],
        "--output",
        "text",
      ],
      env,
    });
    assert.equal(await runCli(p2TextRun.runtime), 0, p2TextRun.stderr());
    assert.match(p2TextRun.stdout(), /\[worktree_reclamation\]/u);
    assert.match(p2TextRun.stdout(), /outcome=reclaimed/u);

    // Upgraded session detail must stay reclaimed despite late close arrival.
    const sesRun = testRuntime({ args: ["session", sid], env });
    assert.equal(await runCli(sesRun.runtime), 0, sesRun.stderr());
    const sesDetail = hubSessionDetailResponseSchema.parse(
      parseData(sesRun.stdout()),
    );
    assert.equal(sesDetail.session.workspace.worktreeRetained, false);
    assert.equal(
      sesDetail.session.workspace.reclamation?.commitHash,
      "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    );

    const sesTextRun = testRuntime({
      args: ["session", sid, "--output", "text"],
      env,
    });
    assert.equal(await runCli(sesTextRun.runtime), 0, sesTextRun.stderr());
    assert.match(sesTextRun.stdout(), /ReclamationHistory/u);
    assert.match(
      sesTextRun.stdout(),
      new RegExp(`star-hub execution-events --session ${sid}`, "u"),
    );

    // Valid filter with no matches returns exit 0 empty list; session detail returns exit 1 NOT_FOUND.
    const emptyRun = testRuntime({
      args: ["execution-events", "--session", "ses_absent"],
      env,
    });
    assert.equal(await runCli(emptyRun.runtime), 0, emptyRun.stderr());
    assert.deepStrictEqual(
      hubExecutionEventsPageResponseSchema.parse(parseData(emptyRun.stdout())),
      { items: [] },
    );

    const missingRun = testRuntime({
      args: ["session", "ses_absent"],
      env,
    });
    assert.equal(await runCli(missingRun.runtime), 1);
    assert.match(missingRun.stderr(), /NOT_FOUND/u);
  });

  void it("distinguishes final explicit_keep from reclaimed and non-final retained in execution-events and session text outputs", async (t) => {
    const hub = await startBuiltHubServer();
    t.after(async () => {
      await hub.stop();
    });

    const sidFinal = "ses_cli_final_keep_1";
    const sidNonFinal = "ses_cli_nonfinal_1";

    const finalSession: AgentSession = {
      sessionId: sidFinal,
      nodeId: "node-cli-18",
      lifecycle: "closed",
      summaryStatus: "closed",
      executionTarget: { harness: "mcode", model: "acme/shared-model" },
      effortSelection: "harness_default",
      workspace: {
        mode: "worktree",
        requestedCwd: "/tmp/repo",
        effectiveCwd: `/tmp/wt/${sidFinal}`,
        repoRoot: "/tmp/repo",
        worktreePath: `/tmp/wt/${sidFinal}`,
        baseCommit: "1111111111111111111111111111111111111111",
        keepWorktree: true,
        worktreeRetained: true,
      },
      archiveMode: "hub",
      archiveHubUrl: hub.baseUrl,
      allowNestedDispatch: false,
      nativeContextRecoverable: false,
      turnCount: 0,
      createdAt: "2026-12-01T09:00:00.000Z",
      updatedAt: "2026-12-01T09:05:00.000Z",
      closedAt: "2026-12-01T09:05:00.000Z",
    };
    const nonFinalSession: AgentSession = {
      ...finalSession,
      sessionId: sidNonFinal,
      workspace: {
        ...finalSession.workspace,
        effectiveCwd: `/tmp/wt/${sidNonFinal}`,
        worktreePath: `/tmp/wt/${sidNonFinal}`,
        keepWorktree: false,
      },
    };

    const facts = [
      makeFact({
        factId: "fct_000000000000000000001801",
        factType: "session_state",
        nodeId: "node-cli-18",
        observedAt: "2026-12-01T09:05:00.000Z",
        subject: { sessionId: sidFinal },
        payload: finalSession,
      }),
      makeFact({
        factId: "fct_000000000000000000001802",
        factType: "worktree_reclamation",
        nodeId: "node-cli-18",
        observedAt: "2026-12-01T09:06:00.000Z",
        subject: { sessionId: sidFinal },
        payload: {
          worktreePath: `/tmp/wt/${sidFinal}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "explicit_keep",
          retentionDetail: "Kept permanently.",
          final: true,
        },
      }),
      makeFact({
        factId: "fct_000000000000000000001803",
        factType: "session_state",
        nodeId: "node-cli-18",
        observedAt: "2026-12-01T09:05:00.000Z",
        subject: { sessionId: sidNonFinal },
        payload: nonFinalSession,
      }),
      makeFact({
        factId: "fct_000000000000000000001804",
        factType: "worktree_reclamation",
        nodeId: "node-cli-18",
        observedAt: "2026-12-01T09:06:00.000Z",
        subject: { sessionId: sidNonFinal },
        payload: {
          worktreePath: `/tmp/wt/${sidNonFinal}`,
          repoRoot: "/tmp/repo",
          baseCommit: "1111111111111111111111111111111111111111",
          outcome: "retained",
          retentionReason: "dirty_workspace",
          retentionDetail: "Uncommitted edits.",
        },
      }),
    ];

    const ingestRes = await fetch(`${hub.baseUrl}/api/v2/ingest/batch`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_INGEST_TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        nodeId: "node-cli-18",
        sentAt: "2026-12-01T09:06:01.000Z",
        blobs: [],
        facts,
      }),
    });
    assert.equal(ingestRes.status, 200);

    const env = {
      STAR_HUB_READ_URL: hub.baseUrl,
      STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
    };

    const finalEventsRun = testRuntime({
      args: [
        "execution-events",
        "--session",
        sidFinal,
        "--kind",
        "worktree_reclamation",
        "--output",
        "text",
      ],
      env,
    });
    assert.equal(
      await runCli(finalEventsRun.runtime),
      0,
      finalEventsRun.stderr(),
    );
    assert.match(
      finalEventsRun.stdout(),
      /outcome=retained final=true retentionReason=explicit_keep/u,
    );

    const nonFinalEventsRun = testRuntime({
      args: [
        "execution-events",
        "--session",
        sidNonFinal,
        "--kind",
        "worktree_reclamation",
        "--output",
        "text",
      ],
      env,
    });
    assert.equal(
      await runCli(nonFinalEventsRun.runtime),
      0,
      nonFinalEventsRun.stderr(),
    );
    assert.match(
      nonFinalEventsRun.stdout(),
      /outcome=retained retentionReason=dirty_workspace/u,
    );
    assert.doesNotMatch(nonFinalEventsRun.stdout(), /final=true/u);

    const finalSesText = testRuntime({
      args: ["session", sidFinal, "--output", "text"],
      env,
    });
    assert.equal(await runCli(finalSesText.runtime), 0, finalSesText.stderr());
    assert.match(
      finalSesText.stdout(),
      /outcome=retained final=true retentionReason=explicit_keep/u,
    );
    assert.doesNotMatch(finalSesText.stdout(), /ReclamationHistory/u);

    const nonFinalSesText = testRuntime({
      args: ["session", sidNonFinal, "--output", "text"],
      env,
    });
    assert.equal(
      await runCli(nonFinalSesText.runtime),
      0,
      nonFinalSesText.stderr(),
    );
    assert.match(
      nonFinalSesText.stdout(),
      /WorktreeRetainedReason: dirty_workspace/u,
    );
    assert.doesNotMatch(nonFinalSesText.stdout(), /final=true/u);
    assert.doesNotMatch(nonFinalSesText.stdout(), /ReclamationHistory/u);
  });
});
