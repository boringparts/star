import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { createStarTicketsClient } from "../../src/tickets/index.ts";
import { packageRoot, withIsolatedTestEnv } from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);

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

const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");
const TICKETS_SDK_PATH = path.join(packageRoot, "src/tickets/index.ts");
const STAR_CLIENT_SDK_PATH = path.join(packageRoot, "src/client/index.ts");

async function runCliBin(
  entryPath: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly input?: string;
  },
): Promise<CliRunResult> {
  if (options.input !== undefined) {
    const { spawn } = await import("node:child_process");
    return await new Promise<CliRunResult>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          entryPath,
          ...args,
        ],
        {
          cwd: options.cwd,
          env: options.env,
          stdio: ["pipe", "pipe", "pipe"],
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
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 30_000);
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
      child.stdin.end(options.input, "utf8");
    });
  }
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        entryPath,
        ...args,
      ],
      {
        cwd: options.cwd,
        env: options.env,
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

function runStarCli(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly input?: string;
  },
): Promise<CliRunResult> {
  return runCliBin(STAR_CLI_PATH, args, options);
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

function readCapturedResult(filePath: string): CapturedCommandResult {
  return JSON.parse(readFileSync(filePath, "utf8")) as CapturedCommandResult;
}

function readTurnExecLog(
  filePath: string,
): readonly { readonly sessionId: string; readonly prompt: string }[] {
  if (!existsSync(filePath)) {
    return [];
  }
  return readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly sessionId: string;
          readonly prompt: string;
        },
    );
}

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function stripHubEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("STAR_HUB_")) {
      cleaned[key] = value;
    }
  }
  return cleaned;
}

async function closeAllOpenSessions(
  client: ReturnType<typeof createStarClient>,
): Promise<void> {
  const listed = await client.listSessions({ allRepos: true, limit: 200 });
  for (const session of listed.items) {
    await client.closeSession({ sessionId: session.sessionId });
  }
}

function assertManagedForbiddenResult(
  result: CapturedCommandResult,
  label: string,
): void {
  assert.equal(
    result.status,
    1,
    `Expected managed rejection exit 1 for ${label}, got ${String(result.status)} stdout=${result.stdout} stderr=${result.stderr}`,
  );
  assert.equal(
    result.stdout,
    "",
    `Expected empty stdout on managed rejection for ${label}`,
  );
  const body = parseJson<{
    readonly schemaVersion: string;
    readonly outputMode: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: { readonly code: string };
  }>(result.stderr);
  assert.equal(body.schemaVersion, "3", `schemaVersion mismatch for ${label}`);
  assert.equal(
    body.outputMode,
    "structured",
    `outputMode mismatch for ${label}`,
  );
  assert.equal(body.kind, "failure", `kind mismatch for ${label}`);
  assert.equal(
    body.variant,
    "managedForbidden",
    `variant mismatch for ${label}`,
  );
  assert.equal(
    body.data.code,
    "MANAGED_RECURSION_FORBIDDEN",
    `error code mismatch for ${label}`,
  );
}

void describe("managed sub-agent independent ticket read/write and dispatch decoupling", () => {
  void it("allows an unauthorized managed sub-agent to read and write local tickets via CLI and SDK while stripping STAR_HUB_* and rejecting session controls, node setup, daemon controls, and discovery flags", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        extraEnv: {
          STAR_HUB_INGEST_URL: "https://ingest.example.invalid",
          STAR_HUB_INGEST_TOKEN: "secret-ingest-token",
          STAR_HUB_READ_URL: "https://read.example.invalid",
          STAR_HUB_READ_TOKEN: "secret-read-token",
        },
      },
      async (ctx) => {
        const ticketProjectDir = path.join(ctx.rootDir, "tickets-project");
        const configPath = path.join(ticketProjectDir, "star-tickets.json");
        const outDir = path.join(ctx.rootDir, "out");
        mkdirSync(ticketProjectDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });

        const issuesDir = path.join(ticketProjectDir, "issues");
        mkdirSync(issuesDir, { recursive: true });
        const ticketsClient = createStarTicketsClient({
          cwd: ticketProjectDir,
          env: ctx.env,
        });
        await ticketsClient.initGraph({
          configPath,
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        writeFileSync(
          path.join(issuesDir, "01.md"),
          '---\nid: "01"\nstatus: "resolved"\nblocked_by: []\n---\n\n# Prerequisite 01\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "06.md"),
          '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Managed Tickets\n\nKeep body intact.\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "08.md"),
          '---\nid: "08"\nstatus: "open"\nblocked_by: []\n---\n\n# Prewritten 08 for SDK update in managed env\n',
          "utf8",
        );

        const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
        const otherSession = await client.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
        });
        const daemonBefore = await client.getDaemonStatus();
        assert.equal(daemonBefore.running, true);
        const configFilePath = path.join(ctx.stateDir, "config.json");
        const configExistedBefore = existsSync(configFilePath);

        const sdkProbePath = path.join(outDir, "managed-sdk-probe.mjs");
        writeFileSync(
          sdkProbePath,
          `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createStarTicketsClient } from ${JSON.stringify(new URL(`file://${TICKETS_SDK_PATH}`).href)};
import { createStarClient, isStarClientError } from ${JSON.stringify(new URL(`file://${STAR_CLIENT_SDK_PATH}`).href)};

const configPath = process.argv[2];
const cwd = process.argv[3];

const tickets = createStarTicketsClient({ cwd, env: process.env });
const listed = await tickets.listTickets({ configPath });
const entry06 = listed.items.find((item) => item.id === "06");
assert.ok(entry06 !== undefined);
assert.equal(entry06.status, "in_progress");
assert.match(readFileSync(entry06.filePath, "utf8"), /Keep body intact\\./u);
const updated = await tickets.updateTicketStatus({
  configPath,
  ticketIds: ["06"],
  status: "review",
});
assert.equal(updated.items[0].fileState, "written");
assert.equal(updated.items[0].historyState, "recorded");
const updated08 = await tickets.updateTicketStatus({
  configPath,
  ticketIds: ["08"],
  status: "in_progress",
});
assert.equal(updated08.items[0].fileState, "written");
assert.equal(updated08.historyRecorded, true);
const deps08 = await tickets.updateTicketDeps({
  configPath,
  ticketId: "08",
  blockedBy: ["06"],
});
assert.deepStrictEqual(deps08.blockedByAfter, ["06"]);
const hist = await tickets.listHistory({ configPath, ticketId: "06" });
assert.equal(hist.items.length >= 2, true);

assert.throws(
  () => createStarClient({ cwd, env: process.env }),
  (err) =>
    isStarClientError(err) &&
    err.category === "managed_forbidden" &&
    err.code === "MANAGED_RECURSION_FORBIDDEN",
);
console.log(JSON.stringify({ ok: true, updatedId: "08" }));
`,
          "utf8",
        );

        const cliOutputs: Record<string, string> = {
          ticketsHelp: path.join(outDir, "tickets-help.json"),
          ticketsSchema: path.join(outDir, "tickets-schema.json"),
          ticketsCheck: path.join(outDir, "tickets-check.json"),
          ticketsStatus: path.join(outDir, "tickets-status.json"),
          ticketsDeps: path.join(outDir, "tickets-deps.json"),
          ticketsList: path.join(outDir, "tickets-list.json"),
          ticketsHistory: path.join(outDir, "tickets-history.json"),
          sdkProbe: path.join(outDir, "sdk-probe.json"),
          rootHelp: path.join(outDir, "root-help.json"),
          rootSchema: path.join(outDir, "root-schema.json"),
          rootVersion: path.join(outDir, "root-version.json"),
          outputTextHelp: path.join(outDir, "output-text-help.json"),
          flagSmuggle: path.join(outDir, "flag-smuggle.json"),
          doubleDashSmuggle: path.join(outDir, "double-dash-smuggle.json"),
          otherStatus: path.join(outDir, "other-status.json"),
          list: path.join(outDir, "list.json"),
          create: path.join(outDir, "create.json"),
          invoke: path.join(outDir, "invoke.json"),
          send: path.join(outDir, "send.json"),
          wait: path.join(outDir, "wait.json"),
          interrupt: path.join(outDir, "interrupt.json"),
          close: path.join(outDir, "close.json"),
          kill: path.join(outDir, "kill.json"),
          turns: path.join(outDir, "turns.json"),
          logs: path.join(outDir, "logs.json"),
          tools: path.join(outDir, "tools.json"),
          transcript: path.join(outDir, "transcript.json"),
          ledger: path.join(outDir, "ledger.json"),
          exportCmd: path.join(outDir, "export.json"),
          models: path.join(outDir, "models.json"),
          doctor: path.join(outDir, "doctor.json"),
          quota: path.join(outDir, "quota.json"),
          setup: path.join(outDir, "setup.json"),
          daemonStatus: path.join(outDir, "daemon-status.json"),
          daemonStop: path.join(outDir, "daemon-stop.json"),
        };

        const exportNeverDir = path.join(outDir, "never-exported");
        const cliPrefix = [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          STAR_CLI_PATH,
        ];
        const otherId = otherSession.session.sessionId;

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
              matchPrompt: "MANAGE_TICKETS_WITHOUT_NESTED",
              observedTarget: {
                provider: "acme",
                model: "acme/shared-model",
                effort: "medium",
              },
              resultText: "managed-tickets-done",
              runCommands: [
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "tickets", "--help"],
                  outputFile: cliOutputs.ticketsHelp!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "tickets", "--schema"],
                  outputFile: cliOutputs.ticketsSchema!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "tickets",
                    "check",
                    "--config",
                    configPath,
                  ],
                  outputFile: cliOutputs.ticketsCheck!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "tickets",
                    "status",
                    "06",
                    "--status",
                    "in_progress",
                    "--config",
                    configPath,
                    "--output",
                    "text",
                  ],
                  outputFile: cliOutputs.ticketsStatus!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "tickets",
                    "deps",
                    "06",
                    "--set",
                    "01",
                    "--config",
                    configPath,
                  ],
                  outputFile: cliOutputs.ticketsDeps!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "tickets",
                    "list",
                    "--config",
                    configPath,
                  ],
                  outputFile: cliOutputs.ticketsList!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "tickets",
                    "history",
                    "--ticket",
                    "06",
                    "--config",
                    configPath,
                  ],
                  outputFile: cliOutputs.ticketsHistory!,
                },
                {
                  bin: process.execPath,
                  args: [
                    "--disable-warning=ExperimentalWarning",
                    "--conditions=source",
                    sdkProbePath,
                    configPath,
                    ticketProjectDir,
                  ],
                  outputFile: cliOutputs.sdkProbe!,
                },
                // Denied top-level discovery and flag smuggling
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "--help"],
                  outputFile: cliOutputs.rootHelp!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "--schema"],
                  outputFile: cliOutputs.rootSchema!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "--version"],
                  outputFile: cliOutputs.rootVersion!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "--output", "text", "--help"],
                  outputFile: cliOutputs.outputTextHelp!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "-p", "tickets"],
                  outputFile: cliOutputs.flagSmuggle!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "--", "tickets", "list"],
                  outputFile: cliOutputs.doubleDashSmuggle!,
                },
                // Denied session controls and queries
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "status", otherId],
                  outputFile: cliOutputs.otherStatus!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "list", "--all"],
                  outputFile: cliOutputs.list!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "create",
                    "--harness",
                    "mcode",
                    "--model",
                    "acme/shared-model",
                    "--workspace",
                    "inherit",
                  ],
                  outputFile: cliOutputs.create!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "invoke",
                    "--harness",
                    "mcode",
                    "--model",
                    "acme/shared-model",
                    "--workspace",
                    "inherit",
                    "-p",
                    "should-not-run",
                  ],
                  outputFile: cliOutputs.invoke!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "send", otherId, "-p", "should-not-run"],
                  outputFile: cliOutputs.send!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "wait", otherId],
                  outputFile: cliOutputs.wait!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "interrupt", otherId],
                  outputFile: cliOutputs.interrupt!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "close", otherId],
                  outputFile: cliOutputs.close!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "kill", otherId],
                  outputFile: cliOutputs.kill!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "turns", otherId],
                  outputFile: cliOutputs.turns!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "logs", otherId],
                  outputFile: cliOutputs.logs!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "tools", otherId],
                  outputFile: cliOutputs.tools!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "transcript", otherId],
                  outputFile: cliOutputs.transcript!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "ledger", otherId],
                  outputFile: cliOutputs.ledger!,
                },
                {
                  bin: process.execPath,
                  args: [
                    ...cliPrefix,
                    "export",
                    "--session",
                    otherId,
                    "--out",
                    exportNeverDir,
                  ],
                  outputFile: cliOutputs.exportCmd!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "models"],
                  outputFile: cliOutputs.models!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "doctor"],
                  outputFile: cliOutputs.doctor!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "quota"],
                  outputFile: cliOutputs.quota!,
                },
                // Denied node config and daemon control (star-hub managed rejection is covered in packages/star-hub and packages/e2e).
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "setup", "--no-hub"],
                  outputFile: cliOutputs.setup!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "daemon", "status"],
                  outputFile: cliOutputs.daemonStatus!,
                },
                {
                  bin: process.execPath,
                  args: [...cliPrefix, "daemon", "stop"],
                  outputFile: cliOutputs.daemonStop!,
                },
              ],
            },
          ],
        });

        const run = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
          prompt: "MANAGE_TICKETS_WITHOUT_NESTED",
        });
        assert.equal(run.session.allowNestedDispatch, false);
        assert.equal(run.turn.status, "completed");

        const helpRes = readCapturedResult(cliOutputs.ticketsHelp!);
        assert.equal(helpRes.hasCallerToken, false);
        assert.equal(helpRes.hasNestedHintEnv, false);
        assert.equal(helpRes.hasWorkerToken, true);
        assert.deepStrictEqual(helpRes.hubVars, []);
        assert.equal(helpRes.status, 0, helpRes.stderr);
        assert.match(helpRes.stdout, /init/u);

        const schemaRes = readCapturedResult(cliOutputs.ticketsSchema!);
        assert.equal(schemaRes.status, 0, schemaRes.stderr);

        const checkRes = readCapturedResult(cliOutputs.ticketsCheck!);
        assert.equal(checkRes.status, 0, checkRes.stderr);
        assert.equal(
          parseJson<{ readonly data: { readonly ok: boolean } }>(
            checkRes.stdout,
          ).data.ok,
          true,
        );

        const statusRes = readCapturedResult(cliOutputs.ticketsStatus!);
        assert.equal(statusRes.status, 0, statusRes.stderr);
        assert.match(statusRes.stdout, /06/u);

        const depsRes = readCapturedResult(cliOutputs.ticketsDeps!);
        assert.equal(depsRes.status, 0, depsRes.stderr);
        assert.deepStrictEqual(
          parseJson<{
            readonly data: { readonly blockedByAfter: readonly string[] };
          }>(depsRes.stdout).data.blockedByAfter,
          ["01"],
        );

        const listRes = readCapturedResult(cliOutputs.ticketsList!);
        assert.equal(listRes.status, 0, listRes.stderr);
        assert.deepStrictEqual(
          parseJson<{
            readonly data: {
              readonly items: readonly { readonly id: string }[];
            };
          }>(listRes.stdout).data.items.map((item) => item.id),
          ["01", "06", "08"],
        );

        const histRes = readCapturedResult(cliOutputs.ticketsHistory!);
        assert.equal(histRes.status, 0, histRes.stderr);
        assert.equal(
          parseJson<{ readonly data: { readonly items: readonly unknown[] } }>(
            histRes.stdout,
          ).data.items.length,
          2,
        );

        const sdkRes = readCapturedResult(cliOutputs.sdkProbe!);
        assert.equal(sdkRes.status, 0, `${sdkRes.stdout}\n${sdkRes.stderr}`);
        assert.equal(
          parseJson<{ readonly ok: boolean; readonly updatedId: string }>(
            sdkRes.stdout,
          ).updatedId,
          "08",
        );

        const finalListed = await ticketsClient.listTickets({ configPath });
        const final06 = finalListed.items.find((item) => item.id === "06")!;
        assert.equal(final06.status, "review");
        assert.deepStrictEqual(final06.blockedBy, ["01"]);
        assert.match(
          readFileSync(final06.filePath, "utf8"),
          /Keep body intact\./u,
        );

        const final08 = finalListed.items.find((item) => item.id === "08")!;
        assert.deepStrictEqual(final08.blockedBy, ["06"]);

        for (const key of [
          "rootHelp",
          "rootSchema",
          "rootVersion",
          "outputTextHelp",
          "flagSmuggle",
          "doubleDashSmuggle",
          "otherStatus",
          "list",
          "create",
          "invoke",
          "send",
          "wait",
          "interrupt",
          "close",
          "kill",
          "turns",
          "logs",
          "tools",
          "transcript",
          "ledger",
          "exportCmd",
          "models",
          "doctor",
          "quota",
          "setup",
          "daemonStatus",
          "daemonStop",
        ] as const) {
          assertManagedForbiddenResult(
            readCapturedResult(cliOutputs[key]!),
            key,
          );
        }

        // Verify zero side effects on other session, node config, export path, and daemon.
        assert.equal(existsSync(exportNeverDir), false);
        assert.equal(existsSync(configFilePath), configExistedBefore);
        const otherAfter = await client.getSessionStatus({
          sessionId: otherId,
        });
        assert.equal(otherAfter.session.lifecycle, "open");
        assert.equal(otherAfter.session.turnCount, 0);
        const sessionsAfter = await client.listSessions({ allRepos: true });
        assert.equal(sessionsAfter.items.length, 2);
        const daemonAfter = await client.getDaemonStatus();
        assert.equal(daemonAfter.running, true);
        if (daemonBefore.running && daemonAfter.running) {
          assert.equal(daemonAfter.pid, daemonBefore.pid);
        }

        await closeAllOpenSessions(client);
      },
    );
  });

  void it("supports standalone adoption in any order (no graph, dispatch before graph, graph before dispatch) via both CLI and SDK without extra metadata", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const turnExecLogPath = path.join(ctx.rootDir, "logs", "turns.jsonl");
      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        turnExecLogPath,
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
          { matchPromptIncludes: "NO_GRAPH_", resultText: "no-graph-reply" },
          {
            matchPromptIncludes: "BEFORE_GRAPH_",
            resultText: "before-graph-reply",
          },
          {
            matchPromptIncludes: "AFTER_GRAPH_",
            resultText: "after-graph-reply",
          },
        ],
      });

      const env = stripHubEnv(ctx.env);
      const client = createStarClient({ cwd: ctx.repoDir, env });

      // (a) No ticket graph at all: CLI create+send & SDK invoke+send.
      const cliCreate = await runStarCli(
        [
          "create",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
        ],
        { cwd: ctx.repoDir, env },
      );
      assert.equal(cliCreate.exitCode, 0, cliCreate.stderr);
      const cliSessionId = parseJson<{
        readonly data: { readonly sessionId: string };
      }>(cliCreate.stdout).data.sessionId;
      const cliSend = await runStarCli(
        ["send", cliSessionId, "--prompt", "NO_GRAPH_CLI_FOLLOWUP"],
        { cwd: ctx.repoDir, env },
      );
      assert.equal(cliSend.exitCode, 0, cliSend.stderr);
      assert.equal(
        parseJson<{ readonly data: { readonly resultText?: string } }>(
          cliSend.stdout,
        ).data.resultText,
        "no-graph-reply",
      );

      const sdkNoGraph = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "NO_GRAPH_SDK_FIRST",
      });
      assert.equal(sdkNoGraph.turn.resultText, "no-graph-reply");
      const sdkNoGraphFollow = await client.sendTurnAndWait({
        sessionId: sdkNoGraph.session.sessionId,
        prompt: "NO_GRAPH_SDK_SECOND",
      });
      assert.equal(sdkNoGraphFollow.turn.resultText, "no-graph-reply");
      assert.equal(
        existsSync(path.join(ctx.repoDir, "star-tickets.json")),
        false,
      );
      assert.equal(
        existsSync(path.join(ctx.stateDir, "tickets.sqlite")),
        false,
      );

      // (b) Dispatch first, then create ticket graph, then follow up on original session.
      const beforeGraph = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "BEFORE_GRAPH_TURN1",
        ],
        { cwd: ctx.repoDir, env },
      );
      assert.equal(beforeGraph.exitCode, 0, beforeGraph.stderr);
      const beforeGraphSessionId = parseJson<{
        readonly data: { readonly sessionId: string };
      }>(beforeGraph.stdout).data.sessionId;

      const graphDir = path.join(ctx.rootDir, "later-graph");
      const configPath = path.join(graphDir, "star-tickets.json");
      mkdirSync(graphDir, { recursive: true });
      const graphIssuesDir = path.join(graphDir, "issues");
      mkdirSync(graphIssuesDir, { recursive: true });
      const ticketsSdk = createStarTicketsClient({ cwd: graphDir, env });
      await ticketsSdk.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      writeFileSync(
        path.join(graphIssuesDir, "01.md"),
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Created after dispatch\n',
        "utf8",
      );
      await ticketsSdk.updateTicketStatus({
        configPath,
        ticketIds: ["01"],
        status: "in_progress",
      });

      const beforeGraphFollow = await client.sendTurnAndWait({
        sessionId: beforeGraphSessionId,
        prompt: "BEFORE_GRAPH_TURN2",
      });
      assert.equal(beforeGraphFollow.turn.resultText, "before-graph-reply");

      // (c) Graph already exists, then dispatch and follow up via CLI and SDK.
      const afterGraphSdk = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: graphDir,
        prompt: "AFTER_GRAPH_SDK_TURN1",
      });
      assert.equal(afterGraphSdk.turn.resultText, "after-graph-reply");
      const afterGraphCli = await runStarCli(
        [
          "send",
          afterGraphSdk.session.sessionId,
          "--prompt",
          "AFTER_GRAPH_CLI_TURN2",
        ],
        { cwd: graphDir, env },
      );
      assert.equal(afterGraphCli.exitCode, 0, afterGraphCli.stderr);
      assert.equal(
        parseJson<{ readonly data: { readonly resultText?: string } }>(
          afterGraphCli.stdout,
        ).data.resultText,
        "after-graph-reply",
      );

      // Pure ticket count/history unaffected by dispatches.
      const hist = await ticketsSdk.listHistory({ configPath });
      assert.equal(hist.items.length, 2);

      await closeAllOpenSessions(client);
    });
  });

  void it("passes prompts verbatim without adding context, fetching referenced URLs/paths, or reading/modifying ticket files and history", async (t) => {
    const trapHits: string[] = [];
    const trapServer = http.createServer((req, res) => {
      trapHits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
      res.writeHead(200);
      res.end("SHOULD_NOT_BE_FETCHED");
    });
    await new Promise<void>((resolve) =>
      trapServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = trapServer.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const trapUrl = `http://127.0.0.1:${String(addr.port)}/referenced-doc`;
    const unreachableUrl = "https://127.0.0.1:1/never-reachable";
    const missingLocalPath = path.join(
      "/nonexistent-star-ac2",
      "missing-reference.md",
    );

    try {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const turnExecLogPath = path.join(ctx.rootDir, "logs", "turns.jsonl");
        const graphDir = path.join(ctx.rootDir, "graph-verbatim");
        const configPath = path.join(graphDir, "star-tickets.json");
        mkdirSync(graphDir, { recursive: true });

        const verbatimIssuesDir = path.join(graphDir, "issues");
        mkdirSync(verbatimIssuesDir, { recursive: true });
        const ticketsSdk = createStarTicketsClient({
          cwd: graphDir,
          env: ctx.env,
        });
        await ticketsSdk.initGraph({
          configPath,
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        const ticketPaths: string[] = [];
        for (const id of ["01", "02", "03", "04", "05", "06", "07"]) {
          const status = id === "06" ? "open" : "resolved";
          const filePath = path.join(verbatimIssuesDir, `${id}.md`);
          writeFileSync(
            filePath,
            `---\nid: "${id}"\nstatus: "${status}"\nblocked_by: []\n---\n\n# Ticket ${id}\n\nRef: ${missingLocalPath} and ${trapUrl} and ${unreachableUrl}\n`,
            "utf8",
          );
          ticketPaths.push(filePath);
        }
        await ticketsSdk.syncGraph({ configPath });

        const snapshotsBefore = new Map<string, string>(
          ticketPaths.map((filePath) => [filePath, sha256File(filePath)]),
        );
        const configBefore = sha256File(configPath);
        const historyBefore = await ticketsSdk.listHistory({ configPath });
        assert.equal(historyBefore.items.length, 2);

        const exactPrompt = [
          "Take over ticket 06 while referencing 01, 02, 03, 04, 05, and 07.",
          `Local missing path: ${missingLocalPath}`,
          `Trap URL: ${trapUrl}`,
          `Unreachable URL: ${unreachableUrl}`,
          "Preserve exact trailing line.",
        ].join("\n");

        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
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
              matchPrompt: exactPrompt,
              resultText: "exact-match-ok",
            },
          ],
        });

        const env = stripHubEnv(ctx.env);
        const cliRes = await runStarCli(
          [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--cwd",
            graphDir,
            "--prompt-stdin",
          ],
          { cwd: graphDir, env, input: exactPrompt },
        );
        assert.equal(cliRes.exitCode, 0, cliRes.stderr);
        const cliData = parseJson<{
          readonly data: { readonly resultText?: string };
        }>(cliRes.stdout).data;
        assert.equal(cliData.resultText, "exact-match-ok");

        const client = createStarClient({ cwd: graphDir, env });
        const sdkRes = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: graphDir,
          prompt: exactPrompt,
        });
        assert.equal(sdkRes.turn.resultText, "exact-match-ok");

        const logged = readTurnExecLog(turnExecLogPath);
        assert.equal(logged.length, 2);
        assert.equal(logged[0]?.prompt, exactPrompt);
        assert.equal(logged[1]?.prompt, exactPrompt);
        assert.deepStrictEqual(trapHits, []);

        assert.equal(sha256File(configPath), configBefore);
        for (const [filePath, digest] of snapshotsBefore) {
          assert.equal(sha256File(filePath), digest);
        }
        const historyAfter = await ticketsSdk.listHistory({ configPath });
        assert.equal(historyAfter.items.length, historyBefore.items.length);

        await closeAllOpenSessions(client);
      });
    } finally {
      await new Promise<void>((resolve) => trapServer.close(() => resolve()));
    }
  });

  void it("decouples follow-up turns from moved tickets, corrupted config, and graphless directories while honoring idempotent request receipts", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const turnExecLogPath = path.join(ctx.rootDir, "logs", "turns.jsonl");
      const graphDir = path.join(ctx.rootDir, "graph-decouple");
      const altDir = path.join(ctx.rootDir, "empty-no-graph");
      const movedTicketsDir = path.join(ctx.rootDir, "moved-ticket");
      const configPath = path.join(graphDir, "star-tickets.json");
      mkdirSync(graphDir, { recursive: true });
      mkdirSync(altDir, { recursive: true });
      mkdirSync(movedTicketsDir, { recursive: true });

      const decoupleIssuesDir = path.join(graphDir, "issues");
      mkdirSync(decoupleIssuesDir, { recursive: true });
      const ticketsSdk = createStarTicketsClient({
        cwd: graphDir,
        env: ctx.env,
      });
      await ticketsSdk.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const ticket06Path = path.join(decoupleIssuesDir, "06.md");
      writeFileSync(
        ticket06Path,
        '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Original 06\n',
        "utf8",
      );

      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        turnExecLogPath,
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
          { matchPrompt: "FIRST_ROUND_PROMPT", resultText: "first-round-ok" },
          {
            matchPrompt: "FOLLOWUP_AFTER_CORRUPTION",
            resultText: "followup-after-corruption-ok",
          },
        ],
      });

      const env = stripHubEnv(ctx.env);
      const client = createStarClient({ cwd: graphDir, env });

      // 1. First turn with request-id.
      const firstInvoke = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          graphDir,
          "--prompt",
          "FIRST_ROUND_PROMPT",
          "--request-id",
          "req-ac4-invoke",
        ],
        { cwd: graphDir, env },
      );
      assert.equal(firstInvoke.exitCode, 0, firstInvoke.stderr);
      const firstData = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly resultText?: string;
        };
      }>(firstInvoke.stdout).data;
      assert.equal(firstData.resultText, "first-round-ok");
      assert.equal(readTurnExecLog(turnExecLogPath).length, 1);

      // 2. Retry same request-id returns original turn and result without re-running.
      const replayInvoke = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          graphDir,
          "--prompt",
          "FIRST_ROUND_PROMPT",
          "--request-id",
          "req-ac4-invoke",
        ],
        { cwd: graphDir, env },
      );
      assert.equal(replayInvoke.exitCode, 0, replayInvoke.stderr);
      const replayData = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly reused: boolean;
          readonly resultText?: string;
        };
      }>(replayInvoke.stdout).data;
      assert.equal(replayData.reused, true);
      assert.equal(replayData.sessionId, firstData.sessionId);
      assert.equal(replayData.turnId, firstData.turnId);
      assert.equal(replayData.resultText, "first-round-ok");
      assert.equal(readTurnExecLog(turnExecLogPath).length, 1);

      // 3. Reusing request-id with changed prompt returns IDEMPOTENCY_CONFLICT.
      const conflictInvoke = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          graphDir,
          "--prompt",
          "CHANGED_PROMPT",
          "--request-id",
          "req-ac4-invoke",
        ],
        { cwd: graphDir, env },
      );
      assert.equal(conflictInvoke.exitCode, 1);
      assert.equal(
        parseJson<{ readonly data: { readonly code: string } }>(
          conflictInvoke.stderr,
        ).data.code,
        "IDEMPOTENCY_CONFLICT",
      );
      assert.equal(readTurnExecLog(turnExecLogPath).length, 1);

      // 4. Move the ticket file out, corrupt star-tickets.json, and switch caller cwd to an empty directory.
      renameSync(ticket06Path, path.join(movedTicketsDir, "relocated-06.md"));
      writeFileSync(configPath, "{broken-json", "utf8");

      const followUp = await runStarCli(
        [
          "send",
          firstData.sessionId,
          "--prompt",
          "FOLLOWUP_AFTER_CORRUPTION",
          "--request-id",
          "req-ac4-send",
        ],
        { cwd: altDir, env },
      );
      assert.equal(followUp.exitCode, 0, followUp.stderr);
      const followData = parseJson<{
        readonly data: {
          readonly turnId: string;
          readonly resultText?: string;
        };
      }>(followUp.stdout).data;
      assert.equal(followData.resultText, "followup-after-corruption-ok");
      assert.equal(readTurnExecLog(turnExecLogPath).length, 2);

      // 5. Retry send via --prompt-stdin finds original turn without re-running; changed input conflicts.
      const replaySend = await runStarCli(
        [
          "send",
          firstData.sessionId,
          "--prompt-stdin",
          "--request-id",
          "req-ac4-send",
        ],
        { cwd: altDir, env, input: "FOLLOWUP_AFTER_CORRUPTION" },
      );
      assert.equal(replaySend.exitCode, 0, replaySend.stderr);
      const replaySendData = parseJson<{
        readonly data: {
          readonly turnId: string;
          readonly reused: boolean;
          readonly resultText?: string;
        };
      }>(replaySend.stdout).data;
      assert.equal(replaySendData.reused, true);
      assert.equal(replaySendData.turnId, followData.turnId);
      assert.equal(replaySendData.resultText, "followup-after-corruption-ok");
      assert.equal(readTurnExecLog(turnExecLogPath).length, 2);

      const conflictSend = await client
        .sendTurnAndWait({
          sessionId: firstData.sessionId,
          prompt: "DIFFERENT_FOLLOWUP",
          requestId: "req-ac4-send",
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      assert.equal(isStarClientError(conflictSend), true);
      if (isStarClientError(conflictSend)) {
        assert.equal(conflictSend.code, "IDEMPOTENCY_CONFLICT");
      }
      assert.equal(readTurnExecLog(turnExecLogPath).length, 2);

      rmSync(movedTicketsDir, { recursive: true, force: true });
      await closeAllOpenSessions(client);
    });
  });

  void it("completes full local dispatch, wait, reply retrieval, ticket verification, and diagnostics without any STAR_HUB_READ_* credentials", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const turnExecLogPath = path.join(ctx.rootDir, "logs", "turns.jsonl");
      const graphDir = path.join(ctx.rootDir, "graph-local-only");
      const configPath = path.join(graphDir, "star-tickets.json");
      const cmdOut = path.join(ctx.rootDir, "out", "local-ticket-write.json");
      mkdirSync(graphDir, { recursive: true });

      const env = stripHubEnv(ctx.env);
      assert.equal(env.STAR_HUB_READ_URL, undefined);
      assert.equal(env.STAR_HUB_READ_TOKEN, undefined);
      assert.equal(env.STAR_HUB_INGEST_URL, undefined);
      assert.equal(env.STAR_HUB_INGEST_TOKEN, undefined);

      const localIssuesDir = path.join(graphDir, "issues");
      mkdirSync(localIssuesDir, { recursive: true });
      const ticketsSdk = createStarTicketsClient({ cwd: graphDir, env });
      await ticketsSdk.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      writeFileSync(
        path.join(localIssuesDir, "06.md"),
        '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Local orchestration target\n',
        "utf8",
      );

      const prompt = `Update ticket 06 in ${configPath} to resolved.`;
      const cliPrefix = [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        STAR_CLI_PATH,
      ];
      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        turnExecLogPath,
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
            matchPrompt: prompt,
            resultText: "updated-06-locally",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...cliPrefix,
                  "tickets",
                  "status",
                  "06",
                  "--status",
                  "resolved",
                  "--config",
                  configPath,
                ],
                outputFile: cmdOut,
              },
            ],
          },
        ],
      });

      const dispatchRes = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          graphDir,
          "--prompt",
          prompt,
          "--detach",
        ],
        { cwd: graphDir, env },
      );
      assert.equal(dispatchRes.exitCode, 0, dispatchRes.stderr);
      const dispatched = parseJson<{
        readonly data: { readonly sessionId: string; readonly turnId: string };
      }>(dispatchRes.stdout).data;

      const waitRes = await runStarCli(["wait", dispatched.turnId], {
        cwd: graphDir,
        env,
      });
      assert.equal(waitRes.exitCode, 0, waitRes.stderr);
      const waited = parseJson<{
        readonly data: {
          readonly turns: readonly {
            readonly status: string;
            readonly replyDeliveryStatus: string;
            readonly resultText?: string;
          }[];
        };
      }>(waitRes.stdout).data;
      assert.equal(waited.turns[0]?.status, "completed");
      assert.equal(waited.turns[0]?.replyDeliveryStatus, "delivered");
      assert.equal(waited.turns[0]?.resultText, "updated-06-locally");

      const statusRes = await runStarCli(["status", dispatched.turnId], {
        cwd: graphDir,
        env,
      });
      assert.equal(statusRes.exitCode, 0, statusRes.stderr);
      const logsRes = await runStarCli(["logs", dispatched.turnId], {
        cwd: graphDir,
        env,
      });
      assert.equal(logsRes.exitCode, 0, logsRes.stderr);
      const transcriptRes = await runStarCli(
        ["transcript", dispatched.sessionId],
        { cwd: graphDir, env },
      );
      assert.equal(transcriptRes.exitCode, 0, transcriptRes.stderr);
      const toolsRes = await runStarCli(["tools", dispatched.turnId], {
        cwd: graphDir,
        env,
      });
      assert.equal(toolsRes.exitCode, 0, toolsRes.stderr);
      const doctorRes = await runStarCli(["doctor", "--no-refresh"], {
        cwd: graphDir,
        env,
      });
      assert.equal(doctorRes.exitCode, 0, doctorRes.stderr);

      const childRes = readCapturedResult(cmdOut);
      assert.equal(childRes.status, 0, childRes.stderr);
      assert.deepStrictEqual(childRes.hubVars, []);

      const logged = readTurnExecLog(turnExecLogPath);
      assert.equal(logged.length, 1);
      assert.equal(logged[0]?.prompt, prompt);

      const localListAfter = await ticketsSdk.listTickets({ configPath });
      assert.equal(
        localListAfter.items.find((item) => item.id === "06")?.status,
        "resolved",
      );

      const client = createStarClient({ cwd: graphDir, env });
      await closeAllOpenSessions(client);
    });
  });

  void it("allows tickets while continuing to block setup and daemon controls even when allowNestedDispatch is enabled", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const graphDir = path.join(ctx.rootDir, "graph-nested");
      const configPath = path.join(graphDir, "star-tickets.json");
      const outDir = path.join(ctx.rootDir, "out-nested");
      mkdirSync(graphDir, { recursive: true });
      mkdirSync(outDir, { recursive: true });

      const nestedIssuesDir = path.join(graphDir, "issues");
      mkdirSync(nestedIssuesDir, { recursive: true });
      const ticketsSdk = createStarTicketsClient({
        cwd: graphDir,
        env: ctx.env,
      });
      await ticketsSdk.initGraph({
        configPath,
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      writeFileSync(
        path.join(nestedIssuesDir, "06.md"),
        '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Nested ticket edit\n',
        "utf8",
      );

      const cliPrefix = [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        STAR_CLI_PATH,
      ];
      const ticketsOut = path.join(outDir, "tickets.json");
      const setupOut = path.join(outDir, "setup.json");
      const daemonOut = path.join(outDir, "daemon.json");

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
            matchPrompt: "NESTED_TICKETS_BOUNDARY",
            resultText: "nested-boundary-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  ...cliPrefix,
                  "tickets",
                  "status",
                  "06",
                  "--status",
                  "resolved",
                  "--config",
                  configPath,
                ],
                outputFile: ticketsOut,
              },
              {
                bin: process.execPath,
                args: [...cliPrefix, "setup", "--no-hub"],
                outputFile: setupOut,
              },
              {
                bin: process.execPath,
                args: [...cliPrefix, "daemon", "status"],
                outputFile: daemonOut,
              },
            ],
          },
        ],
      });

      const client = createStarClient({ cwd: graphDir, env: ctx.env });
      const res = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: graphDir,
        prompt: "NESTED_TICKETS_BOUNDARY",
        allowNestedDispatch: true,
      });
      assert.equal(res.session.allowNestedDispatch, true);
      assert.equal(res.turn.status, "completed");

      const tRes = readCapturedResult(ticketsOut);
      assert.equal(tRes.hasCallerToken, true);
      assert.equal(tRes.status, 0, tRes.stderr);
      assert.equal(
        (await ticketsSdk.listTickets({ configPath })).items.find(
          (item) => item.id === "06",
        )?.status,
        "resolved",
      );

      assertManagedForbiddenResult(
        readCapturedResult(setupOut),
        "nested setup",
      );
      assertManagedForbiddenResult(
        readCapturedResult(daemonOut),
        "nested daemon status",
      );

      await closeAllOpenSessions(client);
    });
  });
});
