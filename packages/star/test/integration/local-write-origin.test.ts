import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { createStarClient } from "../../src/client/index.ts";
import { createTicketsClient } from "../../src/tickets/index.ts";
import { packageRoot, withIsolatedTestEnv } from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);

const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");
const TICKETS_SDK_PATH = path.join(packageRoot, "src/tickets/index.ts");

type CliRunResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

type CapturedCommandResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly workerPid: number;
  readonly nativeSessionId: string;
  readonly hasCallerToken: boolean;
  readonly hasSessionIdEnv: boolean;
  readonly hasNestedHintEnv: boolean;
  readonly hasWorkerToken: boolean;
  readonly hubVars: readonly string[];
};

const CLI_PREFIX = [
  "--disable-warning=ExperimentalWarning",
  "--conditions=source",
  STAR_CLI_PATH,
];

function stripManagedEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (
      key.startsWith("STAR_MANAGED") ||
      key.startsWith("STAR_HUB_") ||
      key === "CODEX_THREAD_ID" ||
      key === "OPENCODE_SESSION_ID" ||
      key === "MCODE_SESSION_ID" ||
      key === "AGY_SESSION_ID"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

async function runStarCli(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [...CLI_PREFIX, ...args],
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

function readCapturedResult(filePath: string): CapturedCommandResult {
  return JSON.parse(readFileSync(filePath, "utf8")) as CapturedCommandResult;
}

async function waitForFile(
  filePath: string,
  timeoutMs = 15_000,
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

async function closeAllOpenSessions(
  client: ReturnType<typeof createStarClient>,
): Promise<void> {
  const listed = await client.listSessions({ allRepos: true, limit: 200 });
  for (const session of listed.items) {
    await client.closeSession({ sessionId: session.sessionId });
  }
}

function collectFilesRecursive(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function assertNoOriginInProjectFiles(
  projectDir: string,
  forbiddenSubstrings: readonly string[],
): void {
  for (const filePath of collectFilesRecursive(projectDir)) {
    const raw = readFileSync(filePath, "utf8");
    for (const marker of [
      "originSessionId",
      "originTurnId",
      "originArchiveMode",
      "originArchiveHubUrl",
      "origin_session_id",
      "origin_turn_id",
      ...forbiddenSubstrings,
    ]) {
      assert.equal(
        raw.includes(marker),
        false,
        `Unexpected origin marker '${marker}' leaked into project file '${filePath}'`,
      );
    }
  }
}

function assertManagedForbiddenCliResult(
  result: {
    readonly status: number;
    readonly stdout: string;
    readonly stderr: string;
  },
  label: string,
): void {
  assert.equal(
    result.status,
    1,
    `Expected exit 1 for ${label}, got ${String(result.status)} stdout=${result.stdout} stderr=${result.stderr}`,
  );
  assert.equal(result.stdout, "", `Expected empty stdout for ${label}`);
  const body = parseJson<{
    readonly variant: string;
    readonly data: { readonly code: string };
  }>(result.stderr);
  assert.equal(
    body.variant,
    "managedForbidden",
    `variant mismatch for ${label}`,
  );
  assert.equal(
    body.data.code,
    "MANAGED_RECURSION_FORBIDDEN",
    `code mismatch for ${label}`,
  );
}

void describe("local ticket write-origin tracing", () => {
  void it("traces only actual writes (not prompt-mentioned or read tickets), keeps per-write content snapshots across later edits, and enforces permissions without a Hub", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const cleanEnv = stripManagedEnv(ctx.env);
      const projectDir = path.join(ctx.rootDir, "tickets-project");
      const configPath = path.join(projectDir, "star-tickets.json");
      const outDir = path.join(ctx.rootDir, "out");
      const extraGraphDir = path.join(ctx.rootDir, "extra-graph");
      const forkedGraphDir = path.join(ctx.rootDir, "forked-graph");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });
      mkdirSync(extraGraphDir, { recursive: true });
      mkdirSync(forkedGraphDir, { recursive: true });

      const tickets = createTicketsClient({ cwd: projectDir, env: cleanEnv });
      const graph = await tickets.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      await tickets.createTicket({
        configPath,
        id: "01",
        status: "resolved",
        body: "# Prerequisite 01\n",
      });
      await tickets.createTicket({
        configPath,
        id: "04",
        status: "open",
        body: "# Ticket 04 Review Target\n\nPrompt asks to review 04 only.\n",
      });
      await tickets.createTicket({
        configPath,
        id: "07",
        status: "open",
        body: "# Ticket 07 Original Body\n\nVersion zero.\n",
      });

      // Prepare a separate graph so we also cover fork-id and init inside a managed turn.
      const forkedConfigPath = path.join(forkedGraphDir, "star-tickets.json");
      await tickets.initGraph({
        configPath: forkedConfigPath,
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });

      const batchInputPath = path.join(outDir, "batch.json");
      writeFileSync(
        batchInputPath,
        JSON.stringify({
          tickets: [
            {
              id: "09",
              status: "open",
              blockedBy: ["01"],
              body: "# Ticket 09 Batch Body\n",
            },
          ],
        }),
        "utf8",
      );

      // Script run inside the unauthorized managed turn to write via SDK and verify turn lookup rejection.
      const sdkProbePath = path.join(outDir, "turn-sdk-probe.mjs");
      writeFileSync(
        sdkProbePath,
        `
import assert from "node:assert/strict";
import { createTicketsClient, isStarTicketsError } from ${JSON.stringify(new URL(`file://${TICKETS_SDK_PATH}`).href)};

const configPath = process.argv[2];
const projectDir = process.argv[3];
const extraGraphDir = process.argv[4];
const forkedConfigPath = process.argv[5];

const tickets = createTicketsClient({ cwd: projectDir, env: process.env });
await tickets.showTicket({ configPath, ticketId: "04" });
const created08 = await tickets.createTicket({
  configPath,
  id: "08",
  status: "open",
  blockedBy: ["07"],
  body: "# Ticket 08 Turn Snapshot\\n\\nCaptured inside turn.\\n",
});
assert.equal(created08.historyRecorded, true);
await tickets.updateTicketDeps({
  configPath,
  ticketId: "07",
  blockedBy: ["01"],
});

const extraTickets = createTicketsClient({ cwd: extraGraphDir, env: process.env });
await extraTickets.initGraph({
  ticketsDir: "issues",
  completedStatuses: ["resolved"],
});
await extraTickets.syncGraph();
await tickets.forkGraphId({ configPath: forkedConfigPath });

await assert.rejects(
  () => tickets.listHistory({ turnId: "trn_probe" }),
  (err) =>
    isStarTicketsError(err) &&
    err.category === "managed_forbidden" &&
    err.code === "MANAGED_RECURSION_FORBIDDEN",
);
console.log(JSON.stringify({ ok: true }));
`,
        "utf8",
      );

      const outs = {
        show04: path.join(outDir, "show-04.json"),
        list: path.join(outDir, "list.json"),
        check: path.join(outDir, "check.json"),
        status07: path.join(outDir, "status-07.json"),
        batch09: path.join(outDir, "batch-09.json"),
        sdkProbe: path.join(outDir, "sdk-probe.json"),
        cliTurnDenied: path.join(outDir, "cli-turn-denied.json"),
      };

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
            matchPromptIncludes: "REVIEW_04_WRITE_07",
            resultText: "review-complete-no-ticket-embedded",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "show",
                  "04",
                  "--config",
                  configPath,
                ],
                outputFile: outs.show04,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "list",
                  "--config",
                  configPath,
                ],
                outputFile: outs.list,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "check",
                  "--config",
                  configPath,
                ],
                outputFile: outs.check,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "status",
                  "07",
                  "--status",
                  "in_progress",
                  "--config",
                  configPath,
                ],
                outputFile: outs.status07,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "batch",
                  "--input",
                  batchInputPath,
                  "--config",
                  configPath,
                ],
                outputFile: outs.batch09,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  sdkProbePath,
                  configPath,
                  projectDir,
                  extraGraphDir,
                  forkedConfigPath,
                ],
                outputFile: outs.sdkProbe,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "history",
                  "--turn",
                  "trn_probe",
                ],
                outputFile: outs.cliTurnDenied,
              },
            ],
          },
        ],
      });

      const client = createStarClient({ cwd: ctx.repoDir, env: cleanEnv });
      const run = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "REVIEW_04_WRITE_07: please review ticket 04.",
      });
      assert.equal(run.session.allowNestedDispatch, false);
      assert.equal(run.turn.status, "completed");

      const show04Res = readCapturedResult(outs.show04);
      assert.equal(show04Res.hasCallerToken, false);
      assert.equal(show04Res.hasWorkerToken, true);
      assert.equal(show04Res.status, 0, show04Res.stderr);
      assert.equal(readCapturedResult(outs.list).status, 0);
      assert.equal(readCapturedResult(outs.check).status, 0);
      assert.equal(readCapturedResult(outs.status07).status, 0);
      assert.equal(readCapturedResult(outs.batch09).status, 0);
      const sdkProbeRes = readCapturedResult(outs.sdkProbe);
      assert.equal(sdkProbeRes.status, 0, sdkProbeRes.stderr);
      assertManagedForbiddenCliResult(
        readCapturedResult(outs.cliTurnDenied),
        "unauthorized single-session CLI --turn",
      );

      // Edit ticket bodies externally and via Star AFTER the turn ended; original snapshots must remain intact.
      const ticket07Path = path.join(projectDir, "issues", "07.md");
      const ticket08Path = path.join(projectDir, "issues", "08.md");
      writeFileSync(
        ticket07Path,
        '---\nid: "07"\nstatus: "in_progress"\nblocked_by:\n  - "01"\n---\n\n# Ticket 07 Edited Later\n\nRewritten after turn.\n',
        "utf8",
      );
      writeFileSync(
        ticket08Path,
        '---\nid: "08"\nstatus: "open"\nblocked_by:\n  - "07"\n---\n\n# Ticket 08 Edited Later\n\nRewritten after turn.\n',
        "utf8",
      );
      await tickets.updateTicketStatus({
        configPath,
        ticketIds: ["07"],
        status: "resolved",
      });
      await tickets.updateTicketStatus({
        configPath,
        ticketIds: ["08"],
        status: "resolved",
      });

      const turnId = run.turn.turnId;
      const sessionId = run.session.sessionId;

      // Ticket 04 was only mentioned in prompt and read; its history has no origin link.
      const hist04 = await tickets.listHistory({ configPath, ticketId: "04" });
      assert.equal(hist04.items.length, 1);
      assert.equal(hist04.items[0]?.originSessionId, undefined);
      assert.equal(hist04.items[0]?.originTurnId, undefined);

      // Forward lookup on 07 shows turn origin on the writes from that turn and none on later external write.
      const hist07 = await tickets.listHistory({
        configPath,
        ticketId: "07",
        includeContent: true,
      });
      const turn07Obs = hist07.items.filter(
        (obs) => obs.originTurnId === turnId,
      );
      assert.equal(turn07Obs.length, 2); // status, deps
      for (const obs of turn07Obs) {
        assert.equal(obs.originSessionId, sessionId);
        assert.equal(obs.originArchiveMode, "local_only");
        assert.equal(obs.originArchiveHubUrl, undefined);
      }
      assert.equal(hist07.items[0]?.originTurnId, undefined);
      const status07Obs = turn07Obs.find((obs) => obs.operation === "status")!;
      assert.match(
        status07Obs.items[0]?.content ?? "",
        /Ticket 07 Original Body/u,
      );

      // Ticket 08's original body captured in the turn is still recoverable after rewrite.
      const hist08 = await tickets.listHistory({
        configPath,
        ticketId: "08",
        includeContent: true,
      });
      const create08Obs = hist08.items.find(
        (obs) => obs.operation === "create",
      )!;
      assert.equal(create08Obs.originSessionId, sessionId);
      assert.equal(create08Obs.originTurnId, turnId);
      assert.match(
        create08Obs.items[0]?.content ?? "",
        /Ticket 08 Turn Snapshot/u,
      );

      // Reverse lookup via CLI without --config or --graph-id returns all 7 write operations from the turn.
      const byTurnCli = await runStarCli(
        ["tickets", "history", "--turn", turnId, "--include-content"],
        { cwd: ctx.rootDir, env: cleanEnv },
      );
      assert.equal(byTurnCli.exitCode, 0, byTurnCli.stderr);
      const byTurnData = parseJson<{
        readonly data: {
          readonly turnId?: string;
          readonly ticketGraphId?: string;
          readonly items: readonly {
            readonly operation: string;
            readonly originSessionId?: string;
            readonly originTurnId?: string;
            readonly items: readonly {
              readonly ticketId: string;
              readonly content?: string;
            }[];
          }[];
        };
      }>(byTurnCli.stdout).data;
      assert.equal(byTurnData.turnId, turnId);
      assert.equal(byTurnData.ticketGraphId, undefined);
      assert.deepStrictEqual(
        byTurnData.items.map((obs) => obs.operation).toSorted(),
        ["batch", "create", "deps", "fork_id", "init", "status", "sync"],
      );
      const nonSyncTicketIds = byTurnData.items
        .filter((obs) => obs.operation !== "sync")
        .flatMap((obs) => obs.items.map((item) => item.ticketId));
      assert.equal(nonSyncTicketIds.includes("04"), false);
      assert.equal(nonSyncTicketIds.includes("07"), true);
      assert.equal(nonSyncTicketIds.includes("08"), true);
      assert.equal(nonSyncTicketIds.includes("09"), true);

      // Text output includes Origin line on forward & reverse queries.
      const byTurnText = await runStarCli(
        ["tickets", "history", "--turn", turnId, "--output", "text"],
        { cwd: ctx.rootDir, env: cleanEnv },
      );
      assert.equal(byTurnText.exitCode, 0, byTurnText.stderr);
      assert.match(byTurnText.stdout, new RegExp(`turn=${turnId}`, "u"));
      assert.match(
        byTurnText.stdout,
        new RegExp(`Origin: session=${sessionId} turn=${turnId}`, "u"),
      );

      // Reverse lookup filtered to one graph + pagination does not create new history.
      const totalBeforeReads = (
        await tickets.listHistory({ graphId: graph.ticketGraphId, limit: 200 })
      ).items.length;
      let cursor: string | undefined;
      const pagedIds: string[] = [];
      for (;;) {
        const page = await tickets.listHistory({
          turnId,
          graphId: graph.ticketGraphId,
          limit: 1,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        for (const obs of page.items) {
          pagedIds.push(obs.observationId);
        }
        if (page.nextCursor === undefined) {
          break;
        }
        cursor = page.nextCursor;
      }
      assert.equal(pagedIds.length, 4); // status, batch, create, deps
      assert.equal(new Set(pagedIds).size, 4);

      // Repeated reads of ordinary views must not add history or embed cross-side artifacts.
      const show07 = await tickets.showTicket({ configPath, ticketId: "07" });
      const listAll = await tickets.listTickets({ configPath });
      const checkRes = await tickets.checkGraph({ configPath });
      assert.equal("originTurnId" in show07.ticket, false);
      assert.equal("originSessionId" in show07.ticket, false);
      assert.equal(
        listAll.items.some((item) => "originTurnId" in item),
        false,
      );
      assert.equal("originTurnId" in checkRes, false);

      const waitStatus = await client.getTurnStatus({ turnId });
      const sessionStatus = await client.getSessionStatus({ sessionId });
      assert.equal(
        JSON.stringify(waitStatus).includes("Ticket 07 Original Body"),
        false,
      );
      assert.equal(
        JSON.stringify(sessionStatus).includes("Ticket 08 Turn Snapshot"),
        false,
      );

      const totalAfterReads = (
        await tickets.listHistory({ graphId: graph.ticketGraphId, limit: 200 })
      ).items.length;
      assert.equal(totalAfterReads, totalBeforeReads);

      // Project files contain zero origin fields or session/turn IDs.
      assertNoOriginInProjectFiles(projectDir, [sessionId, turnId]);
      assertNoOriginInProjectFiles(extraGraphDir, [sessionId, turnId]);
      assertNoOriginInProjectFiles(forkedGraphDir, [sessionId, turnId]);

      await closeAllOpenSessions(client);
    });
  });

  void it("leaves origin empty when two concurrent sessions share the same worker, directory, and execution window without native session identity", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const cleanEnv = stripManagedEnv(ctx.env);
      const projectDir = path.join(ctx.rootDir, "shared-tickets");
      const configPath = path.join(projectDir, "star-tickets.json");
      const flagsDir = path.join(ctx.rootDir, "flags");
      const outDir = path.join(ctx.rootDir, "out");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(flagsDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const tickets = createTicketsClient({ cwd: projectDir, env: cleanEnv });
      await tickets.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      await tickets.createTicket({
        configPath,
        id: "04",
        status: "open",
        body: "# Shared Read Target\n",
      });

      const aStarted = path.join(flagsDir, "a-started");
      const bStarted = path.join(flagsDir, "b-started");
      const aWriteOut = path.join(outDir, "a-write.json");
      const bWriteOut = path.join(outDir, "b-write.json");
      const aReadOut = path.join(outDir, "a-read.json");
      const releaseFile = path.join(flagsDir, "release");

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
            matchPrompt: "CONCURRENT_A",
            turnStartedFile: aStarted,
            waitForFileBeforeTurnComplete: releaseFile,
            resultText: "a-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "show",
                  "04",
                  "--config",
                  configPath,
                ],
                outputFile: aReadOut,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "create",
                  "--config",
                  configPath,
                  "--id",
                  "11",
                  "--status",
                  "open",
                  "--body",
                  "# Written by ambiguous session A\n",
                ],
                outputFile: aWriteOut,
              },
            ],
          },
          {
            matchPrompt: "CONCURRENT_B",
            turnStartedFile: bStarted,
            waitForFileBeforeTurnComplete: releaseFile,
            resultText: "b-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "create",
                  "--config",
                  configPath,
                  "--id",
                  "12",
                  "--status",
                  "open",
                  "--body",
                  "# Written by ambiguous session B\n",
                ],
                outputFile: bWriteOut,
              },
            ],
          },
        ],
      });

      const client = createStarClient({ cwd: ctx.repoDir, env: cleanEnv });
      const turnA = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CONCURRENT_A",
      });
      const turnB = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CONCURRENT_B",
      });

      await waitForFile(aStarted);
      await waitForFile(bStarted);
      writeFileSync(releaseFile, "go\n", "utf8");

      const waited = await client.waitForTurns({
        ids: [turnA.turn.turnId, turnB.turn.turnId],
        mode: "all",
      });
      assert.equal(
        waited.turns.every((item) => item.status === "completed"),
        true,
      );

      const resA = readCapturedResult(aWriteOut);
      const resB = readCapturedResult(bWriteOut);
      assert.equal(resA.status, 0, resA.stderr);
      assert.equal(resB.status, 0, resB.stderr);
      assert.equal(resA.workerPid, resB.workerPid);
      assert.equal(resA.hasCallerToken, false);

      // Ambiguous shared worker writes succeed with empty origin (never guessed from cwd/pid/overlap).
      const hist11 = await tickets.listHistory({ configPath, ticketId: "11" });
      const hist12 = await tickets.listHistory({ configPath, ticketId: "12" });
      assert.equal(hist11.items.length, 1);
      assert.equal(hist11.items[0]?.originSessionId, undefined);
      assert.equal(hist11.items[0]?.originTurnId, undefined);
      assert.equal(hist12.items.length, 1);
      assert.equal(hist12.items[0]?.originSessionId, undefined);
      assert.equal(hist12.items[0]?.originTurnId, undefined);

      // Reverse lookup for either overlapping turn returns empty.
      assert.deepStrictEqual(
        (await tickets.listHistory({ turnId: turnA.turn.turnId })).items,
        [],
      );
      assert.deepStrictEqual(
        (await tickets.listHistory({ turnId: turnB.turn.turnId })).items,
        [],
      );

      // Read-only ticket 04 has no modification history from turn A.
      const hist04 = await tickets.listHistory({ configPath, ticketId: "04" });
      assert.equal(hist04.items.length, 1);
      assert.equal(hist04.items[0]?.originTurnId, undefined);

      await closeAllOpenSessions(client);
    });
  });

  void it("enforces exclusive-worker turn lookup authorization, clears write origin after a shared worker serves two sessions, and rejects forged native env or tokens", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const cleanEnv = stripManagedEnv(ctx.env);
      const projectDir = path.join(ctx.rootDir, "shared-auth-tickets");
      const configPath = path.join(projectDir, "star-tickets.json");
      const outDir = path.join(ctx.rootDir, "out");
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const tickets = createTicketsClient({ cwd: projectDir, env: cleanEnv });
      await tickets.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const unauthSingleWriteOut = path.join(outDir, "unauth-write.json");
      const unauthSharedWriteOut = path.join(
        outDir,
        "unauth-shared-write.json",
      );
      const unauthTurnCliOut = path.join(outDir, "unauth-turn-cli.json");
      const unauthTurnSdkOut = path.join(outDir, "unauth-turn-sdk.json");
      const authWriteOut = path.join(outDir, "auth-write.json");
      const authTurnCliOut = path.join(outDir, "auth-turn-cli.json");
      const authTurnSdkOut = path.join(outDir, "auth-turn-sdk.json");

      const sdkTurnCheckPath = path.join(outDir, "sdk-turn-check.mjs");
      writeFileSync(
        sdkTurnCheckPath,
        `
import { createTicketsClient, isStarTicketsError } from ${JSON.stringify(new URL(`file://${TICKETS_SDK_PATH}`).href)};
const mode = process.argv[2];
const turnId = process.argv[3];
const cwd = process.argv[4];
const client = createTicketsClient({ cwd, env: process.env });
if (mode === "deny") {
  try {
    await client.listHistory({ turnId });
    process.exitCode = 9;
  } catch (err) {
    if (isStarTicketsError(err) && err.category === "managed_forbidden" && err.code === "MANAGED_RECURSION_FORBIDDEN") {
      console.log(JSON.stringify({ denied: true, code: err.code }));
    } else {
      console.error(String(err));
      process.exitCode = 8;
    }
  }
} else {
  const page = await client.listHistory({ turnId });
  console.log(JSON.stringify({ count: page.items.length, turnId: page.turnId }));
}
`,
        "utf8",
      );

      const client = createStarClient({ cwd: ctx.repoDir, env: cleanEnv });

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
            matchPrompt: "UNAUTH_SINGLE_WRITE",
            resultText: "unauth-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "create",
                  "--config",
                  configPath,
                  "--id",
                  "21",
                  "--status",
                  "open",
                  "--body",
                  "# Written by single-session ordinary worker\n",
                ],
                outputFile: unauthSingleWriteOut,
              },
            ],
          },
        ],
      });

      const unauthRun = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "UNAUTH_SINGLE_WRITE",
      });
      assert.equal(unauthRun.turn.status, "completed");

      const unauthSingleWrite = readCapturedResult(unauthSingleWriteOut);
      assert.equal(unauthSingleWrite.status, 0, unauthSingleWrite.stderr);
      assert.equal(unauthSingleWrite.hasCallerToken, false);

      // Reconfigure turn commands now that we know the exact unauth turnId and nativeSessionId.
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
            matchPrompt: "AUTH_EXCL_LOOKUP",
            resultText: "auth-lookup-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "create",
                  "--config",
                  configPath,
                  "--id",
                  "22",
                  "--status",
                  "open",
                  "--body",
                  "# Written by exclusive authorized session\n",
                ],
                outputFile: authWriteOut,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "history",
                  "--turn",
                  unauthRun.turn.turnId,
                ],
                outputFile: authTurnCliOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  sdkTurnCheckPath,
                  "allow",
                  unauthRun.turn.turnId,
                  projectDir,
                ],
                outputFile: authTurnSdkOut,
              },
            ],
          },
          {
            matchPrompt: "UNAUTH_SHARED_WRITE_AND_DENY",
            resultText: "unauth-shared-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "create",
                  "--config",
                  configPath,
                  "--id",
                  "23",
                  "--status",
                  "open",
                  "--body",
                  "# Written by shared ordinary worker\n",
                ],
                outputFile: unauthSharedWriteOut,
              },
              {
                bin: process.execPath,
                args: [
                  ...CLI_PREFIX,
                  "tickets",
                  "history",
                  "--turn",
                  unauthRun.turn.turnId,
                ],
                extraEnv: {
                  MCODE_SESSION_ID: unauthSingleWrite.nativeSessionId,
                },
                outputFile: unauthTurnCliOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  sdkTurnCheckPath,
                  "deny",
                  unauthRun.turn.turnId,
                  projectDir,
                ],
                extraEnv: {
                  MCODE_SESSION_ID: unauthSingleWrite.nativeSessionId,
                },
                outputFile: unauthTurnSdkOut,
              },
            ],
          },
        ],
      });

      const authRun = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "AUTH_EXCL_LOOKUP",
        allowNestedDispatch: true,
      });
      assert.equal(authRun.turn.status, "completed");

      const secondUnauthRun = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "UNAUTH_SHARED_WRITE_AND_DENY",
      });
      assert.equal(secondUnauthRun.turn.status, "completed");

      const authWrite = readCapturedResult(authWriteOut);
      const unauthSharedWrite = readCapturedResult(unauthSharedWriteOut);
      assert.notEqual(authWrite.workerPid, unauthSingleWrite.workerPid);
      assert.equal(unauthSharedWrite.workerPid, unauthSingleWrite.workerPid);
      assert.equal(authWrite.hasCallerToken, true);
      assert.equal(unauthSharedWrite.hasCallerToken, false);
      assert.equal(unauthSharedWrite.status, 0, unauthSharedWrite.stderr);

      // Single-session ordinary write (21) and exclusive authorized write (22) resolve origin;
      // write (23) after the ordinary worker serves a second session leaves origin empty.
      const hist21 = await tickets.listHistory({ configPath, ticketId: "21" });
      const hist22 = await tickets.listHistory({ configPath, ticketId: "22" });
      const hist23 = await tickets.listHistory({ configPath, ticketId: "23" });
      assert.equal(
        hist21.items[0]?.originSessionId,
        unauthRun.session.sessionId,
      );
      assert.equal(hist21.items[0]?.originTurnId, unauthRun.turn.turnId);
      assert.equal(hist22.items[0]?.originSessionId, authRun.session.sessionId);
      assert.equal(hist22.items[0]?.originTurnId, authRun.turn.turnId);
      assert.equal(hist23.items[0]?.originSessionId, undefined);
      assert.equal(hist23.items[0]?.originTurnId, undefined);

      // Authorized session on exclusive worker can reverse-lookup via both CLI and SDK.
      const authCli = readCapturedResult(authTurnCliOut);
      assert.equal(authCli.status, 0, authCli.stderr);
      assert.equal(
        parseJson<{ readonly data: { readonly items: readonly unknown[] } }>(
          authCli.stdout,
        ).data.items.length,
        1,
      );
      const authSdk = readCapturedResult(authTurnSdkOut);
      assert.equal(authSdk.status, 0, authSdk.stderr);
      assert.deepStrictEqual(parseJson(authSdk.stdout), {
        count: 1,
        turnId: unauthRun.turn.turnId,
      });

      // Unauthorized session on shared worker is rejected for both CLI and SDK --turn lookup even with forged MCODE_SESSION_ID.
      assertManagedForbiddenCliResult(
        readCapturedResult(unauthTurnCliOut),
        "shared-worker unauth CLI --turn with forged MCODE_SESSION_ID",
      );
      const unauthSdk = readCapturedResult(unauthTurnSdkOut);
      assert.equal(unauthSdk.status, 0, unauthSdk.stderr);
      assert.deepStrictEqual(parseJson(unauthSdk.stdout), {
        denied: true,
        code: "MANAGED_RECURSION_FORBIDDEN",
      });

      // Forged caller token + nested hint env is still rejected (fail closed).
      const forgedClient = createTicketsClient({
        cwd: projectDir,
        env: {
          ...cleanEnv,
          STAR_MANAGED: "1",
          STAR_MANAGED_STATE_DIR: ctx.stateDir,
          STAR_MANAGED_CALLER_TOKEN: "ctok_forged",
          STAR_MANAGED_NESTED_DISPATCH: "1",
        },
      });
      await assert.rejects(
        () => forgedClient.listHistory({ turnId: unauthRun.turn.turnId }),
        (err: unknown) =>
          typeof err === "object" &&
          err !== null &&
          (err as { readonly code?: unknown }).code ===
            "MANAGED_RECURSION_FORBIDDEN",
      );

      await closeAllOpenSessions(client);
    });
  });
});
